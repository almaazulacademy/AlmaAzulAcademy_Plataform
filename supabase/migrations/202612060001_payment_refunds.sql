-- =============================================================================
-- PAGAMENTOS — REGISTRO AUDITÁVEL DE ESTORNOS (Correção B)
-- =============================================================================
-- A InfinitePay não estorna nem informa estornos pela API, e o payment_check continua
-- dizendo paid=true depois de um estorno (homologação 4B-2, T7). O site, portanto,
-- não tem como descobrir um estorno sozinho. Esta migration cria o lugar onde o
-- administrador principal registra o estorno que conferiu no extrato ou no
-- comprovante da InfinitePay, e faz o resto do sistema respeitar esse registro.
--
--   * payment_refunds: só acrescenta. Estorno errado se anula com outra linha (VOID),
--     nunca com update ou delete. O pagamento original e os eventos não mudam.
--   * payment_ledger_entries: cada transação que trouxe dinheiro, uma vez só, com o
--     valor recebido e quanto já foi estornado.
--   * admin_record_payment_refund / admin_void_payment_refund: só o administrador
--     principal, com chave de idempotência, trava da reserva, teto pelo valor pago,
--     confirmação do valor digitado de novo e auditoria.
--   * Confirmação automática recusa transação com estorno registrado; a fila de
--     identificadores não alerta sobre ela; a revisão some quando tudo foi devolvido.
--   * admin_payment_cash_summary: recebido bruto, estornos registrados, líquido e a
--     lista do que provavelmente precisa de estorno e ainda não tem registro.
--
-- Depende de 202612050001 (redefine as mesmas funções a partir daquela versão).
-- Não altera nenhuma reserva, pagamento, evento ou referência existente.

create table if not exists public.payment_refunds (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('REFUND', 'VOID')),
  reservation_id uuid not null references public.reservations(id) on delete restrict,
  transaction_id text not null check (transaction_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  amount_cents integer not null check (amount_cents > 0),
  refunded_at timestamptz,
  reason text not null check (char_length(btrim(reason)) between 3 and 500),
  evidence text check (evidence is null or char_length(btrim(evidence)) between 3 and 300),
  voids_refund_id uuid unique references public.payment_refunds(id) on delete restrict,
  idempotency_key uuid not null unique,
  recorded_by uuid not null,
  recorded_at timestamptz not null default now(),
  constraint payment_refunds_shape check (
    (kind = 'REFUND' and voids_refund_id is null and refunded_at is not null and evidence is not null)
    or (kind = 'VOID' and voids_refund_id is not null and refunded_at is null)
  )
);
create index if not exists payment_refunds_transaction_idx on public.payment_refunds (reservation_id, transaction_id);
alter table public.payment_refunds enable row level security;
revoke all on public.payment_refunds from public, anon, authenticated, service_role;

-- O livro por reserva lê payment_events pela reserva; a tabela não tinha esse índice.
create index if not exists payment_events_reservation_idx on public.payment_events (reservation_id);

-- Só acrescenta: nem a service role altera ou apaga um registro.
create or replace function public.payment_refunds_append_only()
returns trigger language plpgsql as $$
begin
  raise exception 'PAYMENT_REFUNDS_APPEND_ONLY' using errcode = '42501';
end;
$$;
drop trigger if exists payment_refunds_append_only on public.payment_refunds;
create trigger payment_refunds_append_only before update or delete on public.payment_refunds
for each row execute function public.payment_refunds_append_only();
drop trigger if exists payment_refunds_no_truncate on public.payment_refunds;
create trigger payment_refunds_no_truncate before truncate on public.payment_refunds
for each statement execute function public.payment_refunds_append_only();

