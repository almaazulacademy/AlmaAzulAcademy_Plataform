-- CUPONS, EDIÇÃO SEM SOBRESCRITA — POSTCHECK (SOMENTE LEITURA)
-- Rodar DEPOIS de `202612010001_coupon_update_guard.sql`. ASSINATURA_DAS_OUTRAS_FUNCOES
-- precisa ser igual à do preflight. COUPON_GUARD_POSTCHECK_OK precisa dar OK.
with target as (
  select p.oid, p.prosrc, p.prosecdef, p.proconfig
  from pg_proc p where p.oid = to_regprocedure('public.admin_update_coupon_if_unchanged(uuid,uuid,timestamptz,text,integer,date,date,integer,text,uuid[],text)')
),
checks as (
  select 'DEFINICAO_DO_REPOSITORIO' as check_name,
         coalesce((select md5(regexp_replace(btrim(prosrc, E' \t\r\n'), '\s+', ' ', 'g')) from target), 'AUSENTE') as result,
         case when (select md5(regexp_replace(btrim(prosrc, E' \t\r\n'), '\s+', ' ', 'g')) from target) = 'a5f6d6f0d96a8edab8d0b7be8daf49d1'
               and (select prosecdef and proconfig @> array['search_path=public'] from target) then 'OK' else 'FALHOU' end as status
  union all
  select 'SO_A_SERVICE_ROLE_EXECUTA',
         coalesce((select string_agg(r || '=' || has_function_privilege(r, t.oid, 'execute')::text, ', ' order by r)
                   from target t, unnest(array['anon', 'authenticated', 'service_role']) r), 'AUSENTE'),
         case when (select not has_function_privilege('anon', oid, 'execute') and not has_function_privilege('authenticated', oid, 'execute')
                           and has_function_privilege('service_role', oid, 'execute') from target) then 'OK' else 'FALHOU' end
  union all
  select 'SEM_SOBRECARGA',
         (select count(*)::text from pg_proc where pronamespace = 'public'::regnamespace and proname = 'admin_update_coupon_if_unchanged'),
         case when (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'admin_update_coupon_if_unchanged') = 1 then 'OK' else 'FALHOU' end
  union all
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES',
         (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
          from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname <> 'admin_update_coupon_if_unchanged'),
         'OK'
)
select check_name, result, status from checks
union all
select 'COUPON_GUARD_POSTCHECK_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks),
       case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
