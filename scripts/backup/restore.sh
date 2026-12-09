#!/usr/bin/env bash
# Restauração de um backup lógico em um banco NOVO e vazio.
#
# Nunca restaura sobre a produção: recusa o projeto de produção sempre e
# recusa qualquer outro host do Supabase sem confirmação explícita do host.
#
# Entradas:
#   BACKUP_DEST        mesmo destino usado no backup (file:// ou s3://).
#   BACKUP_NAME        nome do backup (ex.: alma-azul-diario-20261210T060000Z).
#   AGE_IDENTITY_FILE  arquivo com a chave PRIVADA age (só na máquina de quem restaura).
#   TARGET_DB_URL      banco de destino, recém-criado.
#   RESTORE_CONFIRM_HOST  obrigatório quando o destino é um host do Supabase:
#                      precisa repetir exatamente o host do TARGET_DB_URL.
#   RESTORE_SCOPE      "completo" (padrão) ou "selecao" com RESTORE_TABLES="schema.tabela ...":
#                      na seleção, só os DADOS dessas tabelas são restaurados
#                      (para recuperar registros apagados num banco à parte).

set -Eeuo pipefail
umask 077
export LC_ALL=C

: "${BACKUP_DEST:?}" "${BACKUP_NAME:?}" "${AGE_IDENTITY_FILE:?}" "${TARGET_DB_URL:?}"
PRODUCTION_REF="obnfszwagiknpjbeccjo"
SCOPE="${RESTORE_SCOPE:-completo}"

host_of() { node -e 'console.log(new URL(process.argv[1]).hostname)' "$1" 2>/dev/null || python3 -c 'import sys,urllib.parse as u;print(u.urlparse(sys.argv[1]).hostname)' "$1"; }
TARGET_HOST="$(host_of "$TARGET_DB_URL")"
case "$TARGET_DB_URL" in *"$PRODUCTION_REF"*) echo "RECUSADO: o destino é o projeto de produção." >&2; exit 3 ;; esac
case "$TARGET_HOST" in
  *supabase.co|*supabase.com)
    [ "${RESTORE_CONFIRM_HOST:-}" = "$TARGET_HOST" ] || { echo "RECUSADO: destino Supabase exige RESTORE_CONFIRM_HOST igual ao host." >&2; exit 3; } ;;
esac

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
get() {
  case "$BACKUP_DEST" in
    file://*) cp "${BACKUP_DEST#file://}/$1" "$2" ;;
    s3://*) aws s3 cp --only-show-errors --endpoint-url "${S3_ENDPOINT_URL:?}" "${BACKUP_DEST%/}/$1" "$2" ;;
  esac
}

# 1. Manifesto: só backups completos (status ok) são restaurados.
get "${BACKUP_NAME}.manifest.json" "$WORK/manifest.json"
node -e 'const m=require(process.argv[1]); if(m.status!=="ok"){process.exit(1)}' "$WORK/manifest.json" \
  || { echo "RECUSADO: manifesto sem status ok." >&2; exit 4; }
EXPECTED_SHA=$(node -e 'console.log(require(process.argv[1]).sha256)' "$WORK/manifest.json")

# 2. Integridade do objeto antes de decifrar.
T0=$(date +%s)
get "${BACKUP_NAME}.dump.age" "$WORK/db.dump.age"
[ "$(sha256sum "$WORK/db.dump.age" | cut -d' ' -f1)" = "$EXPECTED_SHA" ] || { echo "RECUSADO: SHA-256 não confere com o manifesto." >&2; exit 5; }

# 3. Decifrar (texto em claro só em $WORK).
age --decrypt --identity "$AGE_IDENTITY_FILE" --output "$WORK/db.dump" "$WORK/db.dump.age" || { echo "FALHA: não foi possível decifrar." >&2; exit 6; }

# 4. Lista do que restaurar. O schema public vem inteiro; de auth, storage e do
#    registro de migrations só os DADOS (a estrutura é do próprio Supabase).
pg_restore --list "$WORK/db.dump" > "$WORK/toc.txt"
if [ "$SCOPE" = "selecao" ]; then
  : "${RESTORE_TABLES:?RESTORE_TABLES obrigatória na seleção}"
  : > "$WORK/use.txt"
  for t in $RESTORE_TABLES; do grep -E " TABLE DATA ${t%%.*} ${t#*.} " "$WORK/toc.txt" >> "$WORK/use.txt" || { echo "tabela ausente do backup: $t" >&2; exit 7; }; done
else
  grep -Ev '^;' "$WORK/toc.txt" \
    | grep -Ev ' SCHEMA - public | COMMENT - SCHEMA public ' \
    | awk '/ (auth|storage|supabase_migrations) / && !/ TABLE DATA / {next} {print}' > "$WORK/use.txt"
fi

# 5. Restauração em transação única: ou entra tudo, ou nada.
pg_restore --dbname "$TARGET_DB_URL" --use-list "$WORK/use.txt" \
  --single-transaction --exit-on-error --no-password "$WORK/db.dump"
T_RESTORE=$(( $(date +%s) - T0 ))

# 6. Conferências estruturais sem dado pessoal.
psql "$TARGET_DB_URL" -X -q -v ON_ERROR_STOP=1 -At <<'SQL'
select 'restauracao: funcoes_public=' || (select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public')
  || ' gatilhos_public=' || (select count(*) from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and not t.tgisinternal)
  || ' politicas_public=' || (select count(*) from pg_policies where schemaname='public')
  || ' restricoes_nao_validadas=' || (select count(*) from pg_constraint where not convalidated);
SQL
echo "restauracao: ok escopo=${SCOPE} segundos=${T_RESTORE}"
