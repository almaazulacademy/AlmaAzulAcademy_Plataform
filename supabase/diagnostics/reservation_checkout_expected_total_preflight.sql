-- VALOR ESPERADO NO CHECKOUT COM CUPOM (Etapa 3.1) — PREFLIGHT (SOMENTE LEITURA)
-- Rodar ANTES de `202612090001_reservation_checkout_expected_total.sql`. Guarde
-- ASSINATURA_DAS_OUTRAS_FUNCOES e as impressões: o postcheck repete.
-- RESERVATION_CHECKOUT_EXPECTED_TOTAL_PREFLIGHT_OK precisa dar OK.
with expected(sig, hash) as (
  values
    -- A única existente que muda (deixa de criar reserva nova; só retoma).
    ('public.begin_reservation_checkout_with_coupon(uuid,text,text,text,text,integer,text,uuid,text)', '8d851621ddf95384f8e3cd249937b685'),
    -- Sem cupom: não mudam, e precisam continuar iguais depois.
    ('public.begin_reservation_checkout(uuid,text,text,text,text,integer,text,uuid)', 'f5f0d4f78aee53778fbf663df9bf41d1'),
    ('public.reservation_checkout_begin(uuid,text,text,text,text,integer,text,uuid,text)', 'b433d8216b5f2151a16e25ba3bd67f8c'),
    -- Dependências chamadas pelo corpo novo: precisam ser as do repositório.
    ('public.create_pre_reservation_with_coupon(uuid,text,text,text,text,integer,text,uuid,text)', 'd9832518138cf7500c148ad2a9eb5cd9'),
    ('public.create_pre_reservation(uuid,text,text,text,text,integer,text,uuid)', '6a16330cf94c085cea3ff6c57628fec2'),
    ('public.coupon_reservation_summary(uuid)', 'ac68e62851d58634cc6e3cc22399b694'),
    ('public.coupon_normalize_code(text)', 'dbc4f6c794fd94bea46bfcea980551ea'),
    ('public.reservation_checkout_state(public.reservations)', '1a0221d6782091a4e97f10ef419a66b4')
), current_state as (
  select e.sig, e.hash,
         (select md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) from pg_proc p where p.oid = to_regprocedure(e.sig)) as found
  from expected e
), checks as (
  select 'FUNCOES_ESPERADAS' as check_name,
         (select count(*) filter (where found = hash)::text || ' de 8 iguais ao repositório'
                 || coalesce(' | diferentes: ' || string_agg(regexp_replace(sig, '^public\.|\(.*$', '', 'g') || '=' || coalesce(found, 'AUSENTE'), ', ') filter (where found is distinct from hash), '')
          from current_state) as result,
         case when (select bool_and(found = hash) from current_state) then 'OK' else 'FALHOU' end as status
  union all
  select 'FUNCOES_NOVAS_AINDA_AUSENTES',
         (select count(*)::text from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('reservation_checkout_begin_checked', 'begin_reservation_checkout_with_coupon_v2')),
         case when exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('reservation_checkout_begin_checked', 'begin_reservation_checkout_with_coupon_v2')) then 'ATENCAO' else 'OK' end
  union all
  select 'PRE_RESERVA_COM_CUPOM_CHAMAVEL_PELO_SERVIDOR',
         (select has_function_privilege('service_role', to_regprocedure('public.create_pre_reservation_with_coupon(uuid,text,text,text,text,integer,text,uuid,text)'), 'execute')::text),
         'OK'
  union all
  select 'CHECKOUTS_EM_CURSO',
         (select count(*)::text from public.reservation_checkout_attempts where status = 'STARTED' and lease_until > now()) || ' concessão(ões) ativa(s)',
         'OK'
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
            and p.proname not in ('begin_reservation_checkout_with_coupon', 'reservation_checkout_begin_checked', 'begin_reservation_checkout_with_coupon_v2')),
         'OK'
)
select check_name, result, status from checks
union all
select 'RESERVATION_CHECKOUT_EXPECTED_TOTAL_PREFLIGHT_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks),
       case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
