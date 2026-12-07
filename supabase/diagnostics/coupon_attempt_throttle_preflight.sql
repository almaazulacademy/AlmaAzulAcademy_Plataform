-- LIMITE DE TENTATIVAS DE CUPOM — PREFLIGHT (SOMENTE LEITURA)
-- Rodar ANTES de `202612100001_coupon_attempt_throttle.sql`. Guarde
-- ASSINATURA_DAS_OUTRAS_FUNCOES: o postcheck repete.
-- COUPON_ATTEMPT_THROTTLE_PREFLIGHT_OK precisa dar OK.
with checks as (
  select 'PREVIEW_COUPON_DO_REPOSITORIO' as check_name,
         coalesce((select md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) from pg_proc p where p.oid = to_regprocedure('public.preview_coupon(uuid,integer,text)')), 'AUSENTE') as result,
         case when (select md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) from pg_proc p where p.oid = to_regprocedure('public.preview_coupon(uuid,integer,text)')) = '49cd3d45198aa57946fefb4278a1c9de' then 'OK' else 'FALHOU' end as status
  union all
  select 'PGCRYPTO_HMAC_E_BYTES',
         (select count(*)::text from pg_proc p where p.pronamespace = 'extensions'::regnamespace and p.proname in ('hmac', 'gen_random_bytes')) || ' função(ões) em extensions',
         case when to_regprocedure('extensions.hmac(bytea,bytea,text)') is not null and to_regprocedure('extensions.gen_random_bytes(integer)') is not null then 'OK' else 'FALHOU' end
  union all
  select 'TABELAS_E_FUNCOES_NOVAS_AINDA_AUSENTES',
         (select count(*)::text from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname in ('coupon_attempt_throttle', 'coupon_attempt_throttle_secret'))
           || ' tabela(s), ' || (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('coupon_attempt_take', 'preview_coupon_limited', 'coupon_attempt_begin', 'coupon_attempt_settle')) || ' função(ões)',
         case when exists (select 1 from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname in ('coupon_attempt_throttle', 'coupon_attempt_throttle_secret'))
                or exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('coupon_attempt_take', 'preview_coupon_limited', 'coupon_attempt_begin', 'coupon_attempt_settle')) then 'ATENCAO' else 'OK' end
  union all
  -- Ordem de publicação: a migration do A3 (202612090001) antes desta. Não é dependência técnica.
  select 'A3_APLICADA_ANTES',
         case when to_regprocedure('public.begin_reservation_checkout_with_coupon_v2(uuid,text,text,text,text,integer,text,uuid,text,integer)') is not null then 'sim' else 'não' end,
         case when to_regprocedure('public.begin_reservation_checkout_with_coupon_v2(uuid,text,text,text,text,integer,text,uuid,text,integer)') is not null then 'OK' else 'ATENCAO' end
  union all
  select 'CUPONS_E_USOS',
         (select count(*)::text from public.coupons) || ' cupons, ' || (select count(*) from public.coupon_redemptions) || ' usos',
         'OK'
  union all
  select 'ASSINATURA_DAS_OUTRAS_FUNCOES',
         (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc), '|' order by p.oid::regprocedure::text))
          from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname not in ('coupon_attempt_take', 'preview_coupon_limited', 'coupon_attempt_begin', 'coupon_attempt_settle')),
         'OK'
)
select check_name, result, status from checks
union all
select 'COUPON_ATTEMPT_THROTTLE_PREFLIGHT_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s)' from checks),
       case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
