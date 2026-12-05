-- =============================================================================
-- CUPONS — LIMITE DE TENTATIVAS (rate limiting da prévia e do checkout com cupom)
-- =============================================================================
-- Protege a prévia pública (`POST /api/coupons/preview`) e o checkout com cupom
-- (`POST /api/reservations` com código) contra enumeração de códigos e excesso
-- de requisições. Reserva sem cupom não passa por aqui.
--
-- Um balde por origem (IP confiável gravado pela Vercel, IPv6 agrupado em /64),
-- guardado como HMAC-SHA256 com um segredo que só existe nesta tabela: nenhum IP
-- bruto é gravado. O mesmo balde vale para as duas rotas — alternar entre elas
-- não zera nada. Janela fixa de 15 minutos, dois contadores:
--
--   * requests   — toda prévia e todo checkout novo com cupom. Mais de 60 → 429.
--   * rejections — códigos recusados (inexistente, inativo, vencido, ainda não
--                  válido, esgotado, não elegível). 10 → 429. Cupom válido,
--                  mínimo de participantes, mínimo de cobrança, turma fechada e
--                  falha do sistema não contam.
--
-- Atomicidade:
--   * prévia (`preview_coupon_limited`): conta, confere e registra a recusa na
--     mesma transação, com a linha do balde travada. Pedidos da mesma origem
--     esperam um pelo outro; nenhum passa do limite por ter começado antes.
--   * checkout: o resultado só sai depois do link (chamada externa), então
--     nenhuma trava é mantida. `coupon_attempt_begin` conta e já reserva uma
--     recusa ("presumida"); `coupon_attempt_settle` devolve a reserva quando o
--     código não foi recusado. Pedidos simultâneos nunca somam mais de 10.
--
-- Sem trava global: cada origem tem a própria linha; sem endereço confiável a
-- função recusa (o servidor responde "indisponível", nunca um balde comum).
-- Faxina: até 50 baldes com janela de mais de 24 horas por chamada, pulando os
-- que outra transação estiver usando (`skip locked`).
--
-- Só tabelas e funções novas. Nada existente muda: nem `preview_coupon`, nem o
-- checkout, nem permissões de outras funções.

create table if not exists public.coupon_attempt_throttle_secret (
  singleton boolean primary key default true check (singleton),
  secret bytea not null,
  created_at timestamptz not null default now()
);

insert into public.coupon_attempt_throttle_secret (singleton, secret)
select true, extensions.gen_random_bytes(32)
where not exists (select 1 from public.coupon_attempt_throttle_secret);

create table if not exists public.coupon_attempt_throttle (
  bucket text primary key,
  window_started_at timestamptz not null default now(),
  requests integer not null default 0,
  rejections integer not null default 0,
  constraint coupon_attempt_throttle_bucket_format check (bucket ~ '^client:[0-9a-f]{64}$'),
  constraint coupon_attempt_throttle_counts check (requests >= 0 and rejections >= 0)
);

create index if not exists coupon_attempt_throttle_window_idx on public.coupon_attempt_throttle (window_started_at);

alter table public.coupon_attempt_throttle_secret enable row level security;
alter table public.coupon_attempt_throttle enable row level security;
revoke all on table public.coupon_attempt_throttle_secret from public, anon, authenticated, service_role;
revoke all on table public.coupon_attempt_throttle from public, anon, authenticated, service_role;

