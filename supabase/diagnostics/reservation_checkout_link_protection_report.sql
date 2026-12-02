-- LINK PROTEGIDO — RELATÓRIO (SOMENTE LEITURA). Links protegidos e falhas da proteção.
-- Sem dado pessoal nem link: só códigos, contagens e horários.
select 'TENTATIVAS_24H_' || status || '_' || case when link_single_payment then 'PROTEGIDA' else 'SEM_PROTECAO' end as item,
  count(*)::text as valor
from public.reservation_checkout_attempts
where created_at > now() - interval '24 hours'
group by status, link_single_payment
union all
select 'FALHA_DA_PROTECAO_24H_' || error_code, count(*)::text || ' (última ' || to_char(max(created_at) at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI') || ')'
from public.reservation_checkout_attempts
where created_at > now() - interval '24 hours'
  and error_code in ('PROVIDER_AUTH_REJECTED', 'LINK_OPTIONS_REJECTED', 'LINK_PROTECTION_UNAVAILABLE', 'INVALID_LINK_OPTIONS', 'LINK_WINDOW_TOO_SHORT', 'MISSING_API_KEY')
group by error_code
union all
-- Link protegido cuja reserva vence em horário diferente da validade do link.
select 'PROTEGIDAS_COM_PRAZO_DIFERENTE_DO_LINK', count(*)::text
from public.reservation_checkout_attempts a
join public.reservations r on r.id = a.reservation_id
where a.status = 'COMPLETED' and a.link_single_payment and r.payment_hold_until is null
  and abs(extract(epoch from (r.expires_at - a.link_valid_until))) > 1
union all
-- Reserva com mais de um link protegido concluído (não deveria acontecer).
select 'RESERVAS_COM_MAIS_DE_UM_LINK_PROTEGIDO', count(*)::text
from (select reservation_id from public.reservation_checkout_attempts where status = 'COMPLETED' and link_single_payment group by reservation_id having count(*) > 1) x;
