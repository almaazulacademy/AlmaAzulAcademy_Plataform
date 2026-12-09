#!/usr/bin/env bash
# Restauração de um backup lógico em um banco NOVO, autorizado e descartável.
#
# Proteção contra restauração acidental na produção — não confia só na URL nem
# no host (o session pooler é compartilhado entre projetos). Antes de escrever,
# o script CONECTA no destino e exige:
#   1. marca de autorização criada à mão no destino, com um código de uso único:
#        create schema restauracao_autorizada;
#        create table restauracao_autorizada.alvo (codigo text not null, criado_em timestamptz default now());
#        insert into restauracao_autorizada.alvo (codigo) values ('<código>');
#      e o mesmo código em RESTORE_TARGET_CODE (ao menos 16 caracteres). A
#      produção nunca tem esse schema.
#   2. na restauração completa: schema public SEM nenhuma tabela e auth.users
#      VAZIO (a produção tem 43 tabelas e usuários);
#   3. a URL não pode conter o identificador do projeto de produção.
# Na seleção (RESTORE_SCOPE=selecao) o destino é um banco descartável que já
# recebeu uma restauração completa: a marca continua obrigatória e as tabelas
# escolhidas precisam estar VAZIAS.
#
# Entradas:
#   BACKUP_DEST, BACKUP_NAME, AGE_IDENTITY_FILE (chave PRIVADA, só na máquina de
#   quem restaura), TARGET_DB_URL, RESTORE_TARGET_CODE,
#   RESTORE_SCOPE ("completo" | "selecao") e RESTORE_TABLES (na seleção).

set -Eeuo pipefail
umask 077
export LC_ALL=C

: "${BACKUP_DEST:?}" "${BACKUP_NAME:?}" "${AGE_IDENTITY_FILE:?}" "${TARGET_DB_URL:?}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
PRODUCTION_REF="obnfszwagiknpjbeccjo"
SCOPE="${RESTORE_SCOPE:-completo}"
WORK="$(mktemp -d)"
STEP="inicio"; RECORDED=""; EXPECTED_SHA=""; T_RESTORE=0
CHECK_DADOS_CONTAGENS="nao_verificado"; CHECK_DADOS_CONTEUDO="nao_verificado"; CHECK_ESTRUTURA="nao_verificado"
CHECK_PERMISSOES="nao_verificado"; CHECK_INTEGRIDADE="nao_verificado"; CHECK_FUNCIONAL="nao_verificado"
# Registro de recuperação (sem dado pessoal). Sai SEMPRE: no sucesso, na falha
# de uma conferência, numa recusa e numa interrupção — a retenção só libera
# exclusões com o mais recente "ok", então uma tentativa que não terminou
# também bloqueia.
emit_record() {
  [ -z "$RECORDED" ] || return 0
  RECORDED=1
  local result="$1"
  local version="${SCRIPTS_VERSION:-$(git -C "$HERE" rev-parse --short=12 HEAD 2>/dev/null || echo desconhecida)}"
  local record
  record=$(printf '{"backupName":"%s","sha256":"%s","testedAt":"%s","result":"%s","stage":"%s","scriptsVersion":"%s","scope":"%s","seconds":%s,"checks":{"dados_contagens":"%s","dados_conteudo":"%s","estrutura":"%s","permissoes":"%s","integridade":"%s","funcional":"%s"}}' \
    "${BACKUP_NAME//[^A-Za-z0-9_-]/}" "$EXPECTED_SHA" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$result" "$STEP" "$version" "$SCOPE" "${T_RESTORE:-0}" \
    "$CHECK_DADOS_CONTAGENS" "$CHECK_DADOS_CONTEUDO" "$CHECK_ESTRUTURA" "$CHECK_PERMISSOES" "$CHECK_INTEGRIDADE" "$CHECK_FUNCIONAL")
  echo "registro_recuperacao=${record}"
  if [ -n "${RECOVERY_RECORD_FILE:-}" ]; then printf '%s\n' "$record" >> "$RECOVERY_RECORD_FILE"; fi
}
on_exit() {
  local code=$?
  if [ -z "$RECORDED" ]; then
    if [ "$code" = "0" ]; then emit_record "ok"; elif [ "$STEP" = "inicio" ] || [ "$STEP" = "destino" ]; then emit_record "recusada"; else emit_record "interrompida"; fi
  fi
  rm -rf "$WORK"
}
trap on_exit EXIT
trap 'exit 130' INT TERM
refuse() { echo "RECUSADO: $2" >&2; emit_record "recusada"; exit "$1"; }

case "$SCOPE" in completo|selecao) ;; *) refuse 2 "RESTORE_SCOPE inválido" ;; esac
case "$TARGET_DB_URL" in *"$PRODUCTION_REF"*) refuse 3 "o destino é o projeto de produção." ;; esac
CODE="${RESTORE_TARGET_CODE:-}"
[ "${#CODE}" -ge 16 ] || refuse 3 "RESTORE_TARGET_CODE ausente ou curto (mínimo 16 caracteres)."
[[ "$CODE" =~ ^[A-Za-z0-9_-]+$ ]] || refuse 3 "RESTORE_TARGET_CODE só aceita letras, números, - e _."

