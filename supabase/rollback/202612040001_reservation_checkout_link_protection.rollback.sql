-- ROLLBACK de 202612040001: remove só a função. Antes, desligar INFINITEPAY_LINK_OPTIONS
-- em Production e fazer redeploy: com a variável ligada e sem a função, nenhum link
-- é criado (falha certa LINK_PROTECTION_UNAVAILABLE), nunca um link sem proteção.
-- As colunas e a restrição FICAM, como auditoria de quais links foram protegidos.
-- Nenhuma reserva, tentativa, evento ou pagamento muda.
begin;
set local lock_timeout = '5s';
drop function if exists public.protect_reservation_checkout(uuid, uuid);
commit;
