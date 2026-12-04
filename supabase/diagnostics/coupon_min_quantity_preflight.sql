-- CUPONS, MÍNIMO DE PARTICIPANTES — PREFLIGHT (SOMENTE LEITURA)
-- Rodar ANTES de `202612070001_coupon_min_quantity.sql`. Guarde ASSINATURA_DAS_OUTRAS_FUNCOES
-- e as impressões: o postcheck repete. COUPON_MIN_QUANTITY_PREFLIGHT_OK precisa dar OK.
with expected(sig, hash) as (
  values
    ('public.preview_coupon(uuid,integer,text)', '78c048231ed1201b82e83ef6b461ca00'),
    ('public.create_pre_reservation_with_coupon(uuid,text,text,text,text,integer,text,uuid,text)', '82505ff330792e60d43906052f596ee6'),
    ('public.admin_coupon_json(uuid)', 'a9bc3857377d4075a2f385f930389d5a'),
    ('public.coupon_admin_input_error(text,integer,date,date,integer,text,uuid[],text)', '08a980dc72fe1016e04d07db77093e6d'),
    ('public.admin_create_coupon(uuid,text,integer,date,date,integer,text,uuid[],text,text)', 'ea14873c04b5313450e54e3cc3ef6d86'),
    ('public.admin_update_coupon(uuid,uuid,text,integer,date,date,integer,text,uuid[],text)', '4c41c392a742782ecdf25031f9be0619'),
    ('public.admin_update_coupon_if_unchanged(uuid,uuid,timestamptz,text,integer,date,date,integer,text,uuid[],text)', 'a5f6d6f0d96a8edab8d0b7be8daf49d1')
), current_state as (
  select e.sig, e.hash,
         (select md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) from pg_proc p where p.oid = to_regprocedure(e.sig)) as found
  from expected e
), checks as (
  select 'FUNCOES_QUE_MUDAM' as check_name,
         (select count(*) filter (where found = hash)::text || ' de 7 iguais ao repositório'
                 || coalesce(' | diferentes: ' || string_agg(regexp_replace(sig, '^public\.|\(.*$', '', 'g') || '=' || coalesce(found, 'AUSENTE'), ', ') filter (where found is distinct from hash), '')
          from current_state) as result,
         case when (select bool_and(found = hash) from current_state) then 'OK' else 'FALHOU' end as status
  union all
  select 'COLUNA_AINDA_AUSENTE',
         (select count(*)::text from information_schema.columns where table_schema = 'public' and table_name = 'coupons' and column_name = 'min_quantity'),
         case when exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'coupons' and column_name = 'min_quantity') then 'ATENCAO' else 'OK' end
  union all
  select 'ASSINATURAS_NOVAS_AINDA_AUSENTES',
         (select count(*)::text from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.oid::regprocedure::text in (
              'admin_create_coupon(uuid,text,integer,integer,date,date,integer,text,uuid[],text,text)',
              'admin_update_coupon(uuid,uuid,text,integer,integer,date,date,integer,text,uuid[],text)',
              'admin_update_coupon_if_unchanged(uuid,uuid,timestamp with time zone,text,integer,integer,date,date,integer,text,uuid[],text)',
              'coupon_admin_input_error(text,integer,integer,date,date,integer,text,uuid[],text)')),
         case when exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.oid::regprocedure::text in (
              'admin_create_coupon(uuid,text,integer,integer,date,date,integer,text,uuid[],text,text)',
              'admin_update_coupon(uuid,uuid,text,integer,integer,date,date,integer,text,uuid[],text)',
              'admin_update_coupon_if_unchanged(uuid,uuid,timestamp with time zone,text,integer,integer,date,date,integer,text,uuid[],text)',
              'coupon_admin_input_error(text,integer,integer,date,date,integer,text,uuid[],text)')) then 'ATENCAO' else 'OK' end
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
  union all
  select 'OPERACOES_EM_CURSO',
         'transações > 1 min: ' || (select count(*) from pg_stat_activity where datname = current_database() and xact_start < now() - interval '1 minute' and pid <> pg_backend_pid())
           || ', locks em espera: ' || (select count(*) from pg_locks where not granted),
         case when (select count(*) from pg_locks where not granted) = 0 then 'OK' else 'ATENCAO' end
)
select check_name, result, status from checks
union all
select 'COUPON_MIN_QUANTITY_PREFLIGHT_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks),
       case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
