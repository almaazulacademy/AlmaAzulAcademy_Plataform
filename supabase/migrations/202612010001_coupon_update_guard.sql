-- =============================================================================
-- CUPONS DE DESCONTO — EDIÇÃO SEM SOBRESCRITA
-- =============================================================================
-- `admin_update_coupon` não recebe a versão que o formulário abriu: o servidor
-- confere antes de chamar, mas entre a conferência e a gravação outra pessoa
-- pode salvar, e a última gravação apagava a primeira sem aviso (por exemplo,
-- um limite recém-colocado voltava a "ilimitado").
--
-- Esta função trava o cupom, compara `updated_at` com a versão aberta e só então
-- chama `admin_update_coupon`, na mesma transação e com a linha travada. As
-- regras continuam todas lá; aqui só entra a versão.
--
-- Só cria uma função: nenhuma tabela, linha ou função existente muda.

create or replace function public.admin_update_coupon_if_unchanged(
  p_actor_id uuid,
  p_coupon_id uuid,
  p_expected_updated_at timestamptz,
  p_code text,
  p_percent_off integer,
  p_valid_from date,
  p_valid_until date,
  p_max_uses integer,
  p_scope text,
  p_experience_ids uuid[],
  p_description text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  current_updated_at timestamptz;
begin
  if not public.is_active_owner_admin(p_actor_id) then
    raise exception 'COUPON_ADMIN_FORBIDDEN' using errcode = '42501';
  end if;
  select updated_at into current_updated_at from public.coupons where id = p_coupon_id for update;
  if not found then raise exception 'COUPON_NOT_FOUND' using errcode = 'P0002'; end if;
  if p_expected_updated_at is null or current_updated_at <> p_expected_updated_at then
    -- Nunca 40001: o PostgREST repete sozinho as falhas de serialização.
    raise exception 'COUPON_STALE' using errcode = 'P0001';
  end if;
  return public.admin_update_coupon(
    p_actor_id, p_coupon_id, p_code, p_percent_off, p_valid_from, p_valid_until,
    p_max_uses, p_scope, p_experience_ids, p_description
  );
end;
$$;

revoke all on function public.admin_update_coupon_if_unchanged(uuid, uuid, timestamptz, text, integer, date, date, integer, text, uuid[], text) from public, anon, authenticated;
grant execute on function public.admin_update_coupon_if_unchanged(uuid, uuid, timestamptz, text, integer, date, date, integer, text, uuid[], text) to service_role;
