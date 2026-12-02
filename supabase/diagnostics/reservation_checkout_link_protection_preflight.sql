-- LINK PROTEGIDO — PREFLIGHT (SOMENTE LEITURA). Antes de 202612040001.
-- Exige a idempotência (202612020001) exatamente como publicada; os objetos novos ausentes.
with deps(sig, norm) as (values
  ('public.reservation_checkout_state(public.reservations)', '1a0221d6782091a4e97f10ef419a66b4'),
  ('public.begin_reservation_checkout(uuid,text,text,text,text,integer,text,uuid)', '78eff1345393ca8ba60c22747ef5e2dd'),
  ('public.complete_reservation_checkout(uuid,uuid,text,text,text)', '08abba39c3107bc0ccd609b8ed944205'),
  ('public.fail_reservation_checkout(uuid,uuid,boolean,text)', 'f647af62a6297230f98385add3c35a7f')
), checks as (
  select 'DEPENDENCIA ' || split_part(sig, '(', 1) as check_name, coalesce(md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')), 'AUSENTE') as result,
    case when md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) = norm then 'OK' else 'FALHOU' end as status
  from deps left join pg_proc p on p.oid = to_regprocedure(sig)
  union all
  select 'TABELA_DE_TENTATIVAS', coalesce(to_regclass('public.reservation_checkout_attempts')::text, 'AUSENTE'),
    case when to_regclass('public.reservation_checkout_attempts') is not null then 'OK' else 'FALHOU' end
  union all
  select 'OBJETOS_NOVOS_AUSENTES',
    (select count(*)::text from information_schema.columns where table_schema = 'public' and table_name = 'reservation_checkout_attempts' and column_name in ('link_single_payment', 'link_valid_until'))
      || ' colunas/' || (to_regprocedure('public.protect_reservation_checkout(uuid,uuid)') is not null)::text,
    case when to_regprocedure('public.protect_reservation_checkout(uuid,uuid)') is null
      and not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'reservation_checkout_attempts' and column_name in ('link_single_payment', 'link_valid_until'))
      then 'OK' else 'ATENCAO' end
  union all
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES', (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname <> 'protect_reservation_checkout'), 'OK'
  union all
  select 'IMPRESSAO_DAS_RESERVAS', (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || status::text || quantity || ':' || unit_price_cents || ':' || total_cents || coalesce(checkout_url, '-'), '|' order by id)), '-') from public.reservations), 'OK'
  union all
  select 'IMPRESSAO_DAS_TENTATIVAS', (select count(*)::text || ' ' || coalesce(md5(string_agg(id::text || status || total_cents || coalesce(error_code, '-'), '|' order by id)), '-') from public.reservation_checkout_attempts), 'OK'
)
select * from checks union all select 'LINK_PROTECTION_PREFLIGHT_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks), case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
