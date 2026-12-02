-- IDENTIFICADORES DE PAGAMENTO — PREFLIGHT (SOMENTE LEITURA). Antes de 202612030001.
with checks as (
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES' as check_name, (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname not in ('payment_confirmed_by','record_payment_reference','claim_payment_references','settle_payment_reference','latest_payment_reference','admin_list_payment_alerts','admin_resolve_payment_alert')) as result, 'OK' as status
  union all
  select 'IMPRESSAO_RESERVAS_E_EVENTOS', (select md5(string_agg(id::text || status::text || total_cents, '|' order by id)) from public.reservations) || ' ' || (select count(*)::text from public.payment_events), 'OK'
  union all
  select 'OBJETOS_NOVOS_AUSENTES', (select count(*)::text from pg_proc where pronamespace = 'public'::regnamespace and proname in ('payment_confirmed_by','record_payment_reference','claim_payment_references','settle_payment_reference','latest_payment_reference','admin_list_payment_alerts','admin_resolve_payment_alert')) || '/' || coalesce(to_regclass('public.payment_references')::text, 'sem tabela'),
    case when to_regclass('public.payment_references') is null then 'OK' else 'ATENCAO' end
  union all
  select 'DEPENDENCIAS', (to_regprocedure('public.is_active_admin(uuid)') is not null)::text || '/' || (to_regprocedure('public.is_active_owner_admin(uuid)') is not null)::text || '/' || (to_regclass('public.payment_events') is not null)::text,
    case when to_regprocedure('public.is_active_admin(uuid)') is not null and to_regprocedure('public.is_active_owner_admin(uuid)') is not null and to_regclass('public.payment_events') is not null then 'OK' else 'FALHOU' end
)
select * from checks union all select 'PAYMENT_REFERENCES_PREFLIGHT_OK', (select count(*) filter (where status='FALHOU')::text || ' falha(s)' from checks), case when exists (select 1 from checks where status='FALHOU') then 'FALHOU' else 'OK' end;
