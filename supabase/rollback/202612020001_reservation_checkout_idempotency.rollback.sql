-- ROLLBACK de 202612020001: remove as funções. Sem elas, o código volta sozinho ao
-- fluxo anterior. A tabela FICA, como auditoria. Nenhuma reserva muda.
-- Rodar fora de horário de venda: um envio em andamento pode não gravar o link.
begin;
drop function if exists public.begin_reservation_checkout(uuid, text, text, text, text, integer, text, uuid);
drop function if exists public.complete_reservation_checkout(uuid, uuid, text, text, text);
drop function if exists public.fail_reservation_checkout(uuid, uuid, boolean, text);
drop function if exists public.reservation_checkout_state(public.reservations);
commit;
