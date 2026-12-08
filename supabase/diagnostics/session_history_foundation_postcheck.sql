-- HISTÓRICO DE EXPERIÊNCIAS (F1) — POSTCHECK (SOMENTE LEITURA)
-- Rodar DEPOIS de `202612110001_session_history_foundation.sql`, de preferência
-- dentro de uma transação somente leitura:
--   begin transaction read only; <este arquivo>; rollback;
-- Não lê nenhum dado pessoal: só catálogo e contagens.
--
-- Antes de rodar, cole em `preflight` os valores de LINHA_DE_BASE_* que o
-- preflight devolveu. Sem eles, as comparações ficam PENDENTE (não OK).
-- O resultado separa três grupos:
--   NOVO_*        objetos criados pela F1, conferidos um a um com o repositório;
--   EXISTENTE_*   o que já existia, comparado com a linha de base (não pode mudar);
--   INESPERADO_*  qualquer objeto com nome do histórico que o repositório não cria.
-- SESSION_HISTORY_POSTCHECK_OK precisa dar OK.
with preflight(functions, tables, privileges, triggers) as (
  values ('COLE_AQUI_LINHA_DE_BASE_FUNCOES', 'COLE_AQUI_LINHA_DE_BASE_TABELAS',
          'COLE_AQUI_LINHA_DE_BASE_PRIVILEGIOS_E_RLS', 'COLE_AQUI_LINHA_DE_BASE_GATILHOS_E_POLITICAS')
), new_tables(name) as (
  values ('session_instructors'), ('session_operational_records'),
         ('session_operational_snapshots'), ('session_operational_snapshot_items')
), expected(sig, hash, server) as (
  values
    ('public.admin_session_history_detail(uuid,uuid)', '87ca0be772b598afc7b8bc26e0a4de38', true),
    ('public.admin_session_history_eligible_instructors(uuid,text)', '5c17d31cd3beca9738bc585222e26e01', true),
    ('public.admin_session_history_list(uuid,jsonb,integer,integer)', '218e50ef0d5ea6326986e784c04a4f9e', true),
    ('public.admin_session_instructors_batch(uuid,jsonb,boolean,text,uuid)', '3d88d04ae5a55273a36081ff845ddc36', true),
    ('public.admin_session_instructors_set(uuid,uuid,integer,jsonb,text)', 'be7f623cd813c3042d07f0b7dce8b3ce', true),
    ('public.admin_session_notes_update(uuid,uuid,integer,text)', '70ff633ae47fc2bea75c8cfc1da84a6b', true),
    ('public.admin_session_outcome_batch(uuid,jsonb,boolean,uuid)', '296114b839a408567d8fbb3ec49314b6', true),
    ('public.admin_session_outcome_record(uuid,uuid,text,text,integer,text,text)', '51728be7f08fbbbdfe97e0bd55f64f0d', true),
    ('public.session_history_apply_instructors(uuid,uuid,integer,jsonb,text,text,uuid,boolean)', 'fcaecac6578fdde30db434254b450d69', false),
    ('public.session_history_audit(uuid,text,uuid,text,jsonb,integer)', '2dc18b64650ecf7004f33489f0f86369', false),
    ('public.session_history_batch_sessions(jsonb)', 'b64f5c4a6c96ca74d5d23a6700be3dd2', false),
    ('public.session_history_capacity_at_creation(uuid)', '49f2681c6d2cc08191271adaabe23709', false),
    ('public.session_history_evidence(uuid)', 'fc75ebe50fd6aa9cda5aaa0e2bd087e5', false),
    ('public.session_history_instructor_eligible(uuid)', 'f25a83f81f82f6018f1c655976a6f311', false),
    ('public.session_history_json_is_safe(jsonb,integer)', '79564439e8afac41d6b8b80cd15f045b', false),
    ('public.session_history_live_reservations(uuid)', 'f36c5ac3273c97028a20a83ce82c92fd', false),
    ('public.session_history_live_summary(uuid)', 'ecbf921f1e90117e846137fe77687ad2', false),
    ('public.session_history_lock(uuid)', 'b00a22b22307cdf09ed8a2dd1fdf6416', false),
    ('public.session_history_lock_key(uuid)', '6c89c84bb57a9e59f7a1b7650de05e5d', false),
    ('public.session_history_lock_many(uuid[])', '5e06e2697d5def30e75364e5a722b419', false),
    ('public.session_history_lock_rows(uuid[],boolean)', 'f2fb81b8cad11b8f6ccd59f129d3cab7', false),
    ('public.session_history_outcome_preview(uuid,text,text,integer,text,text)', '383be80c16795f73a7a6efff55a00715', false),
    ('public.session_history_parse_instructors(jsonb,boolean)', 'a3b37440caac6a7958c07ef3e982c6d5', false),
    ('public.session_history_record_outcome(uuid,uuid,text,text,integer,text,text,uuid)', '184d47dae06041806c8485aac25eef3c', false),
    ('public.session_history_reject_change()', 'c1f6d1301640e408d7f909b531ba168f', false),
    ('public.session_history_situation(text,text,timestamptz,timestamptz,integer)', '17441089391495af6c6ae8a9f0c4ef9b', false),
    ('public.session_history_text_is_safe(text)', 'd7fa7fc7298dd8709e08972390d71be1', false),
    ('public.session_instructor_evidence_is_valid(jsonb)', '553b39de20394d55006b251f0056ecdf', false),
    ('public.session_instructors_guard_update()', '5cb779e2b154e285c8480baeeb113ebd', false),
    ('public.session_operational_records_guard()', '3b779ed6ee513521b5a45450e86f06eb', false),
    ('public.session_operational_snapshot_totals_check()', '38e02349d7a0cc86c18b5d13c064cfd8', false),
    ('public.session_operational_snapshots_guard_insert()', 'c2ae6162b659d7d998931c499d2feebc', false)
), current_state as (
  select e.sig, e.hash, e.server, p.oid,
         md5(regexp_replace(btrim(p.prosrc, E' \t\r\n'), '\s+', ' ', 'g')) as found,
         exists (select 1 from unnest(p.proconfig) c where c = 'search_path=public') as fixed_path,
         p.prosecdef as definer
  from expected e left join pg_proc p on p.oid = to_regprocedure(e.sig)
), history_functions as (
  select p.oid from pg_proc p
  where p.pronamespace = 'public'::regnamespace
    and (p.proname like 'session\_history\_%' or p.proname like 'admin\_session\_%'
         or p.proname like 'session\_instructor%' or p.proname like 'session\_operational%')
), expected_triggers(table_name, trigger_name) as (
  values ('session_instructors', 'session_instructors_guard_update'), ('session_instructors', 'session_instructors_no_delete'),
         ('session_instructors', 'session_instructors_no_truncate'),
         ('session_operational_records', 'session_operational_records_guard'), ('session_operational_records', 'session_operational_records_no_delete'),
         ('session_operational_records', 'session_operational_records_no_truncate'),
         ('session_operational_snapshots', 'session_operational_snapshots_guard_insert'), ('session_operational_snapshots', 'session_operational_snapshots_immutable'),
         ('session_operational_snapshots', 'session_operational_snapshots_no_truncate'), ('session_operational_snapshots', 'session_operational_snapshots_totals'),
         ('session_operational_snapshot_items', 'session_operational_snapshot_items_immutable'),
         ('session_operational_snapshot_items', 'session_operational_snapshot_items_no_truncate'),
         ('session_operational_snapshot_items', 'session_operational_snapshot_items_totals')
), baseline as (
  select
    (select count(*)::text || ':' || md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc) || ':' || p.prosecdef::text
                                                   || ':' || coalesce(array_to_string(p.proconfig, ','), '') || ':' || coalesce(array_to_string(p.proacl, ','), ''),
                                                   '|' order by p.oid::regprocedure::text))
     from pg_proc p where p.pronamespace = 'public'::regnamespace and p.oid not in (select oid from history_functions)) as functions,
    (select count(distinct c.table_name)::text || ':' || md5(string_agg(c.table_name || '.' || c.column_name || ':' || c.data_type || ':' || c.is_nullable || ':' || coalesce(c.column_default, ''),
                                                                '|' order by c.table_name, c.column_name))
     from information_schema.columns c where c.table_schema = 'public' and c.table_name not in (select name from new_tables)) as tables,
    (select count(*)::text || ':' || md5(string_agg(c.relname || ':' || c.relkind::text || ':' || coalesce(array_to_string(c.relacl, ','), '') || ':' || c.relrowsecurity::text,
                                                    '|' order by c.relname))
     from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'v', 'm', 'S') and c.relname not in (select name from new_tables)) as privileges,
    (select count(*)::text from pg_trigger t join pg_class c on c.oid = t.tgrelid
     where c.relnamespace = 'public'::regnamespace and not t.tgisinternal and c.relname not in (select name from new_tables))
      || ':' || (select md5(coalesce(string_agg(c.relname || '.' || t.tgname || ':' || t.tgenabled::text, '|' order by c.relname, t.tgname), ''))
                 from pg_trigger t join pg_class c on c.oid = t.tgrelid
                 where c.relnamespace = 'public'::regnamespace and not t.tgisinternal and c.relname not in (select name from new_tables))
      || ':' || (select md5(coalesce(string_agg(p.tablename || '.' || p.policyname || ':' || coalesce(p.qual, '') || ':' || coalesce(p.with_check, ''), '|' order by p.tablename, p.policyname), ''))
                 from pg_policies p where p.schemaname = 'public') as triggers
), checks as (
  select 'NOVO_TABELAS_COM_RLS_E_SEM_POLICY' as check_name,
         (select count(*)::text from pg_class c join new_tables t on t.name = c.relname
          where c.relnamespace = 'public'::regnamespace and c.relrowsecurity
            and not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname)) || ' de 4' as result,
         case when (select count(*) from pg_class c join new_tables t on t.name = c.relname
                    where c.relnamespace = 'public'::regnamespace and c.relrowsecurity
                      and not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname)) = 4
              then 'OK' else 'FALHOU' end as status
  union all
  select 'NOVO_TABELAS_SEM_ACESSO_DIRETO',
         (select count(*)::text from pg_class c join new_tables t on t.name = c.relname
            cross join (values ('anon'), ('authenticated'), ('service_role')) r(role)
          where c.relnamespace = 'public'::regnamespace
            and (has_table_privilege(r.role, c.oid, 'select') or has_table_privilege(r.role, c.oid, 'insert')
                 or has_table_privilege(r.role, c.oid, 'update') or has_table_privilege(r.role, c.oid, 'delete')
                 or has_table_privilege(r.role, c.oid, 'truncate'))) || ' acesso(s) direto(s)',
         case when exists (select 1 from pg_class c join new_tables t on t.name = c.relname
                             cross join (values ('anon'), ('authenticated'), ('service_role')) r(role)
                           where c.relnamespace = 'public'::regnamespace
                             and (has_table_privilege(r.role, c.oid, 'select') or has_table_privilege(r.role, c.oid, 'insert')
                                  or has_table_privilege(r.role, c.oid, 'update') or has_table_privilege(r.role, c.oid, 'delete')
                                  or has_table_privilege(r.role, c.oid, 'truncate')))
              then 'FALHOU' else 'OK' end
  union all
  select 'NOVO_TABELAS_VAZIAS',
         (select count(*) from public.session_instructors)::text || ' vínculos, '
           || (select count(*) from public.session_operational_records) || ' registros, '
           || (select count(*) from public.session_operational_snapshots) || ' fotografias, '
           || (select count(*) from public.session_operational_snapshot_items) || ' itens',
         case when (select count(*) from public.session_instructors) + (select count(*) from public.session_operational_records)
                 + (select count(*) from public.session_operational_snapshots) + (select count(*) from public.session_operational_snapshot_items) = 0
              then 'OK' else 'ATENCAO' end
  union all
  select 'NOVO_FUNCOES_COM_A_DEFINICAO_DO_REPOSITORIO',
         (select count(*) filter (where found = hash and fixed_path)::text || ' de 32'
                 || coalesce(' | diferentes: ' || string_agg(regexp_replace(sig, '^public\.|\(.*$', '', 'g') || '=' || coalesce(found, 'AUSENTE'), ', ')
                                                  filter (where found is distinct from hash or not fixed_path), '')
          from current_state),
         case when (select bool_and(found = hash and fixed_path) from current_state) then 'OK' else 'FALHOU' end
  union all
  select 'NOVO_PERMISSOES_DAS_FUNCOES',
         (select count(*) filter (where not has_function_privilege('anon', oid, 'execute') and not has_function_privilege('authenticated', oid, 'execute')
                                    and has_function_privilege('service_role', oid, 'execute') = server and (definer or not server))::text
                 || ' de 32 corretas (8 RPCs só da service role, 24 internas sem acesso)' from current_state where oid is not null),
         case when (select count(*) filter (where not has_function_privilege('anon', oid, 'execute') and not has_function_privilege('authenticated', oid, 'execute')
                                    and has_function_privilege('service_role', oid, 'execute') = server and (definer or not server))
                    from current_state where oid is not null) = 32 then 'OK' else 'FALHOU' end
  union all
  select 'NOVO_GATILHOS',
         (select count(*)::text from expected_triggers e
          where exists (select 1 from pg_trigger t where t.tgrelid = to_regclass('public.' || e.table_name) and t.tgname = e.trigger_name and t.tgenabled = 'O')) || ' de 13 ativos',
         case when (select count(*) from expected_triggers e
                    where exists (select 1 from pg_trigger t where t.tgrelid = to_regclass('public.' || e.table_name) and t.tgname = e.trigger_name and t.tgenabled = 'O')) = 13
              then 'OK' else 'FALHOU' end
  union all
  select 'NOVO_CHAVES_ESTRANGEIRAS_RESTRICT',
         (select count(*)::text from pg_constraint c join new_tables t on c.conrelid = to_regclass('public.' || t.name)
          where c.contype = 'f' and c.confdeltype = 'r') || ' de 12 com ON DELETE RESTRICT',
         case when (select count(*) from pg_constraint c join new_tables t on c.conrelid = to_regclass('public.' || t.name)
                    where c.contype = 'f' and c.confdeltype = 'r') = 12
               and not exists (select 1 from pg_constraint c join new_tables t on c.conrelid = to_regclass('public.' || t.name)
                               where c.contype = 'f' and c.confdeltype <> 'r')
              then 'OK' else 'FALHOU' end
  union all
  select 'NOVO_BARREIRA_DE_DADO_PESSOAL',
         'telefone recusado, data aceita',
         case when not public.session_history_text_is_safe('+55 61 99999-8888')
               and public.session_history_text_is_safe('Remada em 08/12/2026 às 16h30') then 'OK' else 'FALHOU' end
  union all
  select 'INESPERADO_FUNCOES_COM_NOME_DO_HISTORICO',
         (select count(*)::text from history_functions h where h.oid not in (select oid from current_state where oid is not null))
           || coalesce(' | ' || (select string_agg(h.oid::regprocedure::text, ', ') from history_functions h
                                 where h.oid not in (select oid from current_state where oid is not null)), ''),
         case when exists (select 1 from history_functions h where h.oid not in (select oid from current_state where oid is not null))
              then 'FALHOU' else 'OK' end
  union all
  select 'INESPERADO_TABELAS_COM_NOME_DO_HISTORICO',
         (select coalesce(string_agg(c.relname, ', ' order by c.relname), 'nenhuma') from pg_class c
          where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
            and (c.relname like 'session\_history%' or c.relname like 'session\_operational%' or c.relname like 'session\_instructor%')
            and c.relname not in (select name from new_tables)),
         case when exists (select 1 from pg_class c
                           where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
                             and (c.relname like 'session\_history%' or c.relname like 'session\_operational%' or c.relname like 'session\_instructor%')
                             and c.relname not in (select name from new_tables))
              then 'FALHOU' else 'OK' end
  union all
  select 'EXISTENTE_FUNCOES_IGUAIS_AO_PREFLIGHT', (select functions from baseline),
         case when (select functions from preflight) like 'COLE_AQUI%' then 'PENDENTE'
              when (select functions from preflight) = (select functions from baseline) then 'OK' else 'FALHOU' end
  union all
  select 'EXISTENTE_TABELAS_IGUAIS_AO_PREFLIGHT', (select tables from baseline),
         case when (select tables from preflight) like 'COLE_AQUI%' then 'PENDENTE'
              when (select tables from preflight) = (select tables from baseline) then 'OK' else 'FALHOU' end
  union all
  select 'EXISTENTE_PRIVILEGIOS_E_RLS_IGUAIS_AO_PREFLIGHT', (select privileges from baseline),
         case when (select privileges from preflight) like 'COLE_AQUI%' then 'PENDENTE'
              when (select privileges from preflight) = (select privileges from baseline) then 'OK' else 'FALHOU' end
  union all
  select 'EXISTENTE_GATILHOS_E_POLITICAS_IGUAIS_AO_PREFLIGHT', (select triggers from baseline),
         case when (select triggers from preflight) like 'COLE_AQUI%' then 'PENDENTE'
              when (select triggers from preflight) = (select triggers from baseline) then 'OK' else 'FALHOU' end
  union all
  select 'TRANSACAO_SOMENTE_LEITURA', current_setting('transaction_read_only'),
         case when current_setting('transaction_read_only') = 'on' then 'OK' else 'ATENCAO' end
)
select check_name, result, status from checks
union all
select 'SESSION_HISTORY_POSTCHECK_OK',
       (select count(*) filter (where status = 'FALHOU')::text || ' falha(s), ' || count(*) filter (where status = 'PENDENTE') || ' pendente(s), '
               || count(*) filter (where status = 'ATENCAO') || ' atenção' from checks),
       case when exists (select 1 from checks where status in ('FALHOU', 'PENDENTE')) then 'FALHOU' else 'OK' end;
