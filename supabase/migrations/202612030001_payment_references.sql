-- =============================================================================
-- PAGAMENTOS — IDENTIFICADORES, FILA JUSTA E ALERTAS
-- =============================================================================
-- A InfinitePay só reconhece um pagamento com `transaction_nsu` e `slug`. Eles
-- chegam no webhook e no retorno; aqui ficam guardados antes de qualquer decisão,
-- seja qual for o estado da reserva, e são a única coisa que a fila consulta.
--
-- Só cria objetos. Nenhuma função, reserva, evento ou pagamento existente muda, e
-- nada é importado do histórico. Sem dado pessoal.

create table if not exists public.payment_references (
  id uuid primary key default gen_random_uuid(),
  reservation_id uuid not null references public.reservations(id) on delete restrict,
  transaction_id text not null check (transaction_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  invoice_slug text not null check (invoice_slug ~ '^[A-Za-z0-9._:-]{1,128}$'),
  first_source text not null check (first_source in ('WEBHOOK', 'RETURN_PAGE', 'ADMIN', 'RECONCILIATION')),
  state text not null default 'PENDING' check (state in ('PENDING', 'APPROVED', 'MISMATCH', 'EXHAUSTED')),
  last_verdict text check (last_verdict in ('APPROVED', 'INCONCLUSIVE', 'ERROR', 'MISMATCH')),
  attempts integer not null default 0,
  next_check_at timestamptz not null default now() + interval '1 minute',
  charged_cents integer,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  alert text check (alert in ('DUPLICATE_PAYMENT', 'PAID_CANCELLED', 'PAID_NOT_CONFIRMED', 'PAID_AND_MANUAL', 'AMOUNT_MISMATCH', 'UNRESOLVED')),
  alert_at timestamptz,
  resolved_at timestamptz,
  resolved_by uuid,
  resolution text,
  unique (reservation_id, transaction_id, invoice_slug)
);
create index if not exists payment_references_queue_idx on public.payment_references (next_check_at) where state = 'PENDING';
create index if not exists payment_references_alert_idx on public.payment_references (alert_at) where alert is not null and resolved_at is null;
alter table public.payment_references enable row level security;
revoke all on public.payment_references from public, anon, authenticated, service_role;

-- A transação já é a que confirmou esta reserva?
create or replace function public.payment_confirmed_by(p_reservation_id uuid, p_transaction_id text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.payment_events e
    where e.reservation_id = p_reservation_id
      and e.event_type in ('PAYMENT_CONFIRMED', 'PAYMENT_CONFIRMED_RECONCILED')
      and e.provider_event_id in (p_transaction_id, p_transaction_id || ':reconciled')
  )
$$;

-- Guarda o par. Null quando faltam dados, a reserva não existe ou há pares demais
-- (o webhook e o retorno são públicos: o teto impede encher a fila).
create or replace function public.record_payment_reference(
  p_reservation_id uuid, p_transaction_id text, p_invoice_slug text, p_source text
)
returns uuid language plpgsql security definer set search_path = public as $$
declare found_id uuid;
begin
  if coalesce(p_transaction_id, '') !~ '^[A-Za-z0-9._:-]{1,128}$'
     or coalesce(p_invoice_slug, '') !~ '^[A-Za-z0-9._:-]{1,128}$'
     or coalesce(p_source, '') not in ('WEBHOOK', 'RETURN_PAGE', 'ADMIN', 'RECONCILIATION') then
    return null;
  end if;
  -- Serializa por reserva: o teto vale também para avisos simultâneos.
  perform 1 from public.reservations where id = p_reservation_id for update;
  if not found then return null; end if;
  update public.payment_references set last_seen_at = now()
  where reservation_id = p_reservation_id and transaction_id = p_transaction_id and invoice_slug = p_invoice_slug
  returning id into found_id;
  if found_id is not null then return found_id; end if;
  if (select count(*) from public.payment_references where reservation_id = p_reservation_id) >= 10 then return null; end if;
  insert into public.payment_references (reservation_id, transaction_id, invoice_slug, first_source, state, last_verdict)
  values (p_reservation_id, p_transaction_id, p_invoice_slug, p_source,
          case when public.payment_confirmed_by(p_reservation_id, p_transaction_id) then 'APPROVED' else 'PENDING' end,
          case when public.payment_confirmed_by(p_reservation_id, p_transaction_id) then 'APPROVED' end)
  returning id into found_id;
  return found_id;
end;
$$;

-- Fila: só pares completos, vencidos e com tentativas. Vaga em jogo primeiro, depois
-- quem foi menos consultado. Consultar empurra a própria próxima vez (que é também
-- a concessão de 5 minutos): nunca antecipa, e no 12º resultado sem certeza para.
create or replace function public.claim_payment_references(p_limit integer)
returns table (
  reference_id uuid, reservation_id uuid, reservation_status text, transaction_id text,
  invoice_slug text, total_cents integer, attempts integer
)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
begin
  -- Par cujo último resultado não chegou a ser gravado (banco fora do ar, função
  -- interrompida): sem isto ele pararia no teto em silêncio.
  update public.payment_references p
  set state = 'EXHAUSTED', alert = 'UNRESOLVED', alert_at = now()
  where p.state = 'PENDING' and p.attempts >= 12 and p.next_check_at <= now();

  return query
  with due as (
    select p.id
    from public.payment_references p join public.reservations r on r.id = p.reservation_id
    where p.state = 'PENDING' and p.next_check_at <= now() and p.attempts < 12
    order by (r.status::text = 'PRE_RESERVED') desc, p.attempts, p.next_check_at
    limit least(greatest(coalesce(p_limit, 3), 1), 25)
    for update of p skip locked
  ), taken as (
    update public.payment_references p
    set attempts = p.attempts + 1, next_check_at = now() + interval '5 minutes'
    from due where p.id = due.id
    returning p.id, p.reservation_id, p.transaction_id, p.invoice_slug, p.attempts
  )
  select t.id, t.reservation_id, r.status::text, t.transaction_id, t.invoice_slug, r.total_cents, t.attempts
  from taken t join public.reservations r on r.id = t.reservation_id;
end;
$$;

-- Registra o resultado e decide o alerta, com a reserva travada. Não altera a
-- reserva, o pagamento nem a vaga. Resultado certo nunca volta a ser incerto.
create or replace function public.settle_payment_reference(p_reference_id uuid, p_verdict text, p_charged_cents integer)
returns text language plpgsql security definer set search_path = public as $$
declare
  ref public.payment_references%rowtype;
  target public.reservations%rowtype;
  new_alert text;
  waits integer[] := array[1, 2, 5, 10, 20, 40, 90, 180, 360, 720, 1440, 1440];
begin
  if coalesce(p_verdict, '') not in ('APPROVED', 'INCONCLUSIVE', 'ERROR', 'MISMATCH') then
    raise exception 'PAYMENT_INVALID_VERDICT' using errcode = '22023';
  end if;
  select * into ref from public.payment_references where id = p_reference_id;
  if not found then return null; end if;
  select * into target from public.reservations where id = ref.reservation_id for update;
  select * into ref from public.payment_references where id = p_reference_id for update;
  if ref.state = 'APPROVED' or (ref.state = 'MISMATCH' and p_verdict <> 'APPROVED') then return ref.alert; end if;

  if p_verdict = 'APPROVED' then
    if not public.payment_confirmed_by(target.id, ref.transaction_id)
       and (exists (
              select 1 from public.payment_events e
              where e.reservation_id = target.id and e.event_type in ('PAYMENT_CONFIRMED', 'PAYMENT_CONFIRMED_RECONCILED')
            ) or exists (
              select 1 from public.payment_references o
              where o.reservation_id = target.id and o.state = 'APPROVED' and o.transaction_id <> ref.transaction_id
            )) then
      new_alert := 'DUPLICATE_PAYMENT';
    elsif target.status::text = 'CANCELLED' and not public.payment_confirmed_by(target.id, ref.transaction_id) then
      new_alert := 'PAID_CANCELLED';
    elsif target.status::text in ('CONFIRMED', 'AWAITING_RESCHEDULE') and not public.payment_confirmed_by(target.id, ref.transaction_id) then
      new_alert := 'PAID_AND_MANUAL';
    elsif target.status::text in ('EXPIRED', 'PRE_RESERVED') then
      new_alert := 'PAID_NOT_CONFIRMED';
    end if;
    update public.payment_references
    set state = 'APPROVED', last_verdict = 'APPROVED', charged_cents = p_charged_cents, alert = new_alert,
        alert_at = case when new_alert is null then null else now() end,
        resolved_at = null, resolved_by = null, resolution = null
    where id = ref.id;
  elsif p_verdict = 'MISMATCH' then
    update public.payment_references
    set state = 'MISMATCH', last_verdict = 'MISMATCH', charged_cents = p_charged_cents, alert = 'AMOUNT_MISMATCH', alert_at = now()
    where id = ref.id;
    new_alert := 'AMOUNT_MISMATCH';
  else
    new_alert := case when ref.attempts >= 12 then 'UNRESOLVED' end;
    update public.payment_references
    set state = case when ref.attempts >= 12 then 'EXHAUSTED' else 'PENDING' end,
        last_verdict = p_verdict,
        next_check_at = now() + make_interval(mins => waits[least(greatest(ref.attempts, 1), 12)]),
        alert = coalesce(new_alert, alert), alert_at = case when new_alert is null then alert_at else now() end
    where id = ref.id and state in ('PENDING', 'EXHAUSTED');
  end if;
  return new_alert;
end;
$$;

-- Para o botão "Verificar pagamento": o par mais recente da reserva.
create or replace function public.latest_payment_reference(p_reservation_id uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('transactionId', transaction_id, 'invoiceSlug', invoice_slug)
  from public.payment_references where reservation_id = p_reservation_id
  order by (state = 'PENDING') desc, last_seen_at desc limit 1
$$;

create or replace function public.admin_list_payment_alerts(p_actor_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_active_admin(p_actor_id) then raise exception 'ADMIN_FORBIDDEN' using errcode = '42501'; end if;
  return coalesce((
    select jsonb_agg(x.item order by x.at desc) from (
      select p.alert_at as at, jsonb_build_object(
        'id', p.id, 'alert', p.alert, 'alertAt', p.alert_at, 'reservationId', r.id, 'publicCode', r.public_code,
        'status', r.status, 'totalCents', r.total_cents, 'chargedCents', p.charged_cents,
        'transactionId', p.transaction_id, 'attempts', p.attempts, 'experienceTitle', e.title, 'startsAt', s.starts_at) as item
      from public.payment_references p
      join public.reservations r on r.id = p.reservation_id
      join public.sessions s on s.id = r.session_id
      join public.experiences e on e.id = r.experience_id
      where p.alert is not null and p.resolved_at is null
      order by p.alert_at desc limit 100
    ) x
  ), '[]'::jsonb);
end;
$$;

-- Registra a conferência humana. Não mexe em reserva nem pagamento.
create or replace function public.admin_resolve_payment_alert(p_actor_id uuid, p_reference_id uuid, p_note text)
returns boolean language plpgsql security definer set search_path = public as $$
declare ref public.payment_references%rowtype; note text := nullif(btrim(coalesce(p_note, '')), '');
begin
  if not public.is_active_owner_admin(p_actor_id) then raise exception 'ADMIN_FORBIDDEN' using errcode = '42501'; end if;
  if note is null or char_length(note) not between 3 and 500 then raise exception 'REASON_REQUIRED' using errcode = '22023'; end if;
  select * into ref from public.payment_references where id = p_reference_id for update;
  if not found or ref.alert is null or ref.resolved_at is not null then return false; end if;
  update public.payment_references set resolved_at = now(), resolved_by = p_actor_id, resolution = note where id = ref.id;
  insert into public.admin_audit_log (actor_user_id, action, entity_type, entity_id, reason, metadata)
  values (p_actor_id, 'PAYMENT_ALERT_RESOLVED', 'RESERVATION', ref.reservation_id, note, jsonb_build_object('referenceId', ref.id, 'alert', ref.alert));
  return true;
end;
$$;

revoke all on function public.payment_confirmed_by(uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.record_payment_reference(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.claim_payment_references(integer) from public, anon, authenticated;
revoke all on function public.settle_payment_reference(uuid, text, integer) from public, anon, authenticated;
revoke all on function public.latest_payment_reference(uuid) from public, anon, authenticated;
revoke all on function public.admin_list_payment_alerts(uuid) from public, anon, authenticated;
revoke all on function public.admin_resolve_payment_alert(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.record_payment_reference(uuid, text, text, text) to service_role;
grant execute on function public.claim_payment_references(integer) to service_role;
grant execute on function public.settle_payment_reference(uuid, text, integer) to service_role;
grant execute on function public.latest_payment_reference(uuid) to service_role;
grant execute on function public.admin_list_payment_alerts(uuid) to service_role;
grant execute on function public.admin_resolve_payment_alert(uuid, uuid, text) to service_role;
