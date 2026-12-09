#!/usr/bin/env bash
# Backup lógico da plataforma Alma Azul — exporta, cifra, envia e confere.
#
# Uma execução só conta como bem-sucedida quando TODAS as etapas passam e o
# manifesto com "status": "ok" é gravado no destino. O manifesto é o último
# objeto a ser enviado: um backup sem manifesto é, por definição, incompleto.
#
# Entradas (variáveis de ambiente):
#   SOURCE_DB_URL     conexão Postgres de origem (session pooler em produção).
#   AGE_RECIPIENT     chave PÚBLICA age (age1...). A privada nunca passa por aqui.
#   BACKUP_DEST       file:///caminho  ou  s3://bucket/prefixo
#   S3_ENDPOINT_URL   obrigatório para s3:// (endpoint S3 do R2 ou do B2).
#   AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY  credencial só de escrita/leitura
#                     do prefixo (s3://).
#   BACKUP_LABEL      opcional: "diario" (padrão), "mensal" ou "extraordinario".
#   REQUIRED_TABLES   opcional: lista (espaço) de schema.tabela que precisam ter
#                     dados no dump; padrão em required-tables.txt.
#   MIN_DUMP_BYTES    opcional: tamanho mínimo aceitável do dump (padrão 20000).
#   RUN_ID            opcional: identificador da execução (GITHUB_RUN_ID).
#
# Nada de dado pessoal ou segredo vai para a saída: só nomes de etapa, tamanhos,
# contagens de entradas do índice do dump e somas SHA-256.

set -Eeuo pipefail
umask 077
export LC_ALL=C

: "${SOURCE_DB_URL:?SOURCE_DB_URL não definida}"
: "${AGE_RECIPIENT:?AGE_RECIPIENT não definida}"
: "${BACKUP_DEST:?BACKUP_DEST não definida}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LABEL="${BACKUP_LABEL:-diario}"
MIN_DUMP_BYTES="${MIN_DUMP_BYTES:-20000}"
RUN_ID="${RUN_ID:-${GITHUB_RUN_ID:-local}}"
REQUIRED_TABLES="${REQUIRED_TABLES:-$(grep -v '^#' "$HERE/required-tables.txt" | tr '\n' ' ')}"

case "$LABEL" in diario|mensal|extraordinario) ;; *) echo "BACKUP_LABEL inválido" >&2; exit 2 ;; esac
case "$AGE_RECIPIENT" in age1*) ;; *) echo "AGE_RECIPIENT precisa ser uma chave pública age (age1...)" >&2; exit 2 ;; esac

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
NAME="alma-azul-${LABEL}-${STAMP}"
WORK="$(mktemp -d)"
STEP="inicio"

# O texto em claro só existe dentro de $WORK, que é apagado em qualquer saída.
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT
on_error() {
  echo "BACKUP_FALHOU etapa=${STEP} execucao=${RUN_ID}" >&2
  # Remove o que já tiver sido enviado desta execução: sem manifesto ok, não é backup.
  remove_remote "${NAME}.dump.age" || true
}
trap on_error ERR

log() { echo "[backup] $*"; }
sha() { sha256sum "$1" | cut -d' ' -f1; }
size() { stat -c %s "$1" 2>/dev/null || stat -f %z "$1"; }

put() { # put <arquivo local> <nome remoto>
  case "$BACKUP_DEST" in
    file://*) local dir="${BACKUP_DEST#file://}"; mkdir -p "$dir"; cp "$1" "$dir/$2.partial"; mv "$dir/$2.partial" "$dir/$2" ;;
    s3://*) : "${S3_ENDPOINT_URL:?S3_ENDPOINT_URL não definida}"; aws s3 cp --only-show-errors --endpoint-url "$S3_ENDPOINT_URL" "$1" "${BACKUP_DEST%/}/$2" ;;
    *) echo "BACKUP_DEST precisa começar com file:// ou s3://" >&2; return 2 ;;
  esac
}
get() { # get <nome remoto> <arquivo local>
  case "$BACKUP_DEST" in
    file://*) cp "${BACKUP_DEST#file://}/$1" "$2" ;;
    s3://*) aws s3 cp --only-show-errors --endpoint-url "$S3_ENDPOINT_URL" "${BACKUP_DEST%/}/$1" "$2" ;;
  esac
}
remove_remote() {
  case "$BACKUP_DEST" in
    file://*) rm -f "${BACKUP_DEST#file://}/$1" "${BACKUP_DEST#file://}/$1.partial" ;;
    s3://*) aws s3 rm --only-show-errors --endpoint-url "$S3_ENDPOINT_URL" "${BACKUP_DEST%/}/$1" ;;
  esac
}

