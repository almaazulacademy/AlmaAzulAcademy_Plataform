-- ROLLBACK de `202612090001_reservation_checkout_expected_total.sql`.
-- Devolve `begin_reservation_checkout_with_coupon` exatamente à versão da Etapa 2
-- (202612080001) e remove `begin_reservation_checkout_with_coupon_v2` e
-- `reservation_checkout_begin_checked`, e devolve a service_role o `execute` de
-- `create_pre_reservation_with_coupon`. As funções sem cupom não foram tocadas pela
-- migration e não são tocadas aqui. Não muda reservas, usos, tentativas nem links:
-- reservas criadas com o valor conferido continuam valendo pelo valor gravado.
--
-- Depois dele, o código do PR #90 (que chama a v2) recusa checkout com cupom
-- (`COUPON_CHECKOUT_UNAVAILABLE`, nada criado) e nunca cobra o preço cheio. Para
-- voltar a vender com cupom sem a conferência, publicar também o código anterior.
-- Rodar inteiro; idempotente.
begin;
set local lock_timeout = '5s';

drop function if exists public.begin_reservation_checkout_with_coupon_v2(uuid, text, text, text, text, integer, text, uuid, text, integer);
drop function if exists public.reservation_checkout_begin_checked(uuid, text, text, text, text, integer, text, uuid, text, integer);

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

grant execute on function public.create_pre_reservation_with_coupon(uuid, text, text, text, text, integer, text, uuid, text) to service_role;

commit;
