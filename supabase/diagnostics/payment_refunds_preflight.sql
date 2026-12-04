-- ESTORNOS — PREFLIGHT (SOMENTE LEITURA). Antes de 202612060001, depois de 202612050001.
-- As cinco funções precisam estar como o repositório as deixa depois de 202612050001; tabela e funções novas, ausentes.
with deps(sig, norm) as (values
  ('public.confirm_reservation_payment(uuid,text,text,integer,text,jsonb)', 'e858c6ff7b700de8d386296f279cc297'),
  ('public.reconcile_reservation_payment(uuid,text,text,integer,text,jsonb)', 'cc086528c3912f09dccae7a0f92cbdfd'),
  ('public.payment_review_reason(uuid)', 'ac61a72664c05e4624575f86504a7974'),
  ('public.payment_review_counters()', 'e253bf6e63de80eccdaca47f12f8627f'),
  ('public.settle_payment_reference(uuid,text,integer)', '929d8bbba76b15944d3dff1d4d801d97')
), checks as (
  select 'DEPENDENCIA ' || split_part(sig, '(', 1) as check_name, coalesce(md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')), 'AUSENTE') as result,
    case when md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) = norm then 'OK' else 'FALHOU' end as status
  from deps left join pg_proc p on p.oid = to_regprocedure(sig)
  union all
  select 'OBJETOS_NOVOS_AUSENTES', coalesce(to_regclass('public.payment_refunds')::text, 'sem tabela') || ' / ' ||
      (select count(*)::text from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('payment_ledger_entries', 'payment_refunded_cents', 'reservation_refund_state', 'admin_record_payment_refund', 'admin_void_payment_refund', 'admin_reservation_payments', 'admin_payment_cash_summary', 'payment_refunds_append_only')) || ' funções',
    case when to_regclass('public.payment_refunds') is null and not exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
      and p.proname in ('payment_ledger_entries', 'payment_refunded_cents', 'reservation_refund_state', 'admin_record_payment_refund', 'admin_void_payment_refund', 'admin_reservation_payments', 'admin_payment_cash_summary', 'payment_refunds_append_only')) then 'OK' else 'FALHOU' end
  union all
  -- Informativo: quanto dinheiro está hoje "sem destino" (reserva cancelada ou expirada com
  -- pagamento confirmado). Depois da migration, cada um aparece no caixa até ter estorno registrado.
  select 'PAGAS_E_CANCELADAS_OU_EXPIRADAS', (select count(distinct pe.reservation_id)::text || ' reservas' from public.payment_events pe join public.reservations r on r.id = pe.reservation_id
    where pe.event_type in ('PAYMENT_CONFIRMED', 'PAYMENT_CONFIRMED_RECONCILED', 'PAYMENT_CONFIRMED_MANUAL') and r.status::text in ('CANCELLED', 'EXPIRED')), 'OK'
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
select * from checks union all select 'REFUNDS_PREFLIGHT_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks), case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