# 1. Identidade do destino, conferida NO destino.
STEP="destino"
STATE="$(psql "$TARGET_DB_URL" -X -q -At -v ON_ERROR_STOP=1 -v code="$CODE" 2> "$WORK/err.destino" <<'SQL' || true
select concat_ws('|',
  coalesce((select count(*) from restauracao_autorizada.alvo where codigo = :'code')::text, '0'),
  (select count(*) from pg_tables where schemaname = 'public'),
  (select case when to_regclass('auth.users') is null then -1 else (select count(*) from auth.users) end));
SQL
)"
[ -n "$STATE" ] || { show_masked_errors "$WORK"; refuse 3 "não foi possível conferir o destino (falta a marca de autorização?)."; }
IFS='|' read -r MARK PUBLIC_TABLES AUTH_USERS <<< "$STATE"
[ "$MARK" = "1" ] || refuse 3 "a marca de autorização do destino não confere com RESTORE_TARGET_CODE."
if [ "$SCOPE" = "completo" ]; then
  [ "$PUBLIC_TABLES" = "0" ] || refuse 3 "o schema public do destino já tem ${PUBLIC_TABLES} tabelas: a restauração completa exige banco novo."
  [ "$AUTH_USERS" = "0" ] || refuse 3 "o destino já tem usuários em auth.users: a restauração completa exige banco novo."
fi

# 2. Manifesto: só backups completos (status ok) são restaurados, e só com a
# impressão digital completa (as 12 categorias, no formato esperado).
STEP="manifesto"
# O nome diz o prefixo: alma-azul-<rótulo>-<data>-<execução> fica em <rótulo>/.
[[ "$BACKUP_NAME" =~ ^alma-azul-(diario|mensal|extraordinario)-[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9_-]+$ ]] \
  || refuse 4 "BACKUP_NAME fora do padrão alma-azul-<rótulo>-<data>-<execução>."
KEY="${BASH_REMATCH[1]}/${BACKUP_NAME}"
get_remote "${KEY}.manifest.json" "$WORK/manifest.json" || refuse 4 "manifesto não encontrado."
node -e 'const m=require(process.argv[1]); process.exit(m.status==="ok" && /^[0-9a-f]{64}$/.test(m.sha256) ? 0 : 1)' "$WORK/manifest.json" \
  || refuse 4 "manifesto sem status ok."
node -e '
  const m = require(process.argv[1]);
  const req = ["funcoes","privilegios","rls","politicas","restricoes","gatilhos","indices","colunas","sequencias","tipos","conteudo","linhas"];
  const c = m.catalogo || {};
  const bad = req.filter((k) => !/^[0-9a-f]{32}\|[0-9]+$/.test(c[k] || ""));
  if (bad.length) { console.error("categorias ausentes ou inválidas: " + bad.join(" ")); process.exit(1); }
' "$WORK/manifest.json" || refuse 4 "manifesto sem a impressão digital completa: a recuperação não pode ser verificada."
EXPECTED_SHA=$(node -e 'console.log(require(process.argv[1]).sha256)' "$WORK/manifest.json")

# 3. Integridade do objeto antes de decifrar.
STEP="integridade_do_objeto"
T0=$(date +%s)
get_remote "${KEY}.dump.age" "$WORK/backup.tar.age" || refuse 5 "objeto não encontrado."
[ "$(sha_of "$WORK/backup.tar.age")" = "$EXPECTED_SHA" ] || refuse 5 "SHA-256 não confere com o manifesto."

# 4. Decifrar (texto em claro só em $WORK, apagado na saída).
age --decrypt --identity "$AGE_IDENTITY_FILE" --output "$WORK/backup.tar" "$WORK/backup.tar.age" 2> "$WORK/err.age" \
  || refuse 6 "não foi possível decifrar (chave errada?)."
tar -C "$WORK" -xf "$WORK/backup.tar" public.dump auxiliar.dump
rm -f "$WORK/backup.tar"

