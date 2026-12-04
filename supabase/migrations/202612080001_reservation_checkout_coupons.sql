-- =============================================================================
-- CUPONS — CHECKOUT PROTEGIDO COM CUPOM (Etapa 2)
-- =============================================================================
-- O checkout com link protegido (`begin_reservation_checkout`, fases 4A/4B)
-- passa a criar a reserva com cupom, dentro da mesma trava da chave de
-- idempotência. Nada muda para quem não envia cupom.
--
-- * `reservation_checkout_begin` (interna, sem permissão para ninguém) é o
--   corpo de antes, com o cupom como último parâmetro:
--   - chave nova sem cupom → `create_pre_reservation`, como sempre;
--   - chave nova com cupom → `create_pre_reservation_with_coupon`, que trava o
--     cupom e confere status, validade, experiência, limite, mínimo de
--     participantes e mínimo de cobrança, grava o unitário com desconto e o
--     uso. Qualquer recusa desfaz tudo: nenhuma reserva, vaga ou uso fica;
--   - chave que já tem reserva → o cupom pedido precisa ser o da reserva
--     (`coupon_redemptions.code`), ou nenhum dos dois. Diferente → `MISMATCH`,
--     como quantidade ou contato diferentes. Nunca valida o cupom de novo nem
--     grava outro uso: devolve a reserva como foi gravada.
-- * `begin_reservation_checkout` (mesma assinatura de antes) chama a interna
--   sem cupom. O código publicado hoje continua funcionando sem mudança.
-- * `begin_reservation_checkout_with_coupon` (nova) chama a interna com o
--   código. Só o servidor a chama, e só com `COUPONS_CHECKOUT_ENABLED=true`.
--
-- O valor cobrado continua sendo `reservations.total_cents` (quantidade ×
-- unitário com desconto): proteção do link, confirmação por valor exato,
-- reconciliação, alertas, corte no início da turma e estornos não mudam.
-- Usos de cupom continuam derivados do estado da reserva
-- (`coupon_redemption_state`): reservado enquanto a pré-reserva vale, contado
-- para sempre depois de pago, caducado quando a reserva expira ou é cancelada
-- sem pagamento. Nenhuma tabela, coluna ou linha existente muda.

create or replace function public.reservation_checkout_begin(
  p_session_id uuid,
  p_full_name text,
  p_cpf text,
  p_phone text,
  p_email text,
  p_quantity integer,
  p_notes text,
  p_idempotency_key uuid,
  p_coupon_code text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  wanted text := nullif(public.coupon_normalize_code(p_coupon_code), '');
  target public.reservations%rowtype;
  running public.reservation_checkout_attempts%rowtype;
  state text;
  token uuid;
  details jsonb;
  summary jsonb;
begin
  -- Serializa a mesma chave antes de existir linha para travar: sem isso, o
  -- segundo envio simultâneo batia na chave única e recebia erro.
  perform pg_advisory_xact_lock(hashtextextended('reservation-checkout:' || p_idempotency_key::text, 0));

  select * into target from public.reservations where idempotency_key = p_idempotency_key for update;
  if not found then
    if wanted is null then
      perform public.create_pre_reservation(p_session_id, p_full_name, p_cpf, p_phone, p_email, p_quantity, p_notes, p_idempotency_key);
    else
      -- Ordem de travas: chave → cupom → sessão. Uma recusa do cupom desfaz a transação inteira.
      perform public.create_pre_reservation_with_coupon(p_session_id, p_full_name, p_cpf, p_phone, p_email, p_quantity, p_notes, p_idempotency_key, wanted);
    end if;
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
       or coalesce(target.notes, '') is distinct from coalesce(trim(p_notes), '')
       -- Com cupom, sem cupom ou outro cupom: o valor seria outro.
       or (select cr.code from public.coupon_redemptions cr where cr.reservation_id = target.id) is distinct from wanted then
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
  -- Só reservas com cupom ganham o campo: sem cupom, a resposta é a de antes.
  summary := public.coupon_reservation_summary(target.id);
  if summary is not null then details := details || jsonb_build_object('coupon', summary); end if;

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

-- Mesma assinatura e mesmo comportamento de antes, para quem não envia cupom.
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
begin
  return public.reservation_checkout_begin(p_session_id, p_full_name, p_cpf, p_phone, p_email, p_quantity, p_notes, p_idempotency_key, null);
end;
$$;

-- Checkout com cupom. Código em branco não vira "sem cupom" em silêncio.
create or replace function public.begin_reservation_checkout_with_coupon(
  p_session_id uuid,
  p_full_name text,
  p_cpf text,
  p_phone text,
  p_email text,
  p_quantity integer,
  p_notes text,
  p_idempotency_key uuid,
  p_coupon_code text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if nullif(public.coupon_normalize_code(p_coupon_code), '') is null then
    raise exception using message = 'COUPON_NOT_FOUND', errcode = 'P0001';
  end if;
  return public.reservation_checkout_begin(p_session_id, p_full_name, p_cpf, p_phone, p_email, p_quantity, p_notes, p_idempotency_key, p_coupon_code);
end;
$$;

revoke all on function public.reservation_checkout_begin(uuid, text, text, text, text, integer, text, uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.begin_reservation_checkout(uuid, text, text, text, text, integer, text, uuid) from public, anon, authenticated;
revoke all on function public.begin_reservation_checkout_with_coupon(uuid, text, text, text, text, integer, text, uuid, text) from public, anon, authenticated;
grant execute on function public.begin_reservation_checkout(uuid, text, text, text, text, integer, text, uuid) to service_role;
grant execute on function public.begin_reservation_checkout_with_coupon(uuid, text, text, text, text, integer, text, uuid, text) to service_role;
