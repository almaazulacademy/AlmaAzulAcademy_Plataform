-- PAGAMENTO DEPOIS DO INÍCIO — PREFLIGHT (SOMENTE LEITURA). Antes de 202612050001.
-- As quatro funções precisam estar exatamente como no repositório; as duas novas, ausentes.
with deps(sig, norm) as (values
  ('public.confirm_reservation_payment(uuid,text,text,integer,text,jsonb)', '79bcc19a28e3e1c78005a7825e9781b2'),
  ('public.reconcile_reservation_payment(uuid,text,text,integer,text,jsonb)', '31a70e76e11d442141a183c0a7526c0a'),
  ('public.payment_review_reason(uuid)', 'de4f86e5f9991003114e5b15902691fc'),
  ('public.payment_review_counters()', 'c75051f2d25c899e4e4d19377bcbf436')
), checks as (
  select 'DEPENDENCIA ' || split_part(sig, '(', 1) as check_name, coalesce(md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')), 'AUSENTE') as result,
    case when md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) = norm then 'OK' else 'FALHOU' end as status
  from deps left join pg_proc p on p.oid = to_regprocedure(sig)
  union all
  select 'FUNCOES_NOVAS_AUSENTES', (to_regprocedure('public.payment_auto_confirm_cutoff_minutes()') is null)::text || '/' || (to_regprocedure('public.payment_session_open_for_auto_confirm(timestamptz)') is null)::text,
    case when to_regprocedure('public.payment_auto_confirm_cutoff_minutes()') is null and to_regprocedure('public.payment_session_open_for_auto_confirm(timestamptz)') is null then 'OK' else 'FALHOU' end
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
select * from checks union all select 'PAYMENT_AFTER_START_PREFLIGHT_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks), case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
