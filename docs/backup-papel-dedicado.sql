-- PROPOSTA (não aplicada): papel dedicado de backup, só leitura.
-- Validado em 09/12 no projeto Supabase descartável: backup completo com este
-- papel gera impressão digital idêntica (12/12 categorias) à do usuário postgres,
-- e a restauração passou nas 6 conferências.
--
-- Rodar no SQL Editor da PRODUÇÃO somente com autorização específica.
-- A senha NÃO vai aqui: depois de criar o papel, definir em
-- Database > Roles (ou `alter role ... password` digitado só pelo titular), e
-- guardar apenas como segredo do GitHub (BACKUP_SOURCE_DB_URL).

create role backup_leitura login bypassrls;          -- sem superuser, createrole, createdb
alter role backup_leitura set default_transaction_read_only = on;
grant pg_read_all_data to backup_leitura;           -- papel nativo do PostgreSQL: SELECT em tudo, nada de escrita

-- Verificação (deve retornar super=false, bypassrls=true, createrole=false, createdb=false, membro=pg_read_all_data):
select rolsuper super, rolbypassrls bypassrls, rolcreaterole createrole, rolcreatedb createdb,
       (select string_agg(b.rolname, ',') from pg_auth_members m join pg_roles b on b.oid = m.roleid where m.member = r.oid) membro
  from pg_roles r where rolname = 'backup_leitura';

-- Reversão (remove o papel; nada mais depende dele):
-- revoke pg_read_all_data from backup_leitura;
-- drop role backup_leitura;
--
-- Riscos e alcance:
-- - BYPASSRLS + pg_read_all_data = leitura de TODOS os dados, inclusive auth.
--   É o mínimo para um backup completo; vazamento da credencial expõe dados,
--   mas não permite alterar nem apagar nada (escrita, DELETE e DDL negados nos testes).
-- - Comparado ao postgres: sem escrita, sem DDL, sem criar papéis, sem
--   alterar privilégios; e a senha administrativa não sai do Supabase.
