-- =============================================================================
-- CUPONS — CONSISTÊNCIA ATÔMICA DO PREÇO NO CHECKOUT (Etapa 3.1, A3)
-- =============================================================================
-- Nenhum link de pagamento sai com valor diferente do que o cliente viu e
-- aceitou no formulário. O navegador manda o total que mostrou
-- (`p_expected_total_cents`); o banco **nunca** o usa para calcular nada — só
-- compara com o total que acabou de gravar na reserva, na mesma transação.
--
-- * `reservation_checkout_begin_checked` (interna, sem permissão para
--   ninguém): o checkout **com cupom**. Mesmo corpo de
--   `reservation_checkout_begin`, mais a comparação:
--   - chave nova: o valor esperado é obrigatório. Ausente → recusa antes de
--     criar qualquer coisa. Presente → `create_pre_reservation_with_coupon`
--     cria a reserva (preço lido com a sessão travada, cupom travado) e, em
--     seguida, `total_cents` gravado é comparado com o esperado. Diferente →
--     `raise`, e o Postgres desfaz a transação inteira: nenhuma reserva, vaga,
--     uso de cupom, tentativa de checkout ou link;
--   - chave que já tem reserva: o valor gravado é imutável. Esperado igual (ou
--     ausente, tentativas anteriores a esta migration) → a reserva de sempre.
--     Esperado diferente → `PRICE_CHANGED` com o valor gravado, sem tocar na
--     reserva; o cliente confere e reenvia com a mesma chave.
-- * `begin_reservation_checkout_with_coupon_v2` (nova, só service_role): a
--   porta do servidor para o checkout com cupom. Nome novo, sem sobrecarga:
--   o PostgREST nunca escolhe entre duas assinaturas.
-- * `begin_reservation_checkout_with_coupon` (assinatura de antes): deixa de
--   criar reservas novas — recusa com `COUPON_UNAVAILABLE`, que o código
--   publicado hoje traduz para "cupom indisponível, nada foi criado". Uma chave
--   que já tem reserva continua sendo retomada como foi gravada. Assim, omitir
--   o valor esperado nunca abre um caminho sem a proteção.
-- * `create_pre_reservation_with_coupon` perde o `execute` de service_role
--   (nenhum código a chama direto); continua rodando dentro das funções acima.
--
-- Sem cupom nada muda: `begin_reservation_checkout` e
-- `reservation_checkout_begin` não são tocadas (nem o corpo, nem as
-- permissões). Nenhuma tabela, coluna ou linha existente muda; nenhum valor
-- de reserva é recalculado.
--
-- Ordem de travas (igual à de hoje): chave (advisory) → cupom → sessão.