-- Interna. Conta o pedido no balde da origem e decide. `p_hold`: reserva uma
-- recusa presumida (checkout), devolvida por `coupon_attempt_settle`.
create or replace function public.coupon_attempt_take(p_client text, p_hold boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  key bytea;
  client_value text := lower(btrim(coalesce(p_client, '')));
  bucket_name text;
  counted public.coupon_attempt_throttle%rowtype;
  retry_after integer;
  verdict jsonb;
begin
  select s.secret into key from public.coupon_attempt_throttle_secret s where s.singleton;
  if key is null then
    raise exception 'COUPON_THROTTLE_NOT_CONFIGURED' using errcode = '55000';
  end if;
  if client_value = '' or length(client_value) > 128 then
    raise exception 'COUPON_THROTTLE_NO_CLIENT' using errcode = '22023';
  end if;

  bucket_name := 'client:' || encode(hmac(convert_to('coupon-client:' || client_value, 'UTF8'), key, 'sha256'), 'hex');
  insert into public.coupon_attempt_throttle as t (bucket, window_started_at, requests, rejections)
  values (bucket_name, now(), 1, 0)
  on conflict (bucket) do update
  set requests = case when t.window_started_at <= now() - interval '15 minutes' then 1 else least(t.requests + 1, 1000000) end,
      rejections = case when t.window_started_at <= now() - interval '15 minutes' then 0 else t.rejections end,
      window_started_at = case when t.window_started_at <= now() - interval '15 minutes' then now() else t.window_started_at end
  returning * into counted;

  retry_after := greatest(1, ceil(extract(epoch from (counted.window_started_at + interval '15 minutes' - now())))::integer);
  if counted.requests > 60 then
    verdict := jsonb_build_object('allowed', false, 'limit', 'REQUESTS', 'retryAfterSeconds', retry_after);
  elsif counted.rejections >= 10 then
    verdict := jsonb_build_object('allowed', false, 'limit', 'REJECTIONS', 'retryAfterSeconds', retry_after);
  else
    if p_hold then
      update public.coupon_attempt_throttle set rejections = rejections + 1 where bucket = bucket_name;
    end if;
    verdict := jsonb_build_object('allowed', true, 'bucket', bucket_name, 'windowStartedAt', counted.window_started_at);
  end if;

  -- Faxina: poucos baldes velhos por chamada, sem esperar por nenhum.
  delete from public.coupon_attempt_throttle d
  where d.bucket in (
    select o.bucket from public.coupon_attempt_throttle o
    where o.window_started_at < now() - interval '24 hours'
    order by o.window_started_at
    limit 50
    for update skip locked
  );

  return verdict;
end;
$$;

-- Prévia com limite: conta, confere e registra a recusa na mesma transação.
create or replace function public.preview_coupon_limited(p_client text, p_session_id uuid, p_quantity integer, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  gate jsonb := public.coupon_attempt_take(p_client, false);
  result jsonb;
begin
  if not (gate ->> 'allowed')::boolean then
    return jsonb_build_object('ok', false, 'reason', 'RATE_LIMITED', 'limit', gate ->> 'limit', 'retryAfterSeconds', (gate ->> 'retryAfterSeconds')::integer);
  end if;
  result := public.preview_coupon(p_session_id, p_quantity, p_code);
  if result ->> 'reason' in ('COUPON_NOT_FOUND', 'COUPON_INACTIVE', 'COUPON_EXPIRED', 'COUPON_NOT_STARTED', 'COUPON_EXHAUSTED', 'COUPON_NOT_ELIGIBLE') then
    update public.coupon_attempt_throttle set rejections = rejections + 1 where bucket = gate ->> 'bucket';
  end if;
  return result;
end;
$$;

-- Checkout novo com cupom: conta e reserva uma recusa presumida.
create or replace function public.coupon_attempt_begin(p_client text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  return public.coupon_attempt_take(p_client, true);
end;
$$;

-- Fim do checkout: código não recusado devolve a recusa presumida (só na mesma janela).
create or replace function public.coupon_attempt_settle(p_bucket text, p_window_started_at timestamptz, p_rejected boolean)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if p_bucket is null or p_bucket !~ '^client:[0-9a-f]{64}$' or p_window_started_at is null or p_rejected is null then
    raise exception 'COUPON_THROTTLE_INVALID_TICKET' using errcode = '22023';
  end if;
  if p_rejected then return true; end if;
  update public.coupon_attempt_throttle
  set rejections = greatest(rejections - 1, 0)
  where bucket = p_bucket and window_started_at = p_window_started_at;
  return found;
end;
$$;

revoke all on function public.coupon_attempt_take(text, boolean) from public, anon, authenticated, service_role;
revoke all on function public.preview_coupon_limited(text, uuid, integer, text) from public, anon, authenticated;
revoke all on function public.coupon_attempt_begin(text) from public, anon, authenticated;
revoke all on function public.coupon_attempt_settle(text, timestamptz, boolean) from public, anon, authenticated;
grant execute on function public.preview_coupon_limited(text, uuid, integer, text) to service_role;
grant execute on function public.coupon_attempt_begin(text) to service_role;
grant execute on function public.coupon_attempt_settle(text, timestamptz, boolean) to service_role;
