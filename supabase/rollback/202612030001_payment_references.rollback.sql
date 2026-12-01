-- ROLLBACK de 202612030001: remove as funções e mantém a tabela (evidência de pagamento).
-- Sem as funções, webhook e retorno confirmam como hoje e a fila fica desligada.
begin;
drop function if exists public.admin_resolve_payment_alert(uuid, uuid, text);
drop function if exists public.admin_list_payment_alerts(uuid);
drop function if exists public.latest_payment_reference(uuid);
drop function if exists public.settle_payment_reference(uuid, text, integer);
drop function if exists public.claim_payment_references(integer);
drop function if exists public.record_payment_reference(uuid, text, text, text);
drop function if exists public.payment_confirmed_by(uuid, text);
commit;
