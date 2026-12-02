-- LINK PROTEGIDO — CONFERÊNCIA COM A VARIÁVEL DESLIGADA (SOMENTE LEITURA).
-- Depois do merge do 4B-1 com INFINITEPAY_LINK_OPTIONS ausente: prova que os links
-- continuam saindo pelo fluxo da 4A, sem proteção, e que nenhuma falha nova apareceu.
-- Roda antes e depois da migration 202612040001 (colunas lidas por to_jsonb).
-- Ajustar `desde` para o horário do deploy de Production.
with params as (
  select timestamptz '2026-12-02 00:00:00-03' as desde
), recentes as (
  select r.* from public.reservations r, params where r.created_at >= params.desde
), tentativas as (
  select a.*, to_jsonb(a) ->> 'link_single_payment' as protegida
  from public.reservation_checkout_attempts a join recentes r on r.id = a.reservation_id
), checks as (
  select 'RESERVAS_DESDE' as check_name, count(*)::text || ' (' || count(*) filter (where checkout_url is not null)::text || ' com link)' as result, 'OK' as status from recentes
  union all
  select 'TENTATIVAS_POR_SITUACAO', coalesce(string_agg(status || ':' || n, ',' order by status), 'nenhuma'), 'OK'
  from (select status, count(*) n from tentativas group by status) x
  union all
  select 'LINKS_PROTEGIDOS', count(*)::text, case when count(*) = 0 then 'OK' else 'FALHOU' end from tentativas where protegida is not null
  union all
  select 'FALHAS_DA_PROTECAO', count(*)::text, case when count(*) = 0 then 'OK' else 'FALHOU' end
  from tentativas where error_code in ('MISSING_API_KEY', 'PROVIDER_AUTH_REJECTED', 'LINK_OPTIONS_REJECTED', 'LINK_PROTECTION_UNAVAILABLE', 'INVALID_LINK_OPTIONS', 'LINK_WINDOW_TOO_SHORT')
  union all
  -- Link gravado sem tentativa concluída = fluxo anterior à 4A (não deveria acontecer).
  select 'LINKS_SEM_TENTATIVA_CONCLUIDA', count(*)::text, case when count(*) = 0 then 'OK' else 'ATENCAO' end
  from recentes r where r.checkout_url is not null and not exists (select 1 from tentativas t where t.reservation_id = r.id and t.status = 'COMPLETED')
  union all
  select 'LINK_COM_VALOR_DIFERENTE', count(*)::text, case when count(*) = 0 then 'OK' else 'FALHOU' end
  from tentativas t join recentes r on r.id = t.reservation_id where t.status = 'COMPLETED' and t.total_cents <> r.total_cents
  union all
  select 'PRAZO_DIFERENTE_DE_2H', count(*)::text, case when count(*) = 0 then 'OK' else 'ATENCAO' end
  from recentes r where r.checkout_url is not null and r.payment_hold_until is null and r.status::text = 'PRE_RESERVED'
    and abs(extract(epoch from (r.expires_at - (r.created_at + interval '2 hours')))) > 1
  union all
  select 'CONCESSOES_PRESAS', count(*)::text, case when count(*) = 0 then 'OK' else 'ATENCAO' end
  from tentativas where status = 'STARTED' and lease_until < now()
)
select * from checks union all select 'LINK_PROTECTION_OFF_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks), case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
