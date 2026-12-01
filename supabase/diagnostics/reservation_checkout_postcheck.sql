-- IDEMPOTÊNCIA DO LINK — POSTCHECK (SOMENTE LEITURA). Depois de 202612020001.
-- ASSINATURA e IMPRESSAO precisam ser iguais às do preflight (vendas no intervalo mudam a impressão).
with expected(sig, norm, server) as (values
  ('public.reservation_checkout_state(public.reservations)', '8429ee9087f4e9e69a29de9ff21affd4', false),
  ('public.begin_reservation_checkout(uuid,text,text,text,text,integer,text,uuid)', '628f5b244804dd01f99c205e07dbf095', true),
  ('public.complete_reservation_checkout(uuid,uuid,text,text,text)', 'b85c4023ecda4d082fd96a28d9b44765', true),
  ('public.fail_reservation_checkout(uuid,uuid,boolean,text)', 'f647af62a6297230f98385add3c35a7f', true)
), checks as (
  select 'FUNCAO ' || split_part(sig, '(', 1) as check_name, coalesce(md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')), 'AUSENTE') as result,
    case when md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) = norm
      and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute')
      and has_function_privilege('service_role', p.oid, 'execute') = server then 'OK' else 'FALHOU' end as status
  from expected left join pg_proc p on p.oid = to_regprocedure(sig)
  union all
  select 'TABELA_FECHADA', coalesce((select relrowsecurity::text from pg_class where oid = to_regclass('public.reservation_checkout_attempts')), 'AUSENTE'),
    case when (select relrowsecurity from pg_class where oid = to_regclass('public.reservation_checkout_attempts'))
      and not exists (select 1 from information_schema.role_table_grants where table_schema = 'public' and table_name = 'reservation_checkout_attempts' and grantee in ('anon','authenticated','service_role','PUBLIC'))
      then 'OK' else 'FALHOU' end
  union all
  select 'UMA_CONCESSAO_POR_RESERVA', coalesce(to_regclass('public.reservation_checkout_attempts_one_started')::text, 'AUSENTE'),
    case when to_regclass('public.reservation_checkout_attempts_one_started') is not null then 'OK' else 'FALHOU' end
  union all
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES', (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname not in ('reservation_checkout_state','begin_reservation_checkout','complete_reservation_checkout','fail_reservation_checkout')), 'OK'
  union all
  select 'IMPRESSAO_DAS_RESERVAS', (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || status::text || quantity || ':' || unit_price_cents || ':' || total_cents || coalesce(checkout_url, '-'), '|' order by id)), '-') from public.reservations), 'OK'
)
select * from checks union all select 'CHECKOUT_POSTCHECK_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks), case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
