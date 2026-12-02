-- =============================================================================
-- RESERVAS — LINK PROTEGIDO (PAGAMENTO ÚNICO E VALIDADE)
-- =============================================================================
-- Com `INFINITEPAY_LINK_OPTIONS=true`, o link de pagamento é pedido com
-- `single_payment` e `valid_until`. O horário de validade é calculado aqui, a
-- partir da criação da reserva, e gravado na tentativa ANTES da chamada à
-- InfinitePay: a mesma reserva sempre recebe o mesmo horário, e um reenvio da
-- mesma chave manda exatamente o mesmo pedido.
--
-- A tentativa concluída com as duas colunas preenchidas é o registro auditável
-- de um link protegido; nulas = link sem proteção (todos os anteriores, e todos
-- os criados com a variável desligada).
--
-- Só acrescenta: duas colunas que nascem nulas, uma restrição que as linhas
-- existentes já cumprem e uma função nova. Nenhuma função, reserva, tentativa,
-- evento ou pagamento existente muda. Sem a variável, nada chama a função.

alter table public.reservation_checkout_attempts
  add column if not exists link_single_payment boolean,
  add column if not exists link_valid_until timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.reservation_checkout_attempts'::regclass
      and conname = 'reservation_checkout_attempts_link_protection'
  ) then
    alter table public.reservation_checkout_attempts
      add constraint reservation_checkout_attempts_link_protection check (
        (link_single_payment is null and link_valid_until is null)
        or (link_single_payment is true and link_valid_until is not null)
      );
  end if;
end;
$$;

-- 'OK': a tentativa foi marcada como protegida; `validUntil` vai no pedido.
-- 'WINDOW_TOO_SHORT': faltam 10 minutos ou menos; não se pede link.
-- 'IN_PROGRESS': a concessão não é mais deste envio.
-- Outros estados ('PAID', 'PAYMENT_CHECK', 'CLOSED', 'READY'): a reserva mudou
-- desde o início; a tentativa é descartada e nada é pedido.
create or replace function public.protect_reservation_checkout(p_reservation_id uuid, p_token uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  target public.reservations%rowtype;
  mine public.reservation_checkout_attempts%rowtype;
  state text;
  valid_until timestamptz;
  local_time timestamp;
  offset_minutes integer;
begin
  select * into target from public.reservations where id = p_reservation_id for update;
  if not found then return jsonb_build_object('state', 'CLOSED'); end if;
  select * into mine from public.reservation_checkout_attempts
  where id = p_token and reservation_id = target.id for update;
  if not found or mine.status <> 'STARTED' or mine.lease_until <= now() then
    return jsonb_build_object('state', 'IN_PROGRESS');
  end if;

  state := public.reservation_checkout_state(target);
  if state is not null or mine.total_cents <> target.total_cents then
    update public.reservation_checkout_attempts set status = 'DISCARDED', finished_at = now() where id = mine.id;
    return jsonb_build_object('state', coalesce(state, 'IN_PROGRESS'));
  end if;

  -- Horário absoluto, em segundos inteiros: o texto enviado é sempre o mesmo.
  valid_until := date_trunc('second', target.created_at + interval '120 minutes');
  if valid_until <= now() + interval '10 minutes' then
    return jsonb_build_object('state', 'WINDOW_TOO_SHORT');
  end if;

  update public.reservation_checkout_attempts
  set link_single_payment = true, link_valid_until = valid_until
  where id = mine.id;

  local_time := valid_until at time zone 'America/Sao_Paulo';
  offset_minutes := round(extract(epoch from (local_time - (valid_until at time zone 'UTC'))) / 60)::integer;
  return jsonb_build_object(
    'state', 'OK',
    'singlePayment', true,
    'validUntil', to_char(local_time, 'YYYY-MM-DD"T"HH24:MI:SS')
      || case when offset_minutes < 0 then '-' else '+' end
      || lpad((abs(offset_minutes) / 60)::text, 2, '0') || ':' || lpad((abs(offset_minutes) % 60)::text, 2, '0')
  );
end;
$$;

revoke all on function public.protect_reservation_checkout(uuid, uuid) from public, anon, authenticated;
grant execute on function public.protect_reservation_checkout(uuid, uuid) to service_role;