create or replace function public.reservation_checkout_begin_checked(
  p_session_id uuid,
  p_full_name text,
  p_cpf text,
  p_phone text,
  p_email text,
  p_quantity integer,
  p_notes text,
  p_idempotency_key uuid,
  p_coupon_code text,
  p_expected_total_cents integer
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
  if wanted is null then
    raise exception using message = 'COUPON_NOT_FOUND', errcode = 'P0001';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('reservation-checkout:' || p_idempotency_key::text, 0));

  select * into target from public.reservations where idempotency_key = p_idempotency_key for update;
  if not found then
    -- Sem o valor que o cliente aceitou, nada é criado: o servidor mostra o total atual e pede confirmação.
    if p_expected_total_cents is null then
      raise exception using message = 'CHECKOUT_PRICE_CHANGED', errcode = 'P0001', detail = '{"cause":"EXPECTED_TOTAL_MISSING"}';
    end if;
    perform public.create_pre_reservation_with_coupon(p_session_id, p_full_name, p_cpf, p_phone, p_email, p_quantity, p_notes, p_idempotency_key, wanted);
    select * into target from public.reservations where idempotency_key = p_idempotency_key for update;
    -- O mesmo valor que vai para o link: o gravado agora, nesta transação.
    if target.total_cents is distinct from p_expected_total_cents then
      raise exception using message = 'CHECKOUT_PRICE_CHANGED', errcode = 'P0001', detail = '{"cause":"TOTAL_CHANGED"}';
    end if;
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
  summary := public.coupon_reservation_summary(target.id);
  if summary is not null then details := details || jsonb_build_object('coupon', summary); end if;

  -- Reserva existente com outro valor esperado: o gravado vale e não muda.
  if p_expected_total_cents is not null and target.total_cents is distinct from p_expected_total_cents then
    return jsonb_build_object(
      'state', 'PRICE_CHANGED',
      'quantity', target.quantity,
      'totalCents', target.total_cents,
      'coupon', summary,
      'minQuantity', (select c.min_quantity from public.coupon_redemptions cr join public.coupons c on c.id = cr.coupon_id where cr.reservation_id = target.id)
    );
  end if;

  if target.checkout_url is not null then
    if exists (
      select 1 from public.reservation_checkout_attempts a
      where a.reservation_id = target.id and a.status = 'COMPLETED' and a.total_cents <> target.total_cents
    ) then return jsonb_build_object('state', 'PAYMENT_CHECK'); end if;
    return details || jsonb_build_object('state', 'READY', 'checkoutUrl', target.checkout_url);
  end if;
  if target.expires_at <= now() + interval '30 seconds' then return jsonb_build_object('state', 'CLOSED'); end if;

  select * into running from public.reservation_checkout_attempts
  where reservation_id = target.id and status = 'STARTED' for update;
  if found then
    if running.lease_until > now() then return jsonb_build_object('state', 'IN_PROGRESS'); end if;
    update public.reservation_checkout_attempts
    set status = 'SUPERSEDED', finished_at = now() where id = running.id;
  end if;

  insert into public.reservation_checkout_attempts (reservation_id, total_cents, lease_until)
  values (target.id, target.total_cents, now() + interval '45 seconds') returning id into token;
  return details || jsonb_build_object('state', 'START', 'token', token);
end;
$$;

create or replace function public.begin_reservation_checkout_with_coupon_v2(
  p_session_id uuid,
  p_full_name text,
  p_cpf text,
  p_phone text,
  p_email text,
  p_quantity integer,
  p_notes text,
  p_idempotency_key uuid,
  p_coupon_code text,
  p_expected_total_cents integer
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  return public.reservation_checkout_begin_checked(
    p_session_id, p_full_name, p_cpf, p_phone, p_email, p_quantity, p_notes, p_idempotency_key, p_coupon_code, p_expected_total_cents
  );
end;
$$;

-- Assinatura de antes: só retoma o que já existe. Reserva nova com cupom só pela v2.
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
  if not exists (select 1 from public.reservations where idempotency_key = p_idempotency_key) then
    raise exception using message = 'COUPON_UNAVAILABLE', errcode = 'P0001';
  end if;
  return public.reservation_checkout_begin(p_session_id, p_full_name, p_cpf, p_phone, p_email, p_quantity, p_notes, p_idempotency_key, p_coupon_code);
end;
$$;

revoke all on function public.reservation_checkout_begin_checked(uuid, text, text, text, text, integer, text, uuid, text, integer) from public, anon, authenticated, service_role;
revoke all on function public.begin_reservation_checkout_with_coupon_v2(uuid, text, text, text, text, integer, text, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.begin_reservation_checkout_with_coupon_v2(uuid, text, text, text, text, integer, text, uuid, text, integer) to service_role;
-- `begin_reservation_checkout_with_coupon` mantém as permissões (create or replace não as altera).
-- Defesa em profundidade: a pré-reserva com cupom deixa de ser chamável direto pelo
-- servidor (nenhum código a chama; só as funções acima, como dono). Sem isso, uma
-- chamada direta criaria reserva com desconto sem conferir o valor visto.
revoke execute on function public.create_pre_reservation_with_coupon(uuid, text, text, text, text, integer, text, uuid, text) from service_role;