# 1. Exportação — UM pg_dump, portanto UM snapshot consistente de tudo.
#    schema public inteiro (estrutura, dados, funções, gatilhos, políticas, grants)
#    + dados de auth/storage/registro de migrations, restaurados seletivamente.
STEP="exportacao"
T0=$(date +%s)
pg_dump --format=custom --compress=9 --no-password \
  --schema=public \
  --table=auth.users --table=auth.identities \
  --table=storage.buckets --table=storage.objects \
  --table=supabase_migrations.schema_migrations \
  --file "$WORK/db.dump" "$SOURCE_DB_URL"
T_EXPORT=$(( $(date +%s) - T0 ))

# 2. Conferência do conteúdo pelo índice do próprio dump (sem ler dados).
STEP="conferencia_do_dump"
pg_restore --list "$WORK/db.dump" > "$WORK/toc.txt"
DUMP_BYTES=$(size "$WORK/db.dump")
if [ "$DUMP_BYTES" -lt "$MIN_DUMP_BYTES" ]; then
  echo "dump pequeno demais: ${DUMP_BYTES} bytes (mínimo ${MIN_DUMP_BYTES})" >&2; false
fi
MISSING=""
for t in $REQUIRED_TABLES; do
  grep -Eq "TABLE DATA ${t%%.*} ${t#*.} " "$WORK/toc.txt" || MISSING="$MISSING $t"
done
if [ -n "$MISSING" ]; then echo "tabelas obrigatórias ausentes do dump:${MISSING}" >&2; false; fi
TOC_ENTRIES=$(grep -cv '^;' "$WORK/toc.txt")
DATA_ENTRIES=$(grep -c ' TABLE DATA ' "$WORK/toc.txt")
FUNCTIONS=$(grep -c ' FUNCTION public ' "$WORK/toc.txt" || true)
TRIGGERS=$(grep -c ' TRIGGER public ' "$WORK/toc.txt" || true)
POLICIES=$(grep -c ' POLICY public ' "$WORK/toc.txt" || true)
PG_DUMP_VERSION=$(pg_dump --version | awk '{print $NF}')

# 3. Criptografia com a chave pública; o texto em claro é apagado em seguida.
STEP="criptografia"
age --encrypt --recipient "$AGE_RECIPIENT" --output "$WORK/db.dump.age" "$WORK/db.dump"
rm -f "$WORK/db.dump"
ENC_BYTES=$(size "$WORK/db.dump.age")
ENC_SHA=$(sha "$WORK/db.dump.age")
AGE_VERSION=$(age --version 2>/dev/null || echo desconhecida)
if [ "${BACKUP_TEST_FAULT:-}" = "corromper_envio" ] && [ "${BACKUP_DEST#file://}" != "$BACKUP_DEST" ]; then
  # Gancho de teste (só com destino local): corrompe a cópia enviada.
  put_orig_fault=1
fi

# 4. Envio e 5. verificação do objeto armazenado (baixa de volta e compara).
STEP="envio"
T1=$(date +%s)
put "$WORK/db.dump.age" "${NAME}.dump.age"
if [ "${put_orig_fault:-0}" = 1 ]; then printf 'x' >> "${BACKUP_DEST#file://}/${NAME}.dump.age"; fi
T_UPLOAD=$(( $(date +%s) - T1 ))
STEP="verificacao_do_objeto"
get "${NAME}.dump.age" "$WORK/check.age"
[ "$(sha "$WORK/check.age")" = "$ENC_SHA" ] || { echo "SHA-256 do objeto armazenado não confere" >&2; false; }

# 6. Manifesto — gravado por último; é o que marca o backup como completo.
STEP="manifesto"
FINISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cat > "$WORK/manifest.json" <<JSON
{
  "formato": 1,
  "status": "ok",
  "nome": "${NAME}",
  "rotulo": "${LABEL}",
  "execucao": "${RUN_ID}",
  "inicio": "${STARTED_AT}",
  "fim": "${FINISHED_AT}",
  "objeto": "${NAME}.dump.age",
  "sha256": "${ENC_SHA}",
  "bytes_cifrado": ${ENC_BYTES},
  "bytes_dump": ${DUMP_BYTES},
  "pg_dump": "${PG_DUMP_VERSION}",
  "age": "${AGE_VERSION}",
  "indice": { "entradas": ${TOC_ENTRIES}, "tabelas_com_dados": ${DATA_ENTRIES}, "funcoes_public": ${FUNCTIONS}, "gatilhos_public": ${TRIGGERS}, "politicas_public": ${POLICIES} },
  "segundos": { "exportacao": ${T_EXPORT}, "envio": ${T_UPLOAD} },
  "etapas": { "exportacao": "ok", "conferencia_do_dump": "ok", "criptografia": "ok", "envio": "ok", "verificacao_do_objeto": "ok" }
}
JSON
put "$WORK/manifest.json" "${NAME}.manifest.json"
trap - ERR
log "ok nome=${NAME} bytes=${ENC_BYTES} sha256=${ENC_SHA} tabelas_com_dados=${DATA_ENTRIES} exportacao=${T_EXPORT}s"
