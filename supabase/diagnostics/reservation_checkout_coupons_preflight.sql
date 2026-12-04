-- CUPONS NO CHECKOUT PROTEGIDO — PREFLIGHT (SOMENTE LEITURA)
-- Rodar ANTES de `202612080001_reservation_checkout_coupons.sql`. Guarde ASSINATURA_DAS_OUTRAS_FUNCOES
-- e as impressões: o postcheck repete. RESERVATION_CHECKOUT_COUPONS_PREFLIGHT_OK precisa dar OK.
with expected(sig, hash, changes) as (
  values
    -- A única que muda (o corpo passa para reservation_checkout_begin).
    ('public.begin_reservation_checkout(uuid,text,text,text,text,integer,text,uuid)', '78eff1345393ca8ba60c22747ef5e2dd', true),
    -- Dependências chamadas pelo corpo novo: precisam ser as do repositório.
    ('public.create_pre_reservation(uuid,text,text,text,text,integer,text,uuid)', '6a16330cf94c085cea3ff6c57628fec2', false),
    ('public.create_pre_reservation_with_coupon(uuid,text,text,text,text,integer,text,uuid,text)', 'd9832518138cf7500c148ad2a9eb5cd9', false),
    ('public.coupon_reservation_summary(uuid)', 'ac68e62851d58634cc6e3cc22399b694', false),
    ('public.coupon_normalize_code(text)', 'dbc4f6c794fd94bea46bfcea980551ea', false),
    ('public.reservation_checkout_state(public.reservations)', '1a0221d6782091a4e97f10ef419a66b4', false)
), current_state as (
  select e.sig, e.hash,
         (select md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) from pg_proc p where p.oid = to_regprocedure(e.sig)) as found
  from expected e
), checks as (
  select 'FUNCOES_ESPERADAS' as check_name,
         (select count(*) filter (where found = hash)::text || ' de 6 iguais ao repositório'
                 || coalesce(' | diferentes: ' || string_agg(regexp_replace(sig, '^public\.|\(.*$', '', 'g') || '=' || coalesce(found, 'AUSENTE'), ', ') filter (where found is distinct from hash), '')
          from current_state) as result,
         case when (select bool_and(found = hash) from current_state) then 'OK' else 'FALHOU' end as status
  union all
  select 'FUNCOES_NOVAS_AINDA_AUSENTES',
         (select count(*)::text from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('reservation_checkout_begin', 'begin_reservation_checkout_with_coupon')),
         case when exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('reservation_checkout_begin', 'begin_reservation_checkout_with_coupon')) then 'ATENCAO' else 'OK' end
  union all
  select 'CUPONS_E_USOS',
         (select count(*)::text from public.coupons) || ' cupons, ' || (select count(*) from public.coupon_redemptions) || ' usos, mínimo de cobrança '
           || coalesce((select min_charge_cents::text from public.coupon_settings where singleton), 'nulo'),
         'OK'
  union all
  select 'IMPRESSAO_DOS_CUPONS',
         (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || code || percent_off || min_quantity || coalesce(max_uses::text, '-') || status || updated_at::text, '|' order by id)), '-') from public.coupons),
         'OK'
  union all
  select 'IMPRESSAO_DOS_USOS',
         (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || reservation_id::text || total_cents || coalesce(released_at::text, '-'), '|' order by id)), '-') from public.coupon_redemptions),
         'OK'
  union all
  select 'IMPRESSAO_DAS_RESERVAS',
         (select count(*)::text || ' ' || md5(string_agg(id::text || status::text || quantity || unit_price_cents || total_cents || coalesce(confirmed_at::text, '-') || coalesce(checkout_url, '-'), '|' order by id)) from public.reservations),
         'OK'
  union all
  select 'IMPRESSAO_DAS_TENTATIVAS',
         (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || status || total_cents || coalesce(error_code, '-'), '|' order by id)), '-') from public.reservation_checkout_attempts),
         'OK'
  union all
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES',
         (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
          from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname not in ('begin_reservation_checkout', 'reservation_checkout_begin', 'begin_reservation_checkout_with_coupon')),
         'OK'
  union all
  select 'OPERACOES_EM_CURSO',
         'transações > 1 min: ' || (select count(*) from pg_stat_activity where datname = current_database() and xact_start < now() - interval '1 minute' and pid <> pg_backend_pid())
           || ', locks em espera: ' || (select count(*) from pg_locks where not granted),
         case when (select count(*) from pg_locks where not granted) = 0 then 'OK' else 'ATENCAO' end
)
select check_name, result, status from checks
union all
select 'RESERVATION_CHECKOUT_COUPONS_PREFLIGHT_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks),
       case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
