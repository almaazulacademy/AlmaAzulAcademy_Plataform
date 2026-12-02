-- IDEMPOTÊNCIA DO LINK — PREFLIGHT (SOMENTE LEITURA). Antes de 202612020001.
with checks as (
  select 'FUNCAO_USADA' as check_name, coalesce(md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')), 'AUSENTE') as result,
    case when md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) = '6a16330cf94c085cea3ff6c57628fec2' then 'OK' else 'FALHOU' end as status
  from (select to_regprocedure('public.create_pre_reservation(uuid,text,text,text,text,integer,text,uuid)') as f) x left join pg_proc p on p.oid = x.f
  union all
  select 'OBJETOS_NOVOS_AUSENTES', (select count(*)::text from pg_proc where pronamespace = 'public'::regnamespace and proname in ('begin_reservation_checkout','complete_reservation_checkout','fail_reservation_checkout')) || '/' || coalesce(to_regclass('public.reservation_checkout_attempts')::text, 'sem tabela'),
    case when to_regclass('public.reservation_checkout_attempts') is null then 'OK' else 'ATENCAO' end
  union all
  select 'CHAVE_UNICA', (select count(*)::text from pg_constraint where conrelid = 'public.reservations'::regclass and contype = 'u' and pg_get_constraintdef(oid) = 'UNIQUE (idempotency_key)'),
    case when exists (select 1 from pg_constraint where conrelid = 'public.reservations'::regclass and contype = 'u' and pg_get_constraintdef(oid) = 'UNIQUE (idempotency_key)') then 'OK' else 'FALHOU' end
  union all
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES', (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname not in ('reservation_checkout_state','begin_reservation_checkout','complete_reservation_checkout','fail_reservation_checkout')), 'OK'
  union all
  select 'IMPRESSAO_DAS_RESERVAS', (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || status::text || quantity || ':' || unit_price_cents || ':' || total_cents || coalesce(checkout_url, '-'), '|' order by id)), '-') from public.reservations), 'OK'
)
select * from checks union all select 'CHECKOUT_PREFLIGHT_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks), case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
