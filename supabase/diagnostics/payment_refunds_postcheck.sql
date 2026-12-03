-- ESTORNOS — POSTCHECK (SOMENTE LEITURA). Depois de 202612060001.
-- ASSINATURA e IMPRESSÕES precisam ser iguais às do preflight (vendas no intervalo mudam as impressões).
with deps(sig, norm) as (values
  ('public.confirm_reservation_payment(uuid,text,text,integer,text,jsonb)', '20241d8d8078ef84b48022741cb3ef7c'),
  ('public.reconcile_reservation_payment(uuid,text,text,integer,text,jsonb)', 'b55fd2cd62406187e74360ed00cf55f9'),
  ('public.payment_review_reason(uuid)', '8525f6fd84bc9d330bec5b4cf4ad0928'),
  ('public.payment_review_counters()', '45d389efdc38c1888f7aa2b4c18cf1a5'),
  ('public.settle_payment_reference(uuid,text,integer)', 'f2db6913caca9ac6dc595efcd428df73'),
  ('public.payment_refunds_append_only()', '7898d0a2086708999bad49e770846f13'),
  ('public.payment_ledger_entries(uuid)', 'deacec213040b4ea3e92a8e84422827b'),
  ('public.payment_refunded_cents(uuid,text)', '706fe179804a4aebd4b28c837877f5d6'),
  ('public.reservation_refund_state(uuid)', '5508e993da548c225eb9edabe7509419'),
  ('public.admin_record_payment_refund(uuid,uuid,text,integer,integer,timestamptz,text,text,uuid)', '2c93030643a6da46e5c74702277e2f3a'),
  ('public.admin_void_payment_refund(uuid,uuid,text,uuid)', 'eefc45533bb4639d6be500c4379d5af5'),
  ('public.admin_reservation_payments(uuid,uuid)', '7befd32c7a23d9178899cca9f6373776'),
  ('public.admin_payment_cash_summary(uuid,integer)', '1d68dfbdf13e7947c7fe378798f94b22')
), checks as (
  select 'FUNCAO ' || split_part(sig, '(', 1) as check_name, coalesce(md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')), 'AUSENTE') as result,
    case when md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) = norm
      and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute')
      and (has_function_privilege('service_role', p.oid, 'execute') or p.proname = 'payment_refunds_append_only') then 'OK' else 'FALHOU' end as status
  from deps left join pg_proc p on p.oid = to_regprocedure(sig)
  union all
  select 'TABELA_FECHADA_E_SO_ACRESCENTA',
    coalesce((select relrowsecurity::text from pg_class where oid = to_regclass('public.payment_refunds')), 'AUSENTE') || ' / ' ||
      (select count(*)::text from pg_trigger where tgrelid = to_regclass('public.payment_refunds') and tgname in ('payment_refunds_append_only', 'payment_refunds_no_truncate')) || ' gatilhos',
    case when (select relrowsecurity from pg_class where oid = to_regclass('public.payment_refunds'))
      and (select count(*) from pg_trigger where tgrelid = to_regclass('public.payment_refunds') and tgname in ('payment_refunds_append_only', 'payment_refunds_no_truncate')) = 2
      and not exists (select 1 from information_schema.role_table_grants where table_schema = 'public' and table_name = 'payment_refunds' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC'))
      then 'OK' else 'FALHOU' end
  union all
  select 'ESTORNOS_REGISTRADOS', coalesce((select count(*)::text from public.payment_refunds), 'AUSENTE'), 'OK'
  union all
  select 'INDICE_EVENTOS_POR_RESERVA', coalesce(to_regclass('public.payment_events_reservation_idx')::text, 'AUSENTE'),
    case when to_regclass('public.payment_events_reservation_idx') is not null then 'OK' else 'FALHOU' end
  union all
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES', (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname not in ('admin_payment_cash_summary', 'admin_record_payment_refund', 'admin_reservation_payments', 'admin_void_payment_refund', 'confirm_reservation_payment', 'payment_ledger_entries', 'payment_refunded_cents', 'payment_refunds_append_only', 'payment_review_counters', 'payment_review_reason', 'reconcile_reservation_payment', 'reservation_refund_state', 'settle_payment_reference')), 'OK'
  union all
  select 'IMPRESSAO_DAS_RESERVAS', (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || status::text || quantity || ':' || total_cents, '|' order by id)), '-') from public.reservations), 'OK'
  union all
  select 'IMPRESSAO_DOS_EVENTOS', (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || event_type || amount_cents, '|' order by id)), '-') from public.payment_events), 'OK'
  union all
  select 'IMPRESSAO_DAS_REFERENCIAS', (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || state || coalesce(alert, '-') || coalesce(resolved_at::text, '-'), '|' order by id)), '-') from public.payment_references), 'OK'
)
select * from checks union all select 'REFUNDS_POSTCHECK_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks), case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
