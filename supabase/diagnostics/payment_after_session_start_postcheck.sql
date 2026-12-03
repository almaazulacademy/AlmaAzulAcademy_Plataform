-- PAGAMENTO DEPOIS DO INÍCIO — POSTCHECK (SOMENTE LEITURA). Depois de 202612050001.
-- ASSINATURA e IMPRESSÕES precisam ser iguais às do preflight (vendas no intervalo mudam as impressões).
with deps(sig, norm) as (values
  ('public.confirm_reservation_payment(uuid,text,text,integer,text,jsonb)', 'e858c6ff7b700de8d386296f279cc297'),
  ('public.reconcile_reservation_payment(uuid,text,text,integer,text,jsonb)', 'cc086528c3912f09dccae7a0f92cbdfd'),
  ('public.payment_review_reason(uuid)', 'ac61a72664c05e4624575f86504a7974'),
  ('public.payment_review_counters()', 'e253bf6e63de80eccdaca47f12f8627f'),
  ('public.payment_auto_confirm_cutoff_minutes()', 'b4f398cba834c4637bf9315efdb95cb9'),
  ('public.payment_session_open_for_auto_confirm(timestamptz)', 'ef32790ecbc4635e0eed38ac9733bc3a')
), checks as (
  select 'FUNCAO ' || split_part(sig, '(', 1) as check_name, coalesce(md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')), 'AUSENTE') as result,
    case when md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) = norm
      and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute')
      and has_function_privilege('service_role', p.oid, 'execute') then 'OK' else 'FALHOU' end as status
  from deps left join pg_proc p on p.oid = to_regprocedure(sig)
  union all
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES', (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname not in ('confirm_reservation_payment', 'reconcile_reservation_payment', 'payment_review_reason', 'payment_review_counters', 'payment_auto_confirm_cutoff_minutes', 'payment_session_open_for_auto_confirm')), 'OK'
  union all
  select 'IMPRESSAO_DAS_RESERVAS', (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || status::text || quantity || ':' || total_cents || ':' || coalesce(last_reconciliation_code, '-'), '|' order by id)), '-') from public.reservations), 'OK'
  union all
  select 'IMPRESSAO_DOS_EVENTOS', (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || event_type || amount_cents, '|' order by id)), '-') from public.payment_events), 'OK'
  union all
  select 'IMPRESSAO_DAS_REFERENCIAS', (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || state || coalesce(alert, '-'), '|' order by id)), '-') from public.payment_references), 'OK'
  union all
  select 'EVENTOS_DEPOIS_DO_INICIO', (select count(*)::text from public.payment_events where event_type = 'PAYMENT_AFTER_SESSION_START'), 'OK'
  union all
  -- Informativo: quantas reservas já foram confirmadas automaticamente depois do início
  -- (o caso que esta migration impede daqui para frente). Não muda nada.
  select 'HISTORICO_CONFIRMADAS_APOS_INICIO', (select count(*)::text from public.payment_events pe join public.reservations r on r.id = pe.reservation_id join public.sessions s on s.id = r.session_id
    where pe.event_type in ('PAYMENT_CONFIRMED', 'PAYMENT_CONFIRMED_RECONCILED') and pe.processed_at >= s.starts_at), 'OK'
)
select * from checks union all select 'PAYMENT_AFTER_START_POSTCHECK_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks), case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
