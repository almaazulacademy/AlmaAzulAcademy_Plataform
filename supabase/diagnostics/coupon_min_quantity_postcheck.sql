-- CUPONS, MÍNIMO DE PARTICIPANTES — POSTCHECK (SOMENTE LEITURA)
-- Rodar DEPOIS de `202612070001_coupon_min_quantity.sql`. ASSINATURA_DAS_OUTRAS_FUNCOES e as
-- impressões precisam ser iguais às do preflight. COUPON_MIN_QUANTITY_POSTCHECK_OK precisa dar OK.
with expected(sig, hash, server) as (
  values
    ('public.preview_coupon(uuid,integer,text)', '49cd3d45198aa57946fefb4278a1c9de', true),
    ('public.create_pre_reservation_with_coupon(uuid,text,text,text,text,integer,text,uuid,text)', 'd9832518138cf7500c148ad2a9eb5cd9', true),
    ('public.admin_coupon_json(uuid)', '0795cb38c16495f6ec23b19e6b5521d3', false),
    ('public.coupon_admin_input_error(text,integer,integer,date,date,integer,text,uuid[],text)', '562a04cf2deb7e0e8ebb112ae7fe376c', false),
    ('public.admin_create_coupon(uuid,text,integer,integer,date,date,integer,text,uuid[],text,text)', 'c7c54c18d10500acfe04650eb8790dbf', true),
    ('public.admin_update_coupon(uuid,uuid,text,integer,integer,date,date,integer,text,uuid[],text)', 'f8c9105ebd468511971d797cbce2970d', true),
    ('public.admin_update_coupon_if_unchanged(uuid,uuid,timestamptz,text,integer,integer,date,date,integer,text,uuid[],text)', 'b2cd0d9ffd0f3184e27c8606346e4d51', true)
), current_state as (
  select e.sig, e.hash, e.server, p.oid,
         md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) as found,
         p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=public%') as secure
  from expected e left join pg_proc p on p.oid = to_regprocedure(e.sig)
), checks as (
  select 'FUNCOES_COM_A_DEFINICAO_DO_REPOSITORIO' as check_name,
         (select count(*) filter (where found = hash and secure)::text || ' de 7'
                 || coalesce(' | diferentes: ' || string_agg(regexp_replace(sig, '^public\.|\(.*$', '', 'g') || '=' || coalesce(found, 'AUSENTE'), ', ') filter (where found is distinct from hash or not secure), '')
          from current_state) as result,
         case when (select bool_and(found = hash and secure) from current_state) then 'OK' else 'FALHOU' end as status
  union all
  select 'PERMISSOES',
         (select count(*) filter (where not has_function_privilege('anon', oid, 'execute') and not has_function_privilege('authenticated', oid, 'execute')
                                    and has_function_privilege('service_role', oid, 'execute') = server)::text || ' de 7 corretas' from current_state where oid is not null),
         case when (select bool_and(not has_function_privilege('anon', oid, 'execute') and not has_function_privilege('authenticated', oid, 'execute')
                                    and has_function_privilege('service_role', oid, 'execute') = server) from current_state where oid is not null)
                   and (select count(*) from current_state where oid is not null) = 7 then 'OK' else 'FALHOU' end
  union all
  select 'ASSINATURAS_ANTIGAS_REMOVIDAS',
         (select count(*)::text from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('admin_create_coupon', 'admin_update_coupon', 'admin_update_coupon_if_unchanged', 'coupon_admin_input_error')) || ' assinatura(s) com esses nomes',
         case when (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('admin_create_coupon', 'admin_update_coupon', 'admin_update_coupon_if_unchanged', 'coupon_admin_input_error')) = 4 then 'OK' else 'FALHOU' end
  union all
  select 'COLUNA_MIN_QUANTITY',
         coalesce((select data_type || ' null=' || is_nullable || ' padrão=' || column_default from information_schema.columns
                   where table_schema = 'public' and table_name = 'coupons' and column_name = 'min_quantity'), 'AUSENTE'),
         case when exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'coupons'
                           and column_name = 'min_quantity' and data_type = 'integer' and is_nullable = 'NO' and column_default = '1') then 'OK' else 'FALHOU' end
  union all
  select 'RESTRICAO_1_A_20',
         coalesce((select pg_get_constraintdef(oid) from pg_constraint where conname = 'coupons_min_quantity_range' and conrelid = 'public.coupons'::regclass), 'AUSENTE'),
         case when exists (select 1 from pg_constraint where conname = 'coupons_min_quantity_range' and conrelid = 'public.coupons'::regclass and convalidated) then 'OK' else 'FALHOU' end
  union all
  select 'CUPONS_EXISTENTES_COM_MINIMO_1',
         (select count(*) filter (where to_jsonb(c) ->> 'min_quantity' = '1')::text || ' de ' || count(*) from public.coupons c),
         'OK'
  union all
  select 'CUPONS_E_USOS',
         (select count(*)::text from public.coupons) || ' cupons, ' || (select count(*) from public.coupon_redemptions) || ' usos, mínimo de cobrança '
           || coalesce((select min_charge_cents::text from public.coupon_settings where singleton), 'nulo'),
         'OK'
  union all
  select 'IMPRESSAO_DOS_CUPONS',
         (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || code || percent_off || coalesce(max_uses::text, '-') || status || updated_at::text, '|' order by id)), '-') from public.coupons),
         'OK'
  union all
  select 'IMPRESSAO_DOS_USOS',
         (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || reservation_id::text || total_cents || coalesce(released_at::text, '-'), '|' order by id)), '-') from public.coupon_redemptions),
         'OK'
  union all
  select 'IMPRESSAO_DAS_RESERVAS',
         (select count(*)::text || ' ' || md5(string_agg(id::text || status::text || quantity || unit_price_cents || total_cents || coalesce(confirmed_at::text, '-'), '|' order by id)) from public.reservations),
         'OK'
  union all
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES',
         (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
          from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname not in ('preview_coupon', 'create_pre_reservation_with_coupon', 'admin_coupon_json', 'coupon_admin_input_error',
                                  'admin_create_coupon', 'admin_update_coupon', 'admin_update_coupon_if_unchanged')),
         'OK'
)
select check_name, result, status from checks
union all
select 'COUPON_MIN_QUANTITY_POSTCHECK_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks),
       case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