-- Cada transação que trouxe dinheiro, uma vez só. Eventos de confirmação e de
-- pagamento tardio usam a transação com sufixo (":reconciled", ":after-start"...);
-- o sufixo sai para agrupar. Referências aprovadas que nunca viraram evento (segundo
-- pagamento, pagamento em reserva cancelada) também entram.
create or replace function public.payment_ledger_entries(p_reservation_id uuid default null)
returns table (
  reservation_id uuid, transaction_id text, amount_cents integer, confirmed boolean,
  first_seen_at timestamptz, origin text, refunded_cents integer
)
language sql stable security definer set search_path = public as $$
  with money as (
    select pe.reservation_id,
           regexp_replace(pe.provider_event_id, ':(reconciled|after-start|no-capacity|mismatch|refunded)$', '') as tx,
           pe.amount_cents,
           pe.event_type in ('PAYMENT_CONFIRMED', 'PAYMENT_CONFIRMED_RECONCILED') as confirmed,
           pe.processed_at as seen_at,
           pe.event_type as origin
    from public.payment_events pe
    where pe.event_type in (
      -- PAYMENT_CONFIRMED_MANUAL fica de fora: é decisão do painel ('manual-<uuid>'),
      -- não dinheiro que entrou pela InfinitePay. Contá-la duplicaria o pagamento
      -- tardio que ela confirma (remarcação) e inventaria receita nas cortesias.
      'PAYMENT_CONFIRMED', 'PAYMENT_CONFIRMED_RECONCILED',
      'PAYMENT_AFTER_EXPIRATION', 'PAYMENT_AFTER_EXPIRATION_NO_CAPACITY', 'PAYMENT_AFTER_SESSION_START',
      'PAYMENT_AMOUNT_MISMATCH', 'PAYMENT_REFUNDED_NOT_CONFIRMED'
    ) and pe.amount_cents > 0
      and (p_reservation_id is null or pe.reservation_id = p_reservation_id)
    union all
    select p.reservation_id, p.transaction_id, coalesce(p.charged_cents, r.total_cents), false, p.first_seen_at,
           case when p.state = 'APPROVED' then 'PAYMENT_REFERENCE_APPROVED' else 'PAYMENT_REFERENCE_PENDING' end
    from public.payment_references p join public.reservations r on r.id = p.reservation_id
    where (p_reservation_id is null or p.reservation_id = p_reservation_id)
      and (p.state = 'APPROVED'
           -- Transação vista e ainda não verificada (consulta inconclusiva), mas que o
           -- administrador já estornou e registrou: entra para o caixa fechar.
           or exists (select 1 from public.payment_refunds f where f.reservation_id = p.reservation_id and f.transaction_id = p.transaction_id))
  ), grouped as (
    select m.reservation_id, m.tx, max(m.amount_cents)::integer as amount_cents, bool_or(m.confirmed) as confirmed,
           min(m.seen_at) as first_seen_at,
           (array_agg(m.origin order by m.confirmed desc, m.seen_at))[1] as origin
    from money m group by m.reservation_id, m.tx
  ), refunds as (
    select f.reservation_id, f.transaction_id, sum(f.amount_cents)::integer as cents
    from public.payment_refunds f
    where f.kind = 'REFUND' and not exists (select 1 from public.payment_refunds v where v.voids_refund_id = f.id)
      and (p_reservation_id is null or f.reservation_id = p_reservation_id)
    group by f.reservation_id, f.transaction_id
  )
  select g.reservation_id, g.tx, g.amount_cents, g.confirmed, g.first_seen_at, g.origin, coalesce(f.cents, 0)
  from grouped g left join refunds f on f.reservation_id = g.reservation_id and f.transaction_id = g.tx
$$;

-- Quanto desta transação já foi estornado (registros ativos). Aceita a transação com
-- ou sem o sufixo dos eventos.
create or replace function public.payment_refunded_cents(p_reservation_id uuid, p_transaction_id text)
returns integer language sql stable security definer set search_path = public as $$
  select coalesce(sum(f.amount_cents), 0)::integer
  from public.payment_refunds f
  where f.reservation_id = p_reservation_id
    and f.transaction_id = regexp_replace(coalesce(p_transaction_id, ''), ':(reconciled|after-start|no-capacity|mismatch|refunded)$', '')
    and f.kind = 'REFUND'
    and not exists (select 1 from public.payment_refunds v where v.voids_refund_id = f.id)
$$;

-- NONE: nada estornado. PARTIAL: algo estornado. FULL: tudo o que entrou foi devolvido.
create or replace function public.reservation_refund_state(p_reservation_id uuid)
returns text language plpgsql stable security definer set search_path = public as $$
declare paid integer; back integer; open_items integer;
begin
  -- Caminho comum (sem nenhum estorno): uma consulta indexada e sai.
  if not exists (select 1 from public.payment_refunds f where f.reservation_id = p_reservation_id and f.kind = 'REFUND') then
    return 'NONE';
  end if;
  select coalesce(sum(l.amount_cents), 0), coalesce(sum(l.refunded_cents), 0), count(*) filter (where l.refunded_cents < l.amount_cents)
    into paid, back, open_items
  from public.payment_ledger_entries(p_reservation_id) l;
  if back = 0 then return 'NONE'; end if;
  if open_items = 0 and paid > 0 then return 'FULL'; end if;
  return 'PARTIAL';
end;
$$;

