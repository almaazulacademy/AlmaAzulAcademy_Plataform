-- ROLLBACK de `202612100001_coupon_attempt_throttle.sql`.
-- Remove as quatro funções e as duas tabelas do limite de tentativas de cupom.
-- Os contadores são descartáveis (janela de 15 min, sem dado pessoal); nenhuma
-- reserva, cupom, uso, pagamento ou função existente é tocada.
--
-- Com o código do PR do limite publicado, a prévia e o checkout NOVO com cupom
-- passam a responder "indisponível" (503, nada criado) — nunca sem a proteção.
-- Reservas sem cupom e retomadas de reservas existentes seguem normais. Para
-- voltar a aceitar cupom sem o limite, publicar também o código anterior.
-- Rodar inteiro; idempotente.
begin;
set local lock_timeout = '5s';

drop function if exists public.coupon_attempt_settle(text, timestamptz, boolean);
drop function if exists public.coupon_attempt_begin(text);
drop function if exists public.preview_coupon_limited(text, uuid, integer, text);
drop function if exists public.coupon_attempt_take(text, boolean);
drop table if exists public.coupon_attempt_throttle;
drop table if exists public.coupon_attempt_throttle_secret;

commit;
