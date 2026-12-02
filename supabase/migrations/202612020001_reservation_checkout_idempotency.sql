-- =============================================================================
-- RESERVAS — IDEMPOTÊNCIA DO LINK DE PAGAMENTO
-- =============================================================================
-- Uma chave de idempotência, uma reserva e, por vez, um envio autorizado a pedir
-- o link à InfinitePay. A autorização é uma concessão com prazo, gravada em
-- `reservation_checkout_attempts` — que também é a trilha de auditoria.
--
-- `create_pre_reservation`, `attach_payment_checkout`, `cancel_pre_reservation`,
-- confirmação, reconciliação e expiração não mudam. Nenhuma linha existente muda.
-- A tabela não guarda dado pessoal nem link.

create table if not exists public.reservation_checkout_attempts (
  id uuid primary key default gen_random_uuid(),
  reservation_id uuid not null references public.reservations(id) on delete restrict,
  status text not null default 'STARTED'
    check (status in ('STARTED', 'COMPLETED', 'FAILED_DEFINITE', 'FAILED_UNCERTAIN', 'SUPERSEDED', 'DISCARDED')),
  error_code text check (error_code is null or error_code ~ '^[A-Z0-9_]{1,64}$'),
  -- Valor pedido ao gateway: um link só vale para a reserva que ainda custa isso.
  total_cents integer not null check (total_cents > 0),
  lease_until timestamptz not null,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create unique index if not exists reservation_checkout_attempts_one_started
  on public.reservation_checkout_attempts (reservation_id) where status = 'STARTED';
create index if not exists reservation_checkout_attempts_reservation_idx
  on public.reservation_checkout_attempts (reservation_id, created_at);

alter table public.reservation_checkout_attempts enable row level security;
revoke all on public.reservation_checkout_attempts from public, anon, authenticated, service_role;

-- Estado da reserva para quem reenvia a mesma chave. Null: pode gerar o link.
create or replace function public.reservation_checkout_state(p_reservation public.reservations)
returns text
language sql
stable
set search_path = public
as $$
  select case
    when (p_reservation).status::text in ('CONFIRMED', 'AWAITING_RESCHEDULE') then 'PAID'
    -- Venceu com um link nas mãos do cliente: o pagamento pode estar a caminho.
    -- Nunca convida a pagar de novo; um pedido novo exige recarregar a página.
    when (p_reservation).status::text = 'EXPIRED' and (p_reservation).checkout_url is not null then 'PAYMENT_CHECK'
    when (p_reservation).status::text <> 'PRE_RESERVED' then 'CLOSED'
    -- Em retenção o prazo do cliente já passou e o pagamento está em conferência.
    when (p_reservation).payment_hold_until is not null then 'PAYMENT_CHECK'
    when (p_reservation).expires_at <= now() then
      case when (p_reservation).checkout_url is not null then 'PAYMENT_CHECK' else 'CLOSED' end
    -- Turma cancelada, arquivada ou já iniciada não recebe pagamento novo.
    when not exists (
      select 1 from public.sessions s
      where s.id = (p_reservation).session_id and s.status::text in ('OPEN', 'CLOSED') and s.starts_at > now()
    ) then 'CLOSED'
    when (p_reservation).checkout_url is not null then 'READY'
  end
$$;

create or replace function public.begin_reservation_checkout(
  p_session_id uuid,
  p_full_name text,
  p_cpf text,
  p_phone text,
  p_email text,
  p_quantity integer,
  p_notes text,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  target public.reservations%rowtype;
  running public.reservation_checkout_attempts%rowtype;
  state text;
  token uuid;
  details jsonb;
begin
  -- Serializa a mesma chave antes de existir linha para travar: sem isso, o
  -- segundo envio simultâneo batia na chave única e recebia erro.
  perform pg_advisory_xact_lock(hashtextextended('reservation-checkout:' || p_idempotency_key::text, 0));

  select * into target from public.reservations where idempotency_key = p_idempotency_key for update;
  if not found then
    perform public.create_pre_reservation(p_session_id, p_full_name, p_cpf, p_phone, p_email, p_quantity, p_notes, p_idempotency_key);
    select * into target from public.reservations where idempotency_key = p_idempotency_key for update;
  else
    if target.cpf_hash is distinct from encode(digest(regexp_replace(p_cpf, E'\\D', '', 'g'), 'sha256'), 'hex') then
      raise exception 'IDEMPOTENCY_CONFLICT' using errcode = '23505';
    end if;
    state := public.reservation_checkout_state(target);
    if state in ('PAID', 'PAYMENT_CHECK', 'CLOSED') then return jsonb_build_object('state', state); end if;
    if target.session_id is distinct from p_session_id
       or target.quantity is distinct from p_quantity
       or target.full_name is distinct from trim(p_full_name)
       or target.phone is distinct from p_phone
       or target.email is distinct from lower(trim(p_email))
       or coalesce(target.notes, '') is distinct from coalesce(trim(p_notes), '') then
      return jsonb_build_object('state', 'MISMATCH');
    end if;
  end if;

  details := jsonb_build_object(
    'reservationId', target.id,
    'publicCode', target.public_code,
    'expiresAt', target.expires_at,
    'quantity', target.quantity,
    'totalCents', target.total_cents,
    'experienceTitle', (select e.title from public.experiences e where e.id = target.experience_id)
  );
  if target.checkout_url is not null then
    -- Link gerado por outro valor: não é devolvido nem substituído. Equipe confere.
    if exists (
      select 1 from public.reservation_checkout_attempts a
      where a.reservation_id = target.id and a.status = 'COMPLETED' and a.total_cents <> target.total_cents
    ) then return jsonb_build_object('state', 'PAYMENT_CHECK'); end if;
    return details || jsonb_build_object('state', 'READY', 'checkoutUrl', target.checkout_url);
  end if;
  -- Sem tempo para pedir e gravar um link: melhor um pedido novo que um link que nasce vencido.
  if target.expires_at <= now() + interval '30 seconds' then return jsonb_build_object('state', 'CLOSED'); end if;

  select * into running from public.reservation_checkout_attempts
  where reservation_id = target.id and status = 'STARTED' for update;
  if found then
    if running.lease_until > now() then return jsonb_build_object('state', 'IN_PROGRESS'); end if;
    update public.reservation_checkout_attempts
    set status = 'SUPERSEDED', finished_at = now() where id = running.id;
  end if;

  -- 45 s: acima do teto de espera do gateway (20 s) mais as gravações.
  insert into public.reservation_checkout_attempts (reservation_id, total_cents, lease_until)
  values (target.id, target.total_cents, now() + interval '45 seconds') returning id into token;
  return details || jsonb_build_object('state', 'START', 'token', token);
end;
$$;

create or replace function public.complete_reservation_checkout(
  p_reservation_id uuid,
  p_token uuid,
  p_provider text,
  p_provider_reference text,
  p_checkout_url text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  target public.reservations%rowtype;
  mine public.reservation_checkout_attempts%rowtype;
  state text;
begin
  if coalesce(p_checkout_url, '') = '' then raise exception 'INVALID_CHECKOUT_URL' using errcode = '22023'; end if;
  select * into target from public.reservations where id = p_reservation_id for update;
  if not found then return jsonb_build_object('state', 'CLOSED'); end if;
  select * into mine from public.reservation_checkout_attempts
  where id = p_token and reservation_id = target.id for update;
  if not found then return jsonb_build_object('state', 'IN_PROGRESS'); end if;

  state := public.reservation_checkout_state(target);
  -- Repetição da mesma gravação (a resposta se perdeu).
  if mine.status = 'COMPLETED' and state = 'READY' and target.checkout_url = p_checkout_url then
    return jsonb_build_object('state', 'READY', 'checkoutUrl', target.checkout_url, 'expiresAt', target.expires_at);
  end if;
  if mine.status <> 'STARTED' or state is not null or mine.total_cents <> target.total_cents then
    update public.reservation_checkout_attempts
    set status = 'DISCARDED', finished_at = now() where id = mine.id and status in ('STARTED', 'SUPERSEDED');
    -- O link vencedor, se houver, é o que vale; este nunca é entregue.
    if state = 'READY' then
      return jsonb_build_object('state', 'READY', 'checkoutUrl', target.checkout_url, 'expiresAt', target.expires_at);
    end if;
    return jsonb_build_object('state', coalesce(state, 'IN_PROGRESS'));
  end if;

  update public.reservations
  set payment_provider = p_provider,
      provider_reference = p_provider_reference,
      checkout_url = p_checkout_url,
      -- Devolve as 2 horas da pré-reserva se uma falha incerta tiver encurtado o prazo.
      expires_at = greatest(expires_at, created_at + interval '2 hours'),
      updated_at = now()
  where id = target.id
  returning * into target;
  update public.reservation_checkout_attempts set status = 'COMPLETED', finished_at = now() where id = mine.id;
  return jsonb_build_object('state', 'READY', 'checkoutUrl', target.checkout_url, 'expiresAt', target.expires_at);
end;
$$;

-- 'CANCELLED': falha certa, sem nenhum link possível; a vaga volta na hora.
-- 'KEPT': um link pode existir na InfinitePay; a reserva fica por até 15 minutos.
-- 'IGNORED': a concessão não é mais deste envio; nada muda.
create or replace function public.fail_reservation_checkout(
  p_reservation_id uuid,
  p_token uuid,
  p_definite boolean,
  p_code text
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  target public.reservations%rowtype;
  safe_to_cancel boolean;
begin
  select * into target from public.reservations where id = p_reservation_id for update;
  if not found then return 'IGNORED'; end if;
  update public.reservation_checkout_attempts
  set status = case when p_definite then 'FAILED_DEFINITE' else 'FAILED_UNCERTAIN' end,
      error_code = p_code, finished_at = now()
  where id = p_token and reservation_id = target.id and status = 'STARTED';
  if not found then return 'IGNORED'; end if;
  if target.status::text <> 'PRE_RESERVED' or target.checkout_url is not null then return 'IGNORED'; end if;

  safe_to_cancel := coalesce(p_definite, false) and not exists (
    select 1 from public.reservation_checkout_attempts a
    where a.reservation_id = target.id and a.status <> 'FAILED_DEFINITE'
  );
  if safe_to_cancel then
    update public.reservations set status = 'CANCELLED', cancelled_at = now(), updated_at = now() where id = target.id;
    return 'CANCELLED';
  end if;
  update public.reservations
  set expires_at = least(expires_at, now() + interval '15 minutes'), updated_at = now()
  where id = target.id;
  return 'KEPT';
end;
$$;

revoke all on function public.reservation_checkout_state(public.reservations) from public, anon, authenticated, service_role;
revoke all on function public.begin_reservation_checkout(uuid, text, text, text, text, integer, text, uuid) from public, anon, authenticated;
revoke all on function public.complete_reservation_checkout(uuid, uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.fail_reservation_checkout(uuid, uuid, boolean, text) from public, anon, authenticated;
grant execute on function public.begin_reservation_checkout(uuid, text, text, text, text, integer, text, uuid) to service_role;
grant execute on function public.complete_reservation_checkout(uuid, uuid, text, text, text) to service_role;
grant execute on function public.fail_reservation_checkout(uuid, uuid, boolean, text) to service_role;
