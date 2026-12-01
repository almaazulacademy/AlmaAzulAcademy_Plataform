-- ROLLBACK de 202612010001_coupon_update_guard.sql: remove só a função nova.
-- Nenhum dado muda. Com o painel ligado, a edição de cupom passa a responder
-- "Aplique a migration de cupons" até a função voltar; o resto segue igual.
-- Rode ANTES do rollback da fase 2 (202611020001), se for desfazer as duas.
begin;
drop function if exists public.admin_update_coupon_if_unchanged(uuid, uuid, timestamptz, text, integer, date, date, integer, text, uuid[], text);
commit;
