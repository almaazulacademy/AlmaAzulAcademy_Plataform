-- ROLLBACK de `202612080001_reservation_checkout_coupons.sql`.
-- Devolve `begin_reservation_checkout` exatamente à versão da fase 4A (202612020001) e
-- remove `begin_reservation_checkout_with_coupon` e `reservation_checkout_begin`.
-- Não toca em reservas, usos, tentativas nem links: reservas com cupom já criadas
-- continuam valendo pelo valor gravado. Depois dele, o servidor publicado recusa
-- checkout com cupom (função ausente) e nunca cobra o preço cheio no lugar.
-- Rodar inteiro; idempotente.
begin;
set local lock_timeout = '5s';

drop function if exists public.begin_reservation_checkout_with_coupon(uuid, text, text, text, text, integer, text, uuid, text);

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

drop function if exists public.reservation_checkout_begin(uuid, text, text, text, text, integer, text, uuid, text);

revoke all on function public.begin_reservation_checkout(uuid, text, text, text, text, integer, text, uuid) from public, anon, authenticated;
grant execute on function public.begin_reservation_checkout(uuid, text, text, text, text, integer, text, uuid) to service_role;

commit;
