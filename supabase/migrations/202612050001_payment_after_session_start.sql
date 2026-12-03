-- =============================================================================
-- PAGAMENTOS — NUNCA CONFIRMAR AUTOMATICAMENTE DEPOIS DO INÍCIO DA TURMA
-- =============================================================================
-- Um Pix gerado antes do vencimento continua pagável por dias (homologação 4B-2,
-- T4). Até aqui, um pagamento identificado depois do início da turma podia ser
-- confirmado pela reconciliação se a conta de vagas fechasse, com e-mail de
-- confirmação para uma experiência que já aconteceu.
--
-- Depois desta migration:
--   * confirm_reservation_payment recusa, sem gravar nada, quando a turma já começou;
--   * reconcile_reservation_payment registra PAYMENT_AFTER_SESSION_START (com a
--     transação no provider_event_id), não confirma, não ocupa vaga e devolve
--     SESSION_STARTED;
--   * "Pagamentos para revisar" ganha o motivo PAID_AFTER_SESSION_START e o contador
--     paidAfterSessionStart.
--
-- Comparação em timestamptz contra now(): sem fuso envolvido. Margem de corte em
-- função própria (0 min = o horário de início), ajustável por migration de uma linha.
--
-- Não altera reservas, pagamentos, eventos, referências nem a confirmação manual
-- pelo painel. Reservas CONFIRMED, AWAITING_RESCHEDULE e CANCELLED seguem os
-- caminhos de hoje, que vêm antes da nova checagem.

-- Minutos antes do início a partir dos quais a confirmação automática para.
create or replace function public.payment_auto_confirm_cutoff_minutes()
returns integer language sql immutable as $$ select 0 $$;

-- A turma ainda aceita confirmação automática? Início desconhecido conta como não.
create or replace function public.payment_session_open_for_auto_confirm(p_starts_at timestamptz)
returns boolean language sql stable set search_path = public as $$
  select p_starts_at is not null
     and p_starts_at - make_interval(mins => public.payment_auto_confirm_cutoff_minutes()) > now()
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
    ),
    'paidAfterSessionStart', (
      select count(distinct pe.reservation_id) from public.payment_events pe
      join public.reservations r on r.id = pe.reservation_id
      where pe.event_type = 'PAYMENT_AFTER_SESSION_START'
        and r.status not in ('CONFIRMED', 'AWAITING_RESCHEDULE')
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

revoke all on function public.payment_auto_confirm_cutoff_minutes() from public, anon, authenticated;
revoke all on function public.payment_session_open_for_auto_confirm(timestamptz) from public, anon, authenticated;
revoke all on function public.confirm_reservation_payment(uuid, text, text, integer, text, jsonb) from public, anon, authenticated;
revoke all on function public.reconcile_reservation_payment(uuid, text, text, integer, text, jsonb) from public, anon, authenticated;
revoke all on function public.payment_review_reason(uuid) from public, anon, authenticated;
revoke all on function public.payment_review_counters() from public, anon, authenticated;

grant execute on function public.payment_auto_confirm_cutoff_minutes() to service_role;
grant execute on function public.payment_session_open_for_auto_confirm(timestamptz) to service_role;
grant execute on function public.confirm_reservation_payment(uuid, text, text, integer, text, jsonb) to service_role;
grant execute on function public.reconcile_reservation_payment(uuid, text, text, integer, text, jsonb) to service_role;
grant execute on function public.payment_review_reason(uuid) to service_role;
grant execute on function public.payment_review_counters() to service_role;
