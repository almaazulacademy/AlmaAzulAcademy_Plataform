-- LINK PROTEGIDO — POSTCHECK (SOMENTE LEITURA). Depois de 202612040001.
-- ASSINATURA e IMPRESSOES precisam ser iguais às do preflight (vendas no intervalo mudam as impressões).
with deps(sig, norm, server) as (values
  ('public.reservation_checkout_state(public.reservations)', '1a0221d6782091a4e97f10ef419a66b4', false),
  ('public.begin_reservation_checkout(uuid,text,text,text,text,integer,text,uuid)', '78eff1345393ca8ba60c22747ef5e2dd', true),
  ('public.complete_reservation_checkout(uuid,uuid,text,text,text)', '08abba39c3107bc0ccd609b8ed944205', true),
  ('public.fail_reservation_checkout(uuid,uuid,boolean,text)', 'f647af62a6297230f98385add3c35a7f', true),
  ('public.protect_reservation_checkout(uuid,uuid)', '2dd6ca64c2b95760782bcff58eb38b22', true)
), checks as (
  select 'FUNCAO ' || split_part(sig, '(', 1) as check_name, coalesce(md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')), 'AUSENTE') as result,
    case when md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) = norm
      and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute')
      and has_function_privilege('service_role', p.oid, 'execute') = server then 'OK' else 'FALHOU' end as status
  from deps left join pg_proc p on p.oid = to_regprocedure(sig)
  union all
  select 'COLUNAS_NOVAS', (select string_agg(column_name || ':' || data_type || ':' || is_nullable, ',' order by column_name) from information_schema.columns
      where table_schema = 'public' and table_name = 'reservation_checkout_attempts' and column_name in ('link_single_payment', 'link_valid_until')),
    case when (select string_agg(column_name || ':' || data_type || ':' || is_nullable, ',' order by column_name) from information_schema.columns
      where table_schema = 'public' and table_name = 'reservation_checkout_attempts' and column_name in ('link_single_payment', 'link_valid_until'))
      = 'link_single_payment:boolean:YES,link_valid_until:timestamp with time zone:YES' then 'OK' else 'FALHOU' end
  union all
  select 'RESTRICAO_DA_PROTECAO', coalesce((select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.reservation_checkout_attempts'::regclass and conname = 'reservation_checkout_attempts_link_protection'), 'AUSENTE'),
    case when exists (select 1 from pg_constraint where conrelid = 'public.reservation_checkout_attempts'::regclass and conname = 'reservation_checkout_attempts_link_protection' and convalidated) then 'OK' else 'FALHOU' end
  union all
  select 'TABELA_FECHADA', (select relrowsecurity::text from pg_class where oid = 'public.reservation_checkout_attempts'::regclass),
    case when (select relrowsecurity from pg_class where oid = 'public.reservation_checkout_attempts'::regclass)
      and not exists (select 1 from information_schema.role_table_grants where table_schema = 'public' and table_name = 'reservation_checkout_attempts' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')) then 'OK' else 'FALHOU' end
  union all
  -- Por to_jsonb: o postcheck também roda (e reprova) antes da migration, sem erro de coluna.
  select 'TENTATIVAS_PROTEGIDAS', (select count(*) filter (where (to_jsonb(a) ->> 'link_single_payment') is not null)::text || ' de ' || count(*)::text from public.reservation_checkout_attempts a), 'OK'
  union all
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES', (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname <> 'protect_reservation_checkout'), 'OK'
  union all
  select 'IMPRESSAO_DAS_RESERVAS', (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || status::text || quantity || ':' || unit_price_cents || ':' || total_cents || coalesce(checkout_url, '-'), '|' order by id)), '-') from public.reservations), 'OK'
  union all
  select 'IMPRESSAO_DAS_TENTATIVAS', (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || status || total_cents || coalesce(error_code, '-'), '|' order by id)), '-') from public.reservation_checkout_attempts), 'OK'
)
select * from checks union all select 'LINK_PROTECTION_POSTCHECK_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks), case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
