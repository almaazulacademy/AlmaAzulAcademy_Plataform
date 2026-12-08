-- HISTÓRICO DE EXPERIÊNCIAS (F1) — PREFLIGHT (SOMENTE LEITURA)
-- Rodar ANTES de `202612110001_session_history_foundation.sql`, de preferência
-- dentro de uma transação somente leitura:
--   begin transaction read only; <este arquivo>; rollback;
-- Não lê nenhum dado pessoal: só catálogo e contagens.
--
-- Guarde a coluna `result` de LINHA_DE_BASE_*: o postcheck pede esses valores
-- para separar o que já existia, o que a F1 criou e o que mudou sem esperar.
-- SESSION_HISTORY_PREFLIGHT_OK precisa dar OK. ATENCAO não bloqueia sozinho,
-- mas precisa ser entendido antes de aplicar.
with new_tables(name) as (
  values ('session_instructors'), ('session_operational_records'),
         ('session_operational_snapshots'), ('session_operational_snapshot_items')
), new_functions as (
  select p.oid, p.proname from pg_proc p
  where p.pronamespace = 'public'::regnamespace
    and (p.proname like 'session\_history\_%' or p.proname like 'admin\_session\_history\_%'
         or p.proname in ('session_instructor_evidence_is_valid', 'session_instructors_guard_update',
                          'session_operational_snapshots_guard_insert', 'session_operational_snapshot_totals_check',
                          'session_operational_records_guard', 'admin_session_instructors_set', 'admin_session_instructors_batch',
                          'admin_session_outcome_record', 'admin_session_outcome_batch', 'admin_session_notes_update'))
), required_columns(table_name, column_name) as (
  values ('sessions', 'id'), ('sessions', 'experience_id'), ('sessions', 'starts_at'), ('sessions', 'duration_minutes'),
         ('sessions', 'capacity'), ('sessions', 'status'), ('sessions', 'internal_notes'),
         ('reservations', 'id'), ('reservations', 'session_id'), ('reservations', 'status'), ('reservations', 'quantity'),
         ('reservations', 'public_code'), ('reservations', 'full_name'), ('reservations', 'phone'),
         ('reservations', 'checked_in_count'), ('reservations', 'checked_in_at'), ('reservations', 'checked_in_by'), ('reservations', 'checkin_method'),
         ('experiences', 'id'), ('experiences', 'title'), ('experiences', 'base_id'), ('bases', 'id'), ('bases', 'name'),
         ('admin_users', 'user_id'), ('admin_users', 'display_name'), ('admin_users', 'role'), ('admin_users', 'is_active'),
         ('admin_audit_log', 'actor_user_id'), ('admin_audit_log', 'action'), ('admin_audit_log', 'entity_type'),
         ('admin_audit_log', 'entity_id'), ('admin_audit_log', 'reason'), ('admin_audit_log', 'metadata'), ('admin_audit_log', 'created_at'),
         ('reservation_session_changes', 'reservation_id'), ('reservation_session_changes', 'previous_session_id'),
         ('reservation_session_changes', 'target_session_id'), ('reservation_session_changes', 'created_at'),
         ('reservation_standby', 'reservation_id'), ('reservation_standby', 'original_session_id'),
         ('reservation_standby', 'previous_checked_in_count'), ('reservation_standby', 'created_at')
), checks as (
  select 'DEPENDENCIAS_COLUNAS' as check_name,
         (select count(*)::text from required_columns rc
          where exists (select 1 from information_schema.columns c where c.table_schema = 'public' and c.table_name = rc.table_name and c.column_name = rc.column_name))
           || ' de ' || (select count(*) from required_columns)
           || coalesce(' | faltando: ' || (select string_agg(rc.table_name || '.' || rc.column_name, ', ') from required_columns rc
              where not exists (select 1 from information_schema.columns c where c.table_schema = 'public' and c.table_name = rc.table_name and c.column_name = rc.column_name)), '') as result,
         case when not exists (select 1 from required_columns rc
              where not exists (select 1 from information_schema.columns c where c.table_schema = 'public' and c.table_name = rc.table_name and c.column_name = rc.column_name))
              then 'OK' else 'FALHOU' end as status
  union all
  select 'DEPENDENCIAS_CHAVES',
         'sessions.id, reservations.id e admin_users.user_id com chave primária',
         case when (select count(*) from pg_constraint c where c.contype = 'p'
                      and c.conrelid in ('public.sessions'::regclass, 'public.reservations'::regclass, 'public.admin_users'::regclass)) = 3
              then 'OK' else 'FALHOU' end
  union all
  select 'DEPENDENCIAS_FUNCOES',
         'is_active_admin, is_active_owner_admin, hashtextextended, jsonb_path_query, pg_advisory_xact_lock',
         case when to_regprocedure('public.is_active_admin(uuid)') is not null
               and to_regprocedure('public.is_active_owner_admin(uuid)') is not null
               and to_regprocedure('pg_catalog.hashtextextended(text,bigint)') is not null
               and exists (select 1 from pg_proc where proname = 'jsonb_path_query')
               and to_regprocedure('pg_catalog.pg_advisory_xact_lock(bigint)') is not null
              then 'OK' else 'FALHOU' end
  union all
  select 'TIPOS_DE_STATUS',
         (select string_agg(e.enumlabel, ',' order by e.enumsortorder) from pg_enum e where e.enumtypid = 'public.reservation_status'::regtype)
           || ' | ' || (select string_agg(e.enumlabel, ',' order by e.enumsortorder) from pg_enum e where e.enumtypid = 'public.session_status'::regtype),
         case when exists (select 1 from pg_enum e where e.enumtypid = 'public.reservation_status'::regtype and e.enumlabel = 'CONFIRMED')
               and exists (select 1 from pg_enum e where e.enumtypid = 'public.reservation_status'::regtype and e.enumlabel = 'AWAITING_RESCHEDULE')
               and exists (select 1 from pg_enum e where e.enumtypid = 'public.session_status'::regtype and e.enumlabel = 'CANCELLED')
              then 'OK' else 'FALHOU' end
  union all
  select 'TABELAS_NOVAS_AINDA_AUSENTES',
         (select count(*)::text from pg_class c join new_tables t on t.name = c.relname where c.relnamespace = 'public'::regnamespace) || ' de 4 já existem',
         case when exists (select 1 from pg_class c join new_tables t on t.name = c.relname where c.relnamespace = 'public'::regnamespace)
              then 'FALHOU' else 'OK' end
  union all
  select 'FUNCOES_NOVAS_AINDA_AUSENTES',
         (select count(*)::text from new_functions) || ' de 32 já existem'
           || coalesce(' | ' || (select string_agg(proname, ', ' order by proname) from new_functions), ''),
         case when exists (select 1 from new_functions) then 'FALHOU' else 'OK' end
  union all
  select 'CHAVES_ESTRANGEIRAS_PARA_ADMIN_USERS',
         (select count(*)::text from pg_constraint c where c.contype = 'f' and c.confrelid = 'public.admin_users'::regclass) || ' (F0: 0)',
         case when (select count(*) from pg_constraint c where c.contype = 'f' and c.confrelid = 'public.admin_users'::regclass) = 0 then 'OK' else 'ATENCAO' end
  union all
  -- Mesma expressão da F0 (08/12/2026): 247 funções, 8a9653f9999fabc2f6f9867d924f6f9d.
  -- Diferente = algo mudou desde a F0; atualizar a linha de base antes de aplicar.
  select 'FUNCOES_PUBLIC_COMPARADAS_COM_F0',
         (select count(*)::text || ' funções, ' || md5(string_agg(p.oid::regprocedure::text, ',' order by p.oid::regprocedure::text))
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'),
         case when (select count(*) = 247 and md5(string_agg(p.oid::regprocedure::text, ',' order by p.oid::regprocedure::text)) = '8a9653f9999fabc2f6f9867d924f6f9d'
                    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public')
              then 'OK' else 'ATENCAO' end
  union all
  select 'LINHA_DE_BASE_FUNCOES',
         (select count(*)::text || ':' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc) || ':' || p.prosecdef::text
                                                        || ':' || coalesce(array_to_string(p.proconfig, ','), '') || ':' || coalesce(array_to_string(p.proacl, ','), ''),
                                                        '|' order by p.oid::regprocedure::text))
          from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.oid not in (select oid from new_functions)),
         'OK'
  union all
  select 'LINHA_DE_BASE_TABELAS',
         (select count(distinct c.table_name)::text || ':' || md5(string_agg(c.table_name || '.' || c.column_name || ':' || c.data_type || ':' || c.is_nullable || ':' || coalesce(c.column_default, ''),
                                                                     '|' order by c.table_name, c.column_name))
          from information_schema.columns c where c.table_schema = 'public' and c.table_name not in (select name from new_tables)),
         'OK'
  union all
  select 'LINHA_DE_BASE_PRIVILEGIOS_E_RLS',
         (select count(*)::text || ':' || md5(string_agg(c.relname || ':' || c.relkind::text || ':' || coalesce(array_to_string(c.relacl, ','), '') || ':' || c.relrowsecurity::text,
                                                         '|' order by c.relname))
          from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'v', 'm', 'S') and c.relname not in (select name from new_tables)),
         'OK'
  union all
  select 'LINHA_DE_BASE_GATILHOS_E_POLITICAS',
         (select count(*)::text from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal)
           || ':' || (select md5(coalesce(string_agg(c.relname || '.' || t.tgname || ':' || t.tgenabled::text, '|' order by c.relname, t.tgname), ''))
                      from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal)
           || ':' || (select md5(coalesce(string_agg(p.tablename || '.' || p.policyname || ':' || coalesce(p.qual, '') || ':' || coalesce(p.with_check, ''), '|' order by p.tablename, p.policyname), ''))
                      from pg_policies p where p.schemaname = 'public'),
         'OK'
  union all
  -- Volume só para referência (contagens, nenhum dado pessoal).
  select 'VOLUME',
         (select count(*)::text from public.sessions) || ' turmas, '
           || (select count(*) from public.sessions s where s.starts_at + make_interval(mins => s.duration_minutes) <= now()) || ' encerradas, '
           || (select count(*) from public.reservations where status = 'CONFIRMED') || ' reservas confirmadas, '
           || (select count(*) from public.admin_users where is_active and role in ('ADMIN', 'INSTRUCTOR')) || ' vinculáveis',
         'OK'
  union all
  select 'TRANSACAO_SOMENTE_LEITURA', current_setting('transaction_read_only'),
         case when current_setting('transaction_read_only') = 'on' then 'OK' else 'ATENCAO' end
)
select check_name, result, status from checks
union all
select 'SESSION_HISTORY_PREFLIGHT_OK', (select count(*) filter (where status = 'FALHOU')::text || ' falha(s), ' || count(*) filter (where status = 'ATENCAO') || ' atenção' from checks),
       case when exists (select 1 from checks where status = 'FALHOU') then 'FALHOU' else 'OK' end;
