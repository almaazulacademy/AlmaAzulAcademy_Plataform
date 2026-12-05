-- LIMITE DE TENTATIVAS DE CUPOM — POSTCHECK (SOMENTE LEITURA)
-- Rodar DEPOIS de `202612100001_coupon_attempt_throttle.sql`. ASSINATURA_DAS_OUTRAS_FUNCOES
-- precisa ser igual à do preflight. Não mostra o segredo, só que ele existe.
-- COUPON_ATTEMPT_THROTTLE_POSTCHECK_OK precisa dar OK.
with expected(sig, hash, server) as (
  values
    ('public.coupon_attempt_take(text,boolean)', 'dbf354d5a444d6fa8d7f3d3779b54cd3', false),
    ('public.preview_coupon_limited(text,uuid,integer,text)', 'fbc370c71e371d4402f0addda3a85bc4', true),
    ('public.coupon_attempt_begin(text)', '4540fc8ddc20c7af8609ce142eeca46d', true),
    ('public.coupon_attempt_settle(text,timestamp with time zone,boolean)', '89f74e439aa9126e40a176872ae32823', true),
    ('public.preview_coupon(uuid,integer,text)', '49cd3d45198aa57946fefb4278a1c9de', true)
), current_state as (
  select e.sig, e.hash, e.server, p.oid,
         md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) as found,
         p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=public%') as secure
  from expected e left join pg_proc p on p.oid = to_regprocedure(e.sig)
), checks as (
  select 'FUNCOES_COM_A_DEFINICAO_DO_REPOSITORIO' as check_name,
         (select count(*) filter (where found = hash and secure)::text || ' de 5'
                 || coalesce(' | diferentes: ' || string_agg(regexp_replace(sig, '^public\.|\(.*$', '', 'g') || '=' || coalesce(found, 'AUSENTE'), ', ') filter (where found is distinct from hash or not secure), '')
          from current_state) as result,
         case when (select bool_and(found = hash and secure) from current_state) then 'OK' else 'FALHOU' end as status
  union all
  select 'PERMISSOES_DAS_FUNCOES',
         (select count(*) filter (where not has_function_privilege('anon', oid, 'execute') and not has_function_privilege('authenticated', oid, 'execute')
                                    and has_function_privilege('service_role', oid, 'execute') = server)::text || ' de 5 corretas' from current_state where oid is not null),
         case when (select count(*) filter (where not has_function_privilege('anon', oid, 'execute') and not has_function_privilege('authenticated', oid, 'execute')
                                    and has_function_privilege('service_role', oid, 'execute') = server) from current_state where oid is not null) = 5 then 'OK' else 'FALHOU' end
  union all
  select 'TABELAS_FECHADAS',
         (select string_agg(c.relname || ' rls=' || c.relrowsecurity, ', ' order by c.relname) from pg_class c
          where c.relnamespace = 'public'::regnamespace and c.relname in ('coupon_attempt_throttle', 'coupon_attempt_throttle_secret')),
         case when (select count(*) from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname in ('coupon_attempt_throttle', 'coupon_attempt_throttle_secret') and c.relrowsecurity) = 2
               and not exists (
                 select 1 from pg_class c cross join (values ('anon'), ('authenticated'), ('service_role')) r(role)
                 where c.relnamespace = 'public'::regnamespace and c.relname in ('coupon_attempt_throttle', 'coupon_attempt_throttle_secret')
                   and (has_table_privilege(r.role, c.oid, 'select') or has_table_privilege(r.role, c.oid, 'insert') or has_table_privilege(r.role, c.oid, 'update') or has_table_privilege(r.role, c.oid, 'delete'))
               ) then 'OK' else 'FALHOU' end
  union all
  select 'SEGREDO_PRESENTE',
         (select count(*)::text || ' linha(s), ' || coalesce(max(octet_length(secret))::text, '0') || ' bytes' from public.coupon_attempt_throttle_secret),
         case when (select count(*) = 1 and min(octet_length(secret)) = 32 from public.coupon_attempt_throttle_secret) then 'OK' else 'FALHOU' end
  union all
  select 'BALDES_SO_HMAC',
         (select count(*)::text || ' balde(s)' from public.coupon_attempt_throttle),
         case when not exists (select 1 from public.coupon_attempt_throttle where bucket !~ '^client:[0-9a-f]{64}$') then 'OK' else 'FALHOU' end
  union all
  select 'UMA_ASSINATURA_POR_NOME',
         (select count(*)::text from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('coupon_attempt_take', 'preview_coupon_limited', 'coupon_attempt_begin', 'coupon_attempt_settle')),
         case when (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('coupon_attempt_take', 'preview_coupon_limited', 'coupon_attempt_begin', 'coupon_attempt_settle')) = 4 then 'OK' else 'FALHOU' end
  union all
  select 'CUPONS_E_USOS',
         (select count(*)::text from public.coupons) || ' cupons, ' || (select count(*) from public.coupon_redemptions) || ' usos',
         'OK'
  union all
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES',
         (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
          from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname not in ('coupon_attempt_take', 'preview_coupon_limited', 'coupon_attempt_begin', 'coupon_attempt_settle')),
         'OK'
)
select check_name, result, status from checks
union all
select 'COUPON_ATTEMPT_THROTTLE_POSTCHECK_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks),
       case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
