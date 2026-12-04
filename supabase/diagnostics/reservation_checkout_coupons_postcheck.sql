-- CUPONS NO CHECKOUT PROTEGIDO — POSTCHECK (SOMENTE LEITURA)
-- Rodar DEPOIS de `202612080001_reservation_checkout_coupons.sql`. ASSINATURA_DAS_OUTRAS_FUNCOES e as
-- impressões precisam ser iguais às do preflight. RESERVATION_CHECKOUT_COUPONS_POSTCHECK_OK precisa dar OK.
with expected(sig, hash, server) as (
  values
    ('public.begin_reservation_checkout(uuid,text,text,text,text,integer,text,uuid)', 'f5f0d4f78aee53778fbf663df9bf41d1', true),
    ('public.begin_reservation_checkout_with_coupon(uuid,text,text,text,text,integer,text,uuid,text)', '8d851621ddf95384f8e3cd249937b685', true),
    ('public.reservation_checkout_begin(uuid,text,text,text,text,integer,text,uuid,text)', 'b433d8216b5f2151a16e25ba3bd67f8c', false)
), current_state as (
  select e.sig, e.hash, e.server, p.oid,
         md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) as found,
         p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=public%') as secure
  from expected e left join pg_proc p on p.oid = to_regprocedure(e.sig)
), checks as (
  select 'FUNCOES_COM_A_DEFINICAO_DO_REPOSITORIO' as check_name,
         (select count(*) filter (where found = hash and secure)::text || ' de 3'
                 || coalesce(' | diferentes: ' || string_agg(regexp_replace(sig, '^public\.|\(.*$', '', 'g') || '=' || coalesce(found, 'AUSENTE'), ', ') filter (where found is distinct from hash or not secure), '')
          from current_state) as result,
         case when (select bool_and(found = hash and secure) from current_state) then 'OK' else 'FALHOU' end as status
  union all
  select 'PERMISSOES',
         (select count(*) filter (where not has_function_privilege('anon', oid, 'execute') and not has_function_privilege('authenticated', oid, 'execute')
                                    and has_function_privilege('service_role', oid, 'execute') = server)::text || ' de 3 corretas' from current_state where oid is not null),
         case when (select bool_and(not has_function_privilege('anon', oid, 'execute') and not has_function_privilege('authenticated', oid, 'execute')
                                    and has_function_privilege('service_role', oid, 'execute') = server) from current_state where oid is not null)
                   and (select count(*) from current_state where oid is not null) = 3 then 'OK' else 'FALHOU' end
  union all
  select 'UMA_ASSINATURA_POR_NOME',
         (select count(*)::text from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('begin_reservation_checkout', 'begin_reservation_checkout_with_coupon', 'reservation_checkout_begin')) || ' função(ões) com esses nomes',
         case when (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('begin_reservation_checkout', 'begin_reservation_checkout_with_coupon', 'reservation_checkout_begin')) = 3 then 'OK' else 'FALHOU' end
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
)
select check_name, result, status from checks
union all
select 'RESERVATION_CHECKOUT_COUPONS_POSTCHECK_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks),
       case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