# 5. Restauração.
STEP="restauracao"
on_error() { echo "RESTAURACAO_FALHOU" >&2; show_masked_errors "$WORK"; }
trap on_error ERR
if [ "$SCOPE" = "completo" ]; then
  # public inteiro (sem recriar o schema, que todo projeto já tem) + dados de
  # auth/storage/migrations, numa transação só: ou entra tudo, ou nada.
  pg_restore --list "$WORK/public.dump" | restore_use_list > "$WORK/use.public"
  {
    echo "begin;"
    echo "set local session_replication_role = replica;"   # dados de auth sem gatilhos do Auth
    pg_restore --file - "$WORK/auxiliar.dump"
    echo "set local session_replication_role = origin;"
    # O pg_dump grava as permissões em relação ao padrão do PostgreSQL. No
    # Supabase, os privilégios padrão do postgres em public dariam TRUNCATE,
    # REFERENCES e TRIGGER a anon/authenticated em toda tabela criada (visto na
    # homologação). Volta ao padrão do PostgreSQL antes de criar os objetos; o
    # próprio dump reaplica, no fim, os privilégios padrão exatos da origem.
    cat <<'SQL'
do $$
declare r record; g text;
begin
  for r in select defaclobjtype t, defaclacl from pg_default_acl
            where defaclrole = current_user::regrole and defaclnamespace = 'public'::regnamespace loop
    for g in select distinct case when a.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end
               from aclexplode(r.defaclacl) a where a.grantee <> current_user::regrole loop
      execute format('alter default privileges in schema public revoke all on %s from %s',
        case r.t when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions' when 'T' then 'types' end, g);
    end loop;
    if r.t = 'f' then execute 'alter default privileges in schema public grant execute on functions to public'; end if;
    if r.t = 'T' then execute 'alter default privileges in schema public grant usage on types to public'; end if;
  end loop;
end $$;
SQL
    pg_restore --file - --use-list "$WORK/use.public" "$WORK/public.dump"
    echo "commit;"
  } > "$WORK/restore.sql" 2> "$WORK/err.pg_restore"
  psql "$TARGET_DB_URL" -X -q -v ON_ERROR_STOP=1 -f "$WORK/restore.sql" > /dev/null 2> "$WORK/err.psql"
else
  : "${RESTORE_TABLES:?RESTORE_TABLES obrigatória na seleção}"
  pg_restore --list "$WORK/public.dump" > "$WORK/toc.public"
  pg_restore --list "$WORK/auxiliar.dump" > "$WORK/toc.auxiliar"
  : > "$WORK/use.sel"; : > "$WORK/use.aux"
  for t in $RESTORE_TABLES; do
    [[ "$t" =~ ^[a-z_]+\.[a-z0-9_]+$ ]] || refuse 7 "nome de tabela inválido: $t"
    N=$(psql "$TARGET_DB_URL" -X -q -At -v ON_ERROR_STOP=1 -c "select count(*) from ${t}" 2> "$WORK/err.vazia" || echo erro)
    [ "$N" = "0" ] || refuse 7 "a tabela ${t} do destino não está vazia (ou não existe)."
    if grep -E " TABLE DATA ${t%%.*} ${t#*.} " "$WORK/toc.public" >> "$WORK/use.sel"; then :
    elif grep -E " TABLE DATA ${t%%.*} ${t#*.} " "$WORK/toc.auxiliar" >> "$WORK/use.aux"; then :
    else refuse 7 "tabela ausente do backup: $t"; fi
  done
  {
    echo "begin;"
    [ -s "$WORK/use.sel" ] && pg_restore --file - --use-list "$WORK/use.sel" "$WORK/public.dump"
    [ -s "$WORK/use.aux" ] && pg_restore --file - --use-list "$WORK/use.aux" "$WORK/auxiliar.dump"
    echo "commit;"
  } > "$WORK/restore.sql" 2> "$WORK/err.pg_restore"
  psql "$TARGET_DB_URL" -X -q -v ON_ERROR_STOP=1 -f "$WORK/restore.sql" > /dev/null 2> "$WORK/err.psql"
fi
T_RESTORE=$(( $(date +%s) - T0 ))

# 6. Conferências sem dado pessoal: estrutura e integridade das referências.
psql "$TARGET_DB_URL" -X -q -v ON_ERROR_STOP=1 -At 2> "$WORK/err.conferencia" <<'SQL'
select 'restauracao: funcoes_public=' || (select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public')
  || ' tabelas_public=' || (select count(*) from pg_tables where schemaname='public')
  || ' gatilhos_public=' || (select count(*) from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and not t.tgisinternal)
  || ' politicas_public=' || (select count(*) from pg_policies where schemaname='public')
  || ' sequencias_public=' || (select count(*) from pg_sequences where schemaname='public')
  || ' restricoes_nao_validadas=' || (select count(*) from pg_constraint where not convalidated and connamespace = 'public'::regnamespace);
SQL
trap - ERR

# 7. Conferências (só na restauração completa), cada uma com nome do que
# realmente verifica:
#  - dados_contagens: linhas por tabela iguais às do snapshot;
#  - dados_conteudo: md5 do conteúdo de todas as tabelas igual ao do snapshot;
#  - estrutura / permissoes: impressão digital estrutural e privilégios efetivos;
#  - integridade: restrições validadas e gatilhos apontando para funções;
#  - funcional: fluxos representativos (fronteira do anon, leitura e escrita
#    administrativas da F1 com auditoria), numa transação desfeita.
# A seletiva nunca é "ok": é registrada como "seletiva".
if [ "$SCOPE" = "completo" ]; then
  STEP="conferencia_manifesto"
  psql "$TARGET_DB_URL" -X -q -At -F '|' -v ON_ERROR_STOP=1 -f "$HERE/catalog.sql" > "$WORK/catalog.out" 2> "$WORK/err.catalogo"
  DIVERGE=$(node -e '
    const m = require(process.argv[1]).catalogo;
    const got = Object.fromEntries(require("fs").readFileSync(process.argv[2], "utf8").trim().split("\n").map((l) => { const [c, h, n] = l.split("|"); return [c, h + "|" + n]; }));
    console.log(Object.keys(m).filter((c) => m[c] !== got[c]).join(" "));
  ' "$WORK/manifest.json" "$WORK/catalog.out")
  ok_unless() { for c in "$@"; do case " $DIVERGE " in *" $c "*) echo "falhou"; return ;; esac; done; echo "ok"; }
  CHECK_DADOS_CONTAGENS=$(ok_unless linhas)
  CHECK_DADOS_CONTEUDO=$(ok_unless conteudo)
  CHECK_ESTRUTURA=$(ok_unless funcoes rls politicas restricoes gatilhos indices colunas sequencias tipos)
  CHECK_PERMISSOES=$(ok_unless privilegios)
  STEP="integridade"
  INTEG=$(psql "$TARGET_DB_URL" -X -q -At -v ON_ERROR_STOP=1 2>> "$WORK/err.conferencia" <<'SQL'
select (select count(*) from pg_constraint where not convalidated and connamespace = 'public'::regnamespace)
     + (select count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal and not exists (select 1 from pg_proc p where p.oid = t.tgfoid));
SQL
)
  [ "$INTEG" = "0" ] && CHECK_INTEGRIDADE="ok" || CHECK_INTEGRIDADE="falhou"
  # Depois das comparações: o nextval do teste funcional avança sequências.
  STEP="funcional"
  if psql "$TARGET_DB_URL" -X -q -At -v ON_ERROR_STOP=1 -f "$HERE/functional-check.sql" > "$WORK/funcional.out" 2> "$WORK/err.funcional" \
     && grep -qx 'funcional=ok' "$WORK/funcional.out"; then
    CHECK_FUNCIONAL="ok"
  else
    CHECK_FUNCIONAL="falhou"
    echo "funcional_motivo=$(grep -oE 'FUNCIONAL_[a-z_]+' "$WORK/err.funcional" | head -n1 || echo desconhecido)" >&2
  fi
  echo "conferencia: dados_contagens=${CHECK_DADOS_CONTAGENS} dados_conteudo=${CHECK_DADOS_CONTEUDO} estrutura=${CHECK_ESTRUTURA} permissoes=${CHECK_PERMISSOES} integridade=${CHECK_INTEGRIDADE} funcional=${CHECK_FUNCIONAL} divergentes=${DIVERGE:-nenhuma}"
  STEP="registro"
  for c in "$CHECK_DADOS_CONTAGENS" "$CHECK_DADOS_CONTEUDO" "$CHECK_ESTRUTURA" "$CHECK_PERMISSOES" "$CHECK_INTEGRIDADE" "$CHECK_FUNCIONAL"; do
    if [ "$c" != "ok" ]; then
      emit_record "falhou"
      echo "RECUSADO: o banco restaurado não passou em todas as conferências (${DIVERGE:-ver acima})." >&2
      exit 8
    fi
  done
  emit_record "ok"
else
  STEP="registro"
  emit_record "seletiva"
fi
echo "restauracao: ok escopo=${SCOPE} segundos=${T_RESTORE}"
