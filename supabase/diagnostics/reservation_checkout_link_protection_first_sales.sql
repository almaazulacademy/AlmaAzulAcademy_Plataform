-- LINK PROTEGIDO — PRIMEIRAS VENDAS COM A PROTEÇÃO LIGADA (SOMENTE LEITURA).
-- Rodar depois de cada uma das 3–5 primeiras reservas reais após a ativação.
-- Sem dado pessoal nem link: só código público, situação, valores e horários.
-- `desde` = horário em que o deployment com INFINITEPAY_LINK_OPTIONS=true ficou Ready
-- (04/12/2026 10:22:45 BRT, deployment 3frsaokwy).
-- Separa "link criado" (tentativa COMPLETED) de "pagamento confirmado" (evento de pagamento).
with params as (
  select timestamptz '2026-12-04 10:22:45-03' as desde
), recentes as (
  select r.* from public.reservations r, params where r.created_at >= params.desde
), tentativas as (
  select a.* from public.reservation_checkout_attempts a join recentes r on r.id = a.reservation_id
), por_reserva as (
  select r.public_code,
    r.status::text as situacao,
    to_char(r.created_at at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI') as criada,
    r.quantity, r.unit_price_cents, r.total_cents,
    (select count(*) from tentativas t where t.reservation_id = r.id and t.status = 'COMPLETED') as links,
    (select count(*) from tentativas t where t.reservation_id = r.id and t.status = 'COMPLETED' and t.link_single_payment) as links_protegidos,
    (select string_agg(distinct t.error_code, ',') from tentativas t where t.reservation_id = r.id and t.error_code is not null) as falhas,
    (select max(abs(extract(epoch from (t.link_valid_until - (r.created_at + interval '120 minutes')))))
       from tentativas t where t.reservation_id = r.id and t.status = 'COMPLETED') as validade_dif_s,
    (select bool_and(t.total_cents = r.total_cents) from tentativas t where t.reservation_id = r.id and t.status = 'COMPLETED') as valor_igual,
    (select count(*) from public.payment_events e where e.reservation_id = r.id
       and e.event_type in ('PAYMENT_CONFIRMED', 'PAYMENT_CONFIRMED_RECONCILED')) as confirmacoes,
    (select count(*) from public.payment_events e join public.sessions s on s.id = r.session_id
       where e.reservation_id = r.id and e.event_type in ('PAYMENT_CONFIRMED', 'PAYMENT_CONFIRMED_RECONCILED')
         and e.processed_at >= s.starts_at) as confirmadas_apos_inicio,
    (select count(*) from public.payment_references p where p.reservation_id = r.id) as referencias,
    (select string_agg(p.alert, ',') from public.payment_references p where p.reservation_id = r.id and p.alert is not null and p.resolved_at is null) as alertas
  from recentes r
), checks as (
  select 'RESERVAS_DESDE_A_ATIVACAO' as check_name,
    count(*)::text || ' (com link: ' || count(*) filter (where links > 0) || ', pagas: ' || count(*) filter (where confirmacoes > 0) || ')' as result,
    'OK' as status
  from por_reserva
  union all
  select 'LINK_SEM_PROTECAO', count(*)::text, case when count(*) = 0 then 'OK' else 'FALHOU' end
  from por_reserva where links > links_protegidos
  union all
  select 'MAIS_DE_UM_LINK_POR_RESERVA', count(*)::text, case when count(*) = 0 then 'OK' else 'ATENCAO' end
  from por_reserva where links > 1
  union all
  select 'VALIDADE_DIFERENTE_DE_120_MIN', count(*)::text, case when count(*) = 0 then 'OK' else 'FALHOU' end
  -- O link vence em created_at + 120 min truncado ao segundo: a diferença correta fica em [0, 1).
  from por_reserva where validade_dif_s >= 1
  union all
  select 'VALOR_DO_LINK_DIFERENTE_DO_BANCO', count(*)::text, case when count(*) = 0 then 'OK' else 'FALHOU' end
  from por_reserva where valor_igual is false or (links > 0 and quantity * unit_price_cents <> total_cents)
  union all
  select 'FALHAS_DA_PROTECAO', coalesce(string_agg(public_code || ':' || falhas, ' '), '0'),
    case when count(*) = 0 then 'OK' else 'ATENCAO' end
  from por_reserva where falhas ~ '(MISSING_API_KEY|PROVIDER_AUTH_REJECTED|LINK_OPTIONS_REJECTED|LINK_PROTECTION_UNAVAILABLE|INVALID_LINK_OPTIONS)'
  union all
  select 'CONFIRMACAO_DUPLICADA', count(*)::text, case when count(*) = 0 then 'OK' else 'FALHOU' end
  from por_reserva where confirmacoes > 1
  union all
  select 'CONFIRMADA_APOS_INICIO', count(*)::text, case when count(*) = 0 then 'OK' else 'FALHOU' end
  from por_reserva where confirmadas_apos_inicio > 0
  union all
  select 'CONFIRMADA_SEM_REFERENCIA', count(*)::text, case when count(*) = 0 then 'OK' else 'ATENCAO' end
  from por_reserva where confirmacoes > 0 and referencias = 0
  union all
  select 'ALERTAS_ABERTOS', coalesce(string_agg(public_code || ':' || alertas, ' '), '0'),
    case when count(*) = 0 then 'OK' else 'ATENCAO' end
  from por_reserva where alertas is not null
  union all
  select 'CONCESSOES_PRESAS', count(*)::text, case when count(*) = 0 then 'OK' else 'ATENCAO' end
  from tentativas where status = 'STARTED' and lease_until < now()
)
select check_name, result, status from checks
union all
select 'DETALHE ' || public_code,
  situacao || ' criada=' || criada || ' total=' || total_cents || ' (' || quantity || 'x' || unit_price_cents || ')'
    || ' links=' || links || ' protegidos=' || links_protegidos
    || ' validade_dif_s=' || coalesce(trunc(validade_dif_s::numeric, 1)::text, '-')
    || ' confirmacoes=' || confirmacoes || ' refs=' || referencias
    || coalesce(' falhas=' || falhas, '') || coalesce(' alertas=' || alertas, ''),
  'INFO'
from por_reserva
union all
select 'LINK_PROTECTION_FIRST_SALES_OK',
  (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks),
  case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
