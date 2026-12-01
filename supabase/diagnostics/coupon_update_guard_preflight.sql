-- CUPONS, EDIÇÃO SEM SOBRESCRITA — PREFLIGHT (SOMENTE LEITURA)
-- Rodar ANTES de `202612010001_coupon_update_guard.sql`. Guarde ASSINATURA_DAS_OUTRAS_FUNCOES:
-- o postcheck repete. COUPON_GUARD_PREFLIGHT_OK precisa dar OK.
with checks as (
  select 'FUNCAO_USADA' as check_name,
         coalesce((select md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) from pg_proc p
                   where p.oid = to_regprocedure('public.admin_update_coupon(uuid,uuid,text,integer,date,date,integer,text,uuid[],text)')), 'AUSENTE') as result,
         case when (select md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) from pg_proc p
                    where p.oid = to_regprocedure('public.admin_update_coupon(uuid,uuid,text,integer,date,date,integer,text,uuid[],text)')) = '4c41c392a742782ecdf25031f9be0619'
              then 'OK' else 'FALHOU' end as status
  union all
  select 'FUNCAO_NOVA_AINDA_AUSENTE',
         (select count(*)::text from pg_proc where pronamespace = 'public'::regnamespace and proname = 'admin_update_coupon_if_unchanged'),
         case when exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'admin_update_coupon_if_unchanged') then 'ATENCAO' else 'OK' end
  union all
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES',
         (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
          from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname <> 'admin_update_coupon_if_unchanged'),
         'OK'
)
select check_name, result, status from checks
union all
select 'COUPON_GUARD_PREFLIGHT_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks),
       case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
