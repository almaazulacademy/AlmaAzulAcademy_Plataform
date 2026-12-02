-- IDENTIFICADORES DE PAGAMENTO — POSTCHECK (SOMENTE LEITURA). Depois de 202612030001.
with expected(sig, norm, server) as (values
  ('public.payment_confirmed_by(uuid,text)','ebf6bfa71e95eca65c923ca204b0a6e5',false),
  ('public.record_payment_reference(uuid,text,text,text)','329eb002d45f70bc96f10b1fbb3e8c48',true),
  ('public.claim_payment_references(integer)','c01f3eb89bc05d7fc7cf00f38aae92cf',true),
  ('public.settle_payment_reference(uuid,text,integer)','929d8bbba76b15944d3dff1d4d801d97',true),
  ('public.latest_payment_reference(uuid)','3a29608843ab17c7ec32b8d65981471c',true),
  ('public.admin_list_payment_alerts(uuid)','c145f8135c7cd3be16831e25ad233b9a',true),
  ('public.admin_resolve_payment_alert(uuid,uuid,text)','74b780bad4b31474ecf3baf1ddee609c',true)
), checks as (
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES' as check_name, (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname not in ('payment_confirmed_by','record_payment_reference','claim_payment_references','settle_payment_reference','latest_payment_reference','admin_list_payment_alerts','admin_resolve_payment_alert')) as result, 'OK' as status
  union all
  select 'IMPRESSAO_RESERVAS_E_EVENTOS', (select md5(string_agg(id::text || status::text || total_cents, '|' order by id)) from public.reservations) || ' ' || (select count(*)::text from public.payment_events), 'OK'
  union all
  select 'FUNCAO ' || split_part(sig,'(',1), coalesce(md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')), 'AUSENTE'),
    case when md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) = norm and not has_function_privilege('anon', p.oid, 'execute')
      and not has_function_privilege('authenticated', p.oid, 'execute') and has_function_privilege('service_role', p.oid, 'execute') = server then 'OK' else 'FALHOU' end
  from expected left join pg_proc p on p.oid = to_regprocedure(sig)
  union all
  select 'TABELA_FECHADA', coalesce((select relrowsecurity::text from pg_class where oid = to_regclass('public.payment_references')), 'AUSENTE'),
    case when (select relrowsecurity from pg_class where oid = to_regclass('public.payment_references')) and not exists (select 1 from information_schema.role_table_grants where table_schema='public' and table_name='payment_references' and grantee in ('anon','authenticated','service_role','PUBLIC')) then 'OK' else 'FALHOU' end
)
select * from checks union all select 'PAYMENT_REFERENCES_POSTCHECK_OK', (select count(*) filter (where status='FALHOU')::text || ' falha(s)' from checks), case when exists (select 1 from checks where status='FALHOU') then 'FALHOU' else 'OK' end;