create or replace function public.admin_record_payment_refund(
  p_actor_id uuid, p_reservation_id uuid, p_transaction_id text, p_amount_cents integer,
  p_confirm_amount_cents integer, p_refunded_at timestamptz, p_reason text, p_evidence text, p_idempotency_key uuid
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  entry record;
  existing public.payment_refunds%rowtype;
  created public.payment_refunds%rowtype;
  tx text := btrim(coalesce(p_transaction_id, ''));
  why text := nullif(btrim(coalesce(p_reason, '')), '');
  proof text := nullif(btrim(coalesce(p_evidence, '')), '');
begin
  if not public.is_active_owner_admin(p_actor_id) then raise exception 'ADMIN_FORBIDDEN' using errcode = '42501'; end if;
  if p_idempotency_key is null then raise exception 'IDEMPOTENCY_KEY_REQUIRED' using errcode = '22023'; end if;
  if why is null or char_length(why) not between 3 and 500 then raise exception 'REASON_REQUIRED' using errcode = '22023'; end if;
  if proof is null or char_length(proof) not between 3 and 300 then raise exception 'EVIDENCE_REQUIRED' using errcode = '22023'; end if;
  if coalesce(p_amount_cents, 0) <= 0 then raise exception 'INVALID_AMOUNT' using errcode = '22023'; end if;
  if p_confirm_amount_cents is distinct from p_amount_cents then raise exception 'AMOUNT_NOT_CONFIRMED' using errcode = '22023'; end if;
  if p_refunded_at is null or p_refunded_at > now() + interval '5 minutes' then raise exception 'INVALID_REFUND_DATE' using errcode = '22023'; end if;

  -- Trava a reserva: dois registros simultâneos somam um depois do outro.
  perform 1 from public.reservations where id = p_reservation_id for update;
  if not found then raise exception 'RESERVATION_NOT_FOUND' using errcode = 'P0002'; end if;

  select * into existing from public.payment_refunds where idempotency_key = p_idempotency_key;
  if found then
    if existing.kind = 'REFUND' and existing.reservation_id = p_reservation_id and existing.transaction_id = tx
       and existing.amount_cents = p_amount_cents and existing.recorded_by = p_actor_id then
      return jsonb_build_object('id', existing.id, 'duplicate', true);
    end if;
    raise exception 'IDEMPOTENCY_CONFLICT' using errcode = '23505';
  end if;

  select * into entry from public.payment_ledger_entries(p_reservation_id) l where l.transaction_id = tx;
  if not found then
    -- Transação conhecida pela fila e ainda sem verificação: o teto é o valor cobrado
    -- (se houver) ou o total da reserva. Registrar antes de verificar impede que o
    -- "Verificar pagamento" confirme um pagamento já devolvido.
    select r_ref.reservation_id, r_ref.transaction_id, coalesce(r_ref.charged_cents, res.total_cents) as amount_cents,
           false as confirmed, r_ref.first_seen_at, 'PAYMENT_REFERENCE_PENDING' as origin,
           public.payment_refunded_cents(p_reservation_id, tx) as refunded_cents
      into entry
    from public.payment_references r_ref join public.reservations res on res.id = r_ref.reservation_id
    where r_ref.reservation_id = p_reservation_id and r_ref.transaction_id = tx;
    if not found then raise exception 'TRANSACTION_NOT_IN_RESERVATION' using errcode = 'P0002'; end if;
  end if;
  if entry.refunded_cents + p_amount_cents > entry.amount_cents then raise exception 'REFUND_EXCEEDS_PAYMENT' using errcode = '22023'; end if;
  if p_refunded_at < entry.first_seen_at - interval '1 day' then raise exception 'REFUND_BEFORE_PAYMENT' using errcode = '22023'; end if;

  insert into public.payment_refunds (kind, reservation_id, transaction_id, amount_cents, refunded_at, reason, evidence, idempotency_key, recorded_by)
  values ('REFUND', p_reservation_id, tx, p_amount_cents, p_refunded_at, why, proof, p_idempotency_key, p_actor_id)
  returning * into created;

  -- Estorno total da transação encerra o alerta aberto dela, com a referência do registro.
  if entry.refunded_cents + p_amount_cents >= entry.amount_cents then
    update public.payment_references
    set resolved_at = now(), resolved_by = p_actor_id, resolution = 'Estorno registrado (' || created.id::text || ')'
    where reservation_id = p_reservation_id and transaction_id = tx and alert is not null and resolved_at is null;
  end if;

  insert into public.admin_audit_log (actor_user_id, action, entity_type, entity_id, reason, metadata)
  values (p_actor_id, 'PAYMENT_REFUND_RECORDED', 'RESERVATION', p_reservation_id, why,
          jsonb_build_object('refundId', created.id, 'transactionId', tx, 'amountCents', p_amount_cents,
                             'paidCents', entry.amount_cents, 'refundedAt', p_refunded_at, 'evidence', proof));
  return jsonb_build_object('id', created.id, 'duplicate', false,
    'refundedCents', entry.refunded_cents + p_amount_cents, 'paidCents', entry.amount_cents);
end;
$$;

create or replace function public.admin_void_payment_refund(p_actor_id uuid, p_refund_id uuid, p_reason text, p_idempotency_key uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  target public.payment_refunds%rowtype;
  existing public.payment_refunds%rowtype;
  created public.payment_refunds%rowtype;
  why text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  if not public.is_active_owner_admin(p_actor_id) then raise exception 'ADMIN_FORBIDDEN' using errcode = '42501'; end if;
  if p_idempotency_key is null then raise exception 'IDEMPOTENCY_KEY_REQUIRED' using errcode = '22023'; end if;
  if why is null or char_length(why) not between 3 and 500 then raise exception 'REASON_REQUIRED' using errcode = '22023'; end if;
  select * into target from public.payment_refunds where id = p_refund_id;
  if not found or target.kind <> 'REFUND' then raise exception 'REFUND_NOT_FOUND' using errcode = 'P0002'; end if;
  perform 1 from public.reservations where id = target.reservation_id for update;
  select * into existing from public.payment_refunds where idempotency_key = p_idempotency_key;
  if found then
    if existing.kind = 'VOID' and existing.voids_refund_id = p_refund_id then return jsonb_build_object('id', existing.id, 'duplicate', true); end if;
    raise exception 'IDEMPOTENCY_CONFLICT' using errcode = '23505';
  end if;
  if exists (select 1 from public.payment_refunds where voids_refund_id = p_refund_id) then raise exception 'REFUND_ALREADY_VOIDED' using errcode = '23505'; end if;
  insert into public.payment_refunds (kind, reservation_id, transaction_id, amount_cents, reason, voids_refund_id, idempotency_key, recorded_by)
  values ('VOID', target.reservation_id, target.transaction_id, target.amount_cents, why, target.id, p_idempotency_key, p_actor_id)
  returning * into created;
  insert into public.admin_audit_log (actor_user_id, action, entity_type, entity_id, reason, metadata)
  values (p_actor_id, 'PAYMENT_REFUND_VOIDED', 'RESERVATION', target.reservation_id, why,
          jsonb_build_object('voidId', created.id, 'refundId', target.id, 'transactionId', target.transaction_id, 'amountCents', target.amount_cents));
  return jsonb_build_object('id', created.id, 'duplicate', false);
end;
$$;

-- Pagamentos e estornos de uma reserva, para o detalhe no painel.
create or replace function public.admin_reservation_payments(p_actor_id uuid, p_reservation_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_active_admin(p_actor_id) then raise exception 'ADMIN_FORBIDDEN' using errcode = '42501'; end if;
  return jsonb_build_object(
    'refundState', public.reservation_refund_state(p_reservation_id),
    'payments', coalesce((select jsonb_agg(jsonb_build_object(
        'transactionId', l.transaction_id, 'amountCents', l.amount_cents, 'confirmed', l.confirmed,
        'firstSeenAt', l.first_seen_at, 'origin', l.origin, 'refundedCents', l.refunded_cents) order by l.first_seen_at)
      from public.payment_ledger_entries(p_reservation_id) l), '[]'::jsonb)
      -- Transações vistas e ainda não verificadas: podem receber registro de estorno
      -- antes de qualquer verificação (que, com paid=true, confirmaria a reserva).
      || coalesce((select jsonb_agg(jsonb_build_object(
        'transactionId', p.transaction_id, 'amountCents', coalesce(p.charged_cents, r.total_cents), 'confirmed', false,
        'firstSeenAt', p.first_seen_at, 'origin', 'PAYMENT_REFERENCE_PENDING', 'refundedCents', 0) order by p.first_seen_at)
      from public.payment_references p join public.reservations r on r.id = p.reservation_id
      where p.reservation_id = p_reservation_id and p.state <> 'APPROVED'
        and not exists (select 1 from public.payment_ledger_entries(p_reservation_id) l where l.transaction_id = p.transaction_id)), '[]'::jsonb),
    'refunds', coalesce((select jsonb_agg(jsonb_build_object(
        'id', f.id, 'kind', f.kind, 'transactionId', f.transaction_id, 'amountCents', f.amount_cents,
        'refundedAt', f.refunded_at, 'reason', f.reason, 'evidence', f.evidence, 'voidsRefundId', f.voids_refund_id,
        'voided', exists (select 1 from public.payment_refunds v where v.voids_refund_id = f.id),
        'recordedAt', f.recorded_at) order by f.recorded_at)
      from public.payment_refunds f where f.reservation_id = p_reservation_id), '[]'::jsonb)
  );
end;
$$;

-- Caixa: o que entrou, o que foi devolvido e o que provavelmente precisa de estorno.
-- "Sem destino": dinheiro que não sustenta uma reserva confirmada (reserva cancelada
-- ou expirada, segundo pagamento, pago depois do início) e ainda não foi todo estornado.
create or replace function public.admin_payment_cash_summary(p_actor_id uuid, p_limit integer default 50)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare batch integer := least(greatest(coalesce(p_limit, 50), 1), 200);
begin
  if not public.is_active_admin(p_actor_id) then raise exception 'ADMIN_FORBIDDEN' using errcode = '42501'; end if;
  return (
    with ledger as (
      -- Uma reserva confirmada é sustentada por uma transação só: a que a confirmou
      -- ou, se a confirmação foi manual (remarcação de pagamento tardio), a primeira
      -- ainda não estornada. As demais (segundo pagamento etc.) ficam sem destino.
      select l.*, r.status::text as status, r.public_code,
             (r.status::text in ('CONFIRMED', 'AWAITING_RESCHEDULE')
              and row_number() over (partition by l.reservation_id
                order by l.confirmed desc, (l.refunded_cents < l.amount_cents) desc, l.first_seen_at, l.transaction_id) = 1
              and (l.confirmed or l.refunded_cents < l.amount_cents)) as backs_reservation
      from public.payment_ledger_entries(null) l join public.reservations r on r.id = l.reservation_id
    ), loose as (
      select * from ledger where not backs_reservation and refunded_cents < amount_cents
    )
    select jsonb_build_object(
      'grossCents', (select coalesce(sum(amount_cents), 0) from ledger),
      'refundedCents', (select coalesce(sum(refunded_cents), 0) from ledger),
      'netCents', (select coalesce(sum(amount_cents - refunded_cents), 0) from ledger),
      'monthGrossCents', (select coalesce(sum(amount_cents), 0) from ledger where first_seen_at >= date_trunc('month', now())),
      'monthRefundedCents', (select coalesce(sum(f.amount_cents), 0) from public.payment_refunds f
        where f.kind = 'REFUND' and f.refunded_at >= date_trunc('month', now())
          and not exists (select 1 from public.payment_refunds v where v.voids_refund_id = f.id)),
      -- Confirmadas sem nenhum dinheiro da InfinitePay registrado (cortesia, pagamento
      -- por fora): não entram no bruto; aparecem só como contagem.
      'manualOnlyCount', (select count(*) from public.reservations r
        where r.status::text in ('CONFIRMED', 'AWAITING_RESCHEDULE')
          and exists (select 1 from public.payment_events pe where pe.reservation_id = r.id and pe.event_type = 'PAYMENT_CONFIRMED_MANUAL')
          and not exists (select 1 from ledger l where l.reservation_id = r.id)),
      'looseCount', (select count(*) from loose),
      'looseCents', (select coalesce(sum(amount_cents - refunded_cents), 0) from loose),
      'loose', coalesce((select jsonb_agg(item) from (
          select jsonb_build_object('reservationId', reservation_id, 'publicCode', public_code, 'status', status,
            'transactionId', transaction_id, 'amountCents', amount_cents, 'refundedCents', refunded_cents,
            'origin', origin, 'firstSeenAt', first_seen_at) as item
          from loose order by first_seen_at desc limit batch) x), '[]'::jsonb),
      'confirmedFullyRefunded', coalesce((select jsonb_agg(item) from (
          select jsonb_build_object('reservationId', r.id, 'publicCode', r.public_code, 'totalCents', r.total_cents) as item
          from public.reservations r
          where r.status::text in ('CONFIRMED', 'AWAITING_RESCHEDULE') and public.reservation_refund_state(r.id) = 'FULL'
          order by r.updated_at desc limit batch) x), '[]'::jsonb)
    )
  );
end;
$$;

create or replace function public.confirm_reservation_payment(
  p_reservation_id uuid,
  p_provider text,
  p_provider_event_id text,
  p_amount_cents integer,
  p_receipt_url text,
  p_payload jsonb
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  target public.reservations%rowtype;
  session_start timestamptz;
begin
  select * into target from public.reservations where id = p_reservation_id for update;
  if not found then return false; end if;
  if target.status = 'CONFIRMED' then return true; end if;
  if target.status = 'AWAITING_RESCHEDULE' then return false; end if;
  -- Transação com estorno registrado pelo administrador: nunca confirma aqui. O
  -- payment_check continua dizendo paid=true depois de um estorno (homologação T7).
  if public.payment_refunded_cents(target.id, p_provider_event_id) > 0 then return false; end if;
  -- Turma já iniciada: nunca confirma aqui, nem grava nada. A recusa leva o
  -- chamador a reconcile_reservation_payment, que registra o pagamento e o alerta.
  -- Trava compartilhada na turma, na mesma ordem (reserva, depois turma) usada pela
  -- reconciliação e pela confirmação administrativa: uma troca de horário
  -- simultânea espera esta decisão terminar.
  select s.starts_at into session_start from public.sessions s where s.id = target.session_id for share;
  if not public.payment_session_open_for_auto_confirm(session_start) then return false; end if;
  if target.status <> 'PRE_RESERVED' or target.expires_at <= now() then
    insert into public.payment_events (
      reservation_id, provider, provider_event_id, event_type, amount_cents, payload
    ) values (
      target.id, p_provider, p_provider_event_id, 'PAYMENT_AFTER_EXPIRATION', p_amount_cents,
      p_payload || jsonb_build_object('receipt_url', p_receipt_url)
    ) on conflict (provider, provider_event_id) do nothing;
    update public.reservations set status = 'EXPIRED', updated_at = now()
    where id = target.id and status = 'PRE_RESERVED';
    return false;
  end if;
  if target.total_cents <> p_amount_cents then return false; end if;

  insert into public.payment_events (
    reservation_id, provider, provider_event_id, event_type, amount_cents, payload
  ) values (
    target.id, p_provider, p_provider_event_id, 'PAYMENT_CONFIRMED', p_amount_cents,
    p_payload || jsonb_build_object('receipt_url', p_receipt_url)
  ) on conflict (provider, provider_event_id) do nothing;

  update public.reservations
  set status = 'CONFIRMED',
      confirmed_at = now(),
      provider_reference = p_provider_event_id,
      payment_hold_until = null,
      last_reconciled_at = now(),
      last_reconciliation_code = 'CONFIRMED',
      updated_at = now()
  where id = target.id;
  return true;
end;
$$;

create or replace function public.reconcile_reservation_payment(
  p_reservation_id uuid,
  p_provider text,
  p_provider_event_id text,
  p_amount_cents integer,
  p_receipt_url text,
  p_payload jsonb
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  target public.reservations%rowtype;
  target_session public.sessions%rowtype;
  occupied integer;
  event_id text;
begin
  select * into target from public.reservations where id = p_reservation_id for update;
  if not found then return 'NOT_FOUND'; end if;
  if target.status = 'CONFIRMED' then return 'ALREADY_CONFIRMED'; end if;
  if target.status = 'AWAITING_RESCHEDULE' then return 'AWAITING_RESCHEDULE'; end if;
  if target.status = 'CANCELLED' then
    perform public.record_reconciliation_result(target.id, 'CANCELLED');
    return 'CANCELLED';
  end if;

  -- Estorno já registrado para esta transação: registra a tentativa e não confirma,
  -- não ocupa vaga e não envia e-mail. paid=true não prova ausência de estorno.
  if public.payment_refunded_cents(target.id, p_provider_event_id) > 0 then
    perform public.record_payment_attempt(
      target.id, p_provider, coalesce(nullif(trim(p_provider_event_id), ''), gen_random_uuid()::text) || ':refunded',
      'PAYMENT_REFUNDED_NOT_CONFIRMED', greatest(coalesce(p_amount_cents, 0), 0),
      coalesce(p_payload, '{}'::jsonb) || jsonb_build_object('receipt_url', p_receipt_url, 'previous_status', target.status)
    );
    update public.reservations
    set expires_at = least(expires_at, now()),
        payment_hold_until = now(),
        last_reconciled_at = now(),
        last_reconciliation_code = 'REFUNDED',
        updated_at = now()
    where id = target.id and status = 'PRE_RESERVED';
    perform public.record_reconciliation_result(target.id, 'REFUNDED');
    return 'REFUNDED';
  end if;

  if target.total_cents <> p_amount_cents then
    perform public.record_payment_attempt(
      target.id, p_provider, coalesce(nullif(trim(p_provider_event_id), ''), gen_random_uuid()::text) || ':mismatch',
      'PAYMENT_AMOUNT_MISMATCH', greatest(coalesce(p_amount_cents, 0), 0),
      coalesce(p_payload, '{}'::jsonb) || jsonb_build_object('expected_cents', target.total_cents)
    );
    perform public.record_reconciliation_result(target.id, 'AMOUNT_MISMATCH');
    return 'AMOUNT_MISMATCH';
  end if;

  select * into target_session from public.sessions where id = target.session_id for update;
  if not found then return 'NOT_FOUND'; end if;
  if target_session.status = 'CANCELLED' then
    perform public.record_reconciliation_result(target.id, 'SESSION_CANCELLED');
    return 'SESSION_CANCELLED';
  end if;

  -- Turma já iniciada (ou dentro da margem de corte): o pagamento fica registrado
  -- com a identidade da transação, a reserva não é confirmada, não ocupa vaga e
  -- não dispara e-mail. Repetições do mesmo aviso não duplicam o evento.
  if not public.payment_session_open_for_auto_confirm(target_session.starts_at) then
    perform public.record_payment_attempt(
      target.id, p_provider, coalesce(nullif(trim(p_provider_event_id), ''), gen_random_uuid()::text) || ':after-start',
      'PAYMENT_AFTER_SESSION_START', greatest(coalesce(p_amount_cents, 0), 0),
      coalesce(p_payload, '{}'::jsonb) || jsonb_build_object(
        'receipt_url', p_receipt_url,
        'session_starts_at', target_session.starts_at,
        'previous_status', target.status
      )
    );
    update public.reservations
    set expires_at = least(expires_at, now()),
        payment_hold_until = now(),
        last_reconciled_at = now(),
        last_reconciliation_code = 'SESSION_STARTED',
        updated_at = now()
    where id = target.id and status = 'PRE_RESERVED';
    perform public.record_reconciliation_result(target.id, 'SESSION_STARTED');
    return 'SESSION_STARTED';
  end if;

  -- Materializa vencidas das outras reservas antes de recontar a ocupação.
  -- Reservas em janela de segurança têm `expires_at` no futuro e continuam
  -- ocupando — é o comportamento correto: elas também podem estar pagas.
  update public.reservations
  set status = 'EXPIRED', updated_at = now()
  where session_id = target.session_id
    and id <> target.id
    and status = 'PRE_RESERVED'
    and expires_at <= now();

  select coalesce(sum(quantity), 0)::integer into occupied
  from public.reservations
  where session_id = target.session_id
    and id <> target.id
    and (status = 'CONFIRMED' or (status = 'PRE_RESERVED' and expires_at > now()));

  if occupied + target.quantity > target_session.capacity then
    perform public.record_payment_attempt(
      target.id, p_provider, coalesce(nullif(trim(p_provider_event_id), ''), gen_random_uuid()::text) || ':no-capacity',
      'PAYMENT_AFTER_EXPIRATION_NO_CAPACITY', greatest(coalesce(p_amount_cents, 0), 0),
      coalesce(p_payload, '{}'::jsonb) || jsonb_build_object('receipt_url', p_receipt_url, 'occupied', occupied, 'capacity', target_session.capacity)
    );
    -- Solta o hold: a vaga não é mais desta reserva. O incidente fica gravado e
    -- visível; o que não pode acontecer é a capacidade ficar bloqueada por uma
    -- reserva que já não tem para onde ir.
    update public.reservations
    set expires_at = least(expires_at, now()),
        payment_hold_until = now(),
        last_reconciled_at = now(),
        last_reconciliation_code = 'NO_CAPACITY',
        updated_at = now()
    where id = target.id and status = 'PRE_RESERVED';
    perform public.record_reconciliation_result(target.id, 'NO_CAPACITY');
    return 'NO_CAPACITY';
  end if;

  event_id := coalesce(nullif(trim(p_provider_event_id), ''), gen_random_uuid()::text) || ':reconciled';
  insert into public.payment_events (
    reservation_id, provider, provider_event_id, event_type, amount_cents, payload
  ) values (
    target.id, p_provider, event_id, 'PAYMENT_CONFIRMED_RECONCILED', p_amount_cents,
    coalesce(p_payload, '{}'::jsonb) || jsonb_build_object('receipt_url', p_receipt_url, 'previous_status', target.status)
  )
  on conflict (provider, provider_event_id) do nothing;

  update public.reservations
  set status = 'CONFIRMED',
      confirmed_at = coalesce(confirmed_at, now()),
      cancelled_at = null,
      payment_provider = coalesce(payment_provider, p_provider),
      provider_reference = coalesce(provider_reference, p_provider_event_id),
      expires_at = greatest(expires_at, now() + interval '1 hour'),
      payment_hold_until = null,
      last_reconciled_at = now(),
      last_reconciliation_code = 'RECONCILED',
      updated_at = now()
  where id = target.id;

  return 'RECONCILED';
end;
$$;

create or replace function public.payment_review_reason(p_reservation_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    -- Tudo o que entrou nesta reserva já foi devolvido e registrado: nada a revisar.
    when public.reservation_refund_state(r.id) = 'FULL' then null
    when exists (select 1 from public.payment_events pe where pe.reservation_id = r.id and pe.event_type = 'PAYMENT_AFTER_SESSION_START')
      then 'PAID_AFTER_SESSION_START'
    when exists (select 1 from public.payment_events pe where pe.reservation_id = r.id and pe.event_type = 'PAYMENT_AFTER_EXPIRATION_NO_CAPACITY')
      then 'APPROVED_NO_CAPACITY'
    when exists (select 1 from public.payment_events pe where pe.reservation_id = r.id and pe.event_type = 'PAYMENT_AFTER_EXPIRATION')
      then 'PAID_NOT_CONFIRMED'
    when exists (select 1 from public.payment_events pe where pe.reservation_id = r.id and pe.event_type = 'PAYMENT_AMOUNT_MISMATCH')
      then 'AMOUNT_MISMATCH'
    when exists (select 1 from public.payment_events pe where pe.reservation_id = r.id and pe.event_type = 'PAYMENT_HOLD_EXHAUSTED')
      then 'HOLD_EXHAUSTED'
    when r.reconciliation_attempts >= 5 and coalesce(r.last_reconciliation_code, '') in ('PROVIDER_UNAVAILABLE', 'RECONCILE_FAILED')
      then 'RECONCILIATION_FAILING'
    when r.status = 'EXPIRED' and exists (select 1 from public.payment_events pe where pe.reservation_id = r.id and pe.event_type = 'PAYMENT_WEBHOOK_RECEIVED')
      then 'EXPIRED_WITH_PAYMENT_SIGNAL'
    else null
  end
  from public.reservations r
  where r.id = p_reservation_id;
$$;

create or replace function public.payment_review_counters()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'needsReview', (
      select count(*) from public.reservations r
      where r.status not in ('CONFIRMED', 'AWAITING_RESCHEDULE')
        and r.created_at > now() - interval '30 days'
        and public.payment_review_reason(r.id) is not null
    ),
    'approvedNoCapacity', (
      select count(distinct pe.reservation_id) from public.payment_events pe
      join public.reservations r on r.id = pe.reservation_id
      where pe.event_type = 'PAYMENT_AFTER_EXPIRATION_NO_CAPACITY'
        and r.status not in ('CONFIRMED', 'AWAITING_RESCHEDULE')
        and public.reservation_refund_state(r.id) <> 'FULL'
    ),
    'paidAfterSessionStart', (
      select count(distinct pe.reservation_id) from public.payment_events pe
      join public.reservations r on r.id = pe.reservation_id
      where pe.event_type = 'PAYMENT_AFTER_SESSION_START'
        and r.status not in ('CONFIRMED', 'AWAITING_RESCHEDULE')
        and public.reservation_refund_state(r.id) <> 'FULL'
    ),
    'onHold', (
      select count(*) from public.reservations r
      where r.status = 'PRE_RESERVED' and r.payment_hold_until is not null and r.payment_hold_until > now()
    ),
    'webhookFailures', (
      select count(*) from public.payment_webhook_log l
      where l.received_at > now() - interval '7 days' and coalesce(l.http_status, 200) >= 400
    ),
    'orphanWebhooks', (
      select count(*) from public.payment_webhook_log l
      where l.reservation_id is null and l.source = 'WEBHOOK'
        and l.received_at > now() - interval '30 days'
        and coalesce(l.outcome, '') in ('INVALID', 'FAILED')
    )
  );
$$;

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
    -- Transação com estorno registrado: o resultado é guardado sem alerta. Um estorno
    -- parcial também silencia: a decisão sobre o restante já é humana.
    if public.payment_refunded_cents(target.id, ref.transaction_id) > 0 then
      update public.payment_references
      set state = 'APPROVED', last_verdict = 'APPROVED', charged_cents = p_charged_cents, alert = null, alert_at = null
      where id = ref.id;
      return null;
    end if;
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

revoke all on function public.payment_refunds_append_only() from public, anon, authenticated;
revoke all on function public.payment_ledger_entries(uuid) from public, anon, authenticated;
revoke all on function public.payment_refunded_cents(uuid, text) from public, anon, authenticated;
revoke all on function public.reservation_refund_state(uuid) from public, anon, authenticated;
revoke all on function public.admin_record_payment_refund(uuid, uuid, text, integer, integer, timestamptz, text, text, uuid) from public, anon, authenticated;
revoke all on function public.admin_void_payment_refund(uuid, uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.admin_reservation_payments(uuid, uuid) from public, anon, authenticated;
revoke all on function public.admin_payment_cash_summary(uuid, integer) from public, anon, authenticated;
revoke all on function public.confirm_reservation_payment(uuid, text, text, integer, text, jsonb) from public, anon, authenticated;
revoke all on function public.reconcile_reservation_payment(uuid, text, text, integer, text, jsonb) from public, anon, authenticated;
revoke all on function public.payment_review_reason(uuid) from public, anon, authenticated;
revoke all on function public.payment_review_counters() from public, anon, authenticated;
revoke all on function public.settle_payment_reference(uuid, text, integer) from public, anon, authenticated;

grant execute on function public.payment_ledger_entries(uuid) to service_role;
grant execute on function public.payment_refunded_cents(uuid, text) to service_role;
grant execute on function public.reservation_refund_state(uuid) to service_role;
grant execute on function public.admin_record_payment_refund(uuid, uuid, text, integer, integer, timestamptz, text, text, uuid) to service_role;
grant execute on function public.admin_void_payment_refund(uuid, uuid, text, uuid) to service_role;
grant execute on function public.admin_reservation_payments(uuid, uuid) to service_role;
grant execute on function public.admin_payment_cash_summary(uuid, integer) to service_role;
grant execute on function public.confirm_reservation_payment(uuid, text, text, integer, text, jsonb) to service_role;
grant execute on function public.reconcile_reservation_payment(uuid, text, text, integer, text, jsonb) to service_role;
grant execute on function public.payment_review_reason(uuid) to service_role;
grant execute on function public.payment_review_counters() to service_role;
grant execute on function public.settle_payment_reference(uuid, text, integer) to service_role;
