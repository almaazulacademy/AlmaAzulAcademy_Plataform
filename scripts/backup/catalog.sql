-- Impressão digital estrutural e de volume, SEM nenhum dado de cliente: só
-- nomes de objetos, definições, privilégios e contagens de linhas.
-- Gerada pelo backup.sh dentro do snapshot exportado (vai para o manifesto) e
-- recalculada pelo restore.sh no banco restaurado. As categorias foram
-- escolhidas para não variar com a forma como o pg_restore reescreve objetos
-- equivalentes: privilégios são comparados pelo EFEITO (has_*_privilege), não
-- pela ACL gravada; restrições pelo nome, tipo, tabela e validação (a definição
-- textual pode trocar parênteses; o teste de CI prova essa equivalência).
-- Saída: uma linha "categoria|md5|quantidade" por categoria (12 categorias).
--
-- "conteudo" é a impressão digital do CONTEÚDO de todas as tabelas: md5 de
-- cada tabela (linhas em texto, ordenadas) e, no manifesto, só UM md5 sobre a
-- lista "tabela:md5" — nenhum valor, linha ou hash por tabela sai daqui.
-- O texto das linhas depende de fuso, formato de data e de números: fixados
-- abaixo para que origem (runner, UTC) e destino (Mac) produzam o mesmo texto.
set timezone to 'UTC';
set datestyle to 'ISO, YMD';
set intervalstyle to 'postgres';
set extra_float_digits to 1;
set bytea_output to 'hex';
with
roles as (select oid, rolname from pg_roles where rolname in ('anon', 'authenticated', 'service_role', 'postgres')),
funcoes as (
  select p.oid::regprocedure::text || ' dono=' || pg_get_userbyid(p.proowner) || ' sd=' || p.prosecdef
      || ' cfg=' || coalesce(array_to_string(p.proconfig, ','), '-') || ' ' || md5(pg_get_functiondef(p.oid)) as i
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p')),
privilegios as (
  select p.oid::regprocedure::text || ' ' || r.rolname || ' ' || has_function_privilege(r.oid, p.oid, 'EXECUTE') as i
    from pg_proc p cross join roles r where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p')
  union all
  select p.oid::regprocedure::text || ' PUBLIC ' || exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0)
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p')
  union all
  select c.relname || ' ' || r.rolname || ' ' || priv || '=' ||
         case when c.relkind = 'S' then has_sequence_privilege(r.oid, c.oid, priv) else has_table_privilege(r.oid, c.oid, priv) end
    from pg_class c cross join roles r
    cross join lateral unnest(case when c.relkind = 'S' then array['USAGE','SELECT','UPDATE'] else array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE'] end) priv
   where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m','S')
  union all
  select c.relname || ' PUBLIC ' || coalesce((select string_agg(a.privilege_type, ',' order by a.privilege_type)
           from aclexplode(coalesce(c.relacl, acldefault(case when c.relkind = 'S' then 's' else 'r' end::"char", c.relowner))) a where a.grantee = 0), '-')
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m','S')),
rls as (
  select c.relname || ' ' || c.relrowsecurity || ' ' || c.relforcerowsecurity || ' dono=' || pg_get_userbyid(c.relowner) as i
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p')),
politicas as (
  select tablename || ' ' || policyname || ' ' || permissive || ' ' || array_to_string(roles, ',') || ' ' || cmd
      || ' ' || md5(coalesce(qual, '-') || '|' || coalesce(with_check, '-')) as i
    from pg_policies where schemaname = 'public'),
restricoes as (
  select conrelid::regclass::text || ' ' || conname || ' ' || contype::text || ' ' || convalidated as i
    from pg_constraint where connamespace = 'public'::regnamespace),
gatilhos as (
  select c.relname || ' ' || t.tgname || ' ' || t.tgenabled::text || ' ' || md5(pg_get_triggerdef(t.oid)) as i
    from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal),
indices as (select indexname || ' ' || md5(indexdef) as i from pg_indexes where schemaname = 'public'),
colunas as (
  select table_name || '.' || column_name || ' ' || udt_name || ' ' || is_nullable || ' ' || md5(coalesce(column_default, '-')) as i
    from information_schema.columns where table_schema = 'public'),
sequencias as (
  select sequencename || ' ' || coalesce(last_value::text, 'nunca') as i from pg_sequences where schemaname = 'public'),
tipos as (
  select t.typname || ' ' || coalesce((select string_agg(e.enumlabel, ',' order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid), '') as i
    from pg_type t where t.typnamespace = 'public'::regnamespace and t.typtype in ('e', 'd')),
linhas as (
  select format('%I.%I', schemaname, tablename) || ' ' ||
         (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text as i
    from pg_tables
   where schemaname = 'public'
      or (schemaname, tablename) in (('auth', 'users'), ('auth', 'identities'), ('storage', 'buckets'), ('storage', 'objects'), ('supabase_migrations', 'schema_migrations'))),
conteudo as (
  select format('%I.%I', schemaname, tablename) || ':' ||
         (xpath('/row/h/text()', query_to_xml(format(
           'select md5(coalesce(string_agg(t::text, E''\n'' order by t::text), '''')) as h from %I.%I t', schemaname, tablename), false, true, '')))[1]::text as i
    from pg_tables
   where schemaname = 'public'
      or (schemaname, tablename) in (('auth', 'users'), ('auth', 'identities'), ('storage', 'buckets'), ('storage', 'objects'), ('supabase_migrations', 'schema_migrations')))
select 'funcoes' as c, md5(coalesce(string_agg(i, E'\n' order by i), '')) || '|' || count(*) from funcoes
union all select 'privilegios', md5(coalesce(string_agg(i, E'\n' order by i), '')) || '|' || count(*) from privilegios
union all select 'rls', md5(coalesce(string_agg(i, E'\n' order by i), '')) || '|' || count(*) from rls
union all select 'politicas', md5(coalesce(string_agg(i, E'\n' order by i), '')) || '|' || count(*) from politicas
union all select 'restricoes', md5(coalesce(string_agg(i, E'\n' order by i), '')) || '|' || count(*) from restricoes
union all select 'gatilhos', md5(coalesce(string_agg(i, E'\n' order by i), '')) || '|' || count(*) from gatilhos
union all select 'indices', md5(coalesce(string_agg(i, E'\n' order by i), '')) || '|' || count(*) from indices
union all select 'colunas', md5(coalesce(string_agg(i, E'\n' order by i), '')) || '|' || count(*) from colunas
union all select 'sequencias', md5(coalesce(string_agg(i, E'\n' order by i), '')) || '|' || count(*) from sequencias
union all select 'tipos', md5(coalesce(string_agg(i, E'\n' order by i), '')) || '|' || count(*) from tipos
union all select 'conteudo', md5(coalesce(string_agg(i, E'\n' order by i), '')) || '|' || count(*) from conteudo
union all select 'linhas', md5(coalesce(string_agg(i, E'\n' order by i), '')) || '|' || count(*) from linhas;
