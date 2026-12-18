#!/usr/bin/env bash
# Backup lógico da plataforma Alma Azul — exporta, cifra, envia e confere.
#
# Uma execução só conta como bem-sucedida quando TODAS as etapas passam e o
# manifesto com "status": "ok" é gravado no destino. O manifesto é o último
# objeto enviado: um backup sem manifesto é, por definição, incompleto.
#
# Exportação: dois pg_dump que leem o MESMO snapshot transacional, exportado por
# uma sessão que fica aberta até o fim (pg_export_snapshot + --snapshot):
#   1. schema public inteiro: tabelas, dados, funções, sequências, índices,
#      gatilhos, políticas RLS, restrições, tipos e permissões;
#   2. só os DADOS de auth.users, auth.identities, storage.buckets,
#      storage.objects e supabase_migrations.schema_migrations.
# (No pg_dump, --schema não tem efeito quando --table é usado e objetos que não
# são tabelas deixam de sair; por isso são dois dumps, não um.)
#
# Entradas (variáveis de ambiente):
#   SOURCE_DB_URL     conexão Postgres de origem (session pooler em produção).
#   AGE_RECIPIENT     chave PÚBLICA age (age1...). A privada nunca passa por aqui.
#   BACKUP_DEST       file:///caminho  ou  s3://bucket/prefixo
#   S3_ENDPOINT_URL   obrigatório para s3://.
#   AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY  credencial de ENVIO (s3://).
#   BACKUP_LABEL      "diario" (padrão), "mensal" ou "extraordinario".
#   REQUIRED_TABLES   lista (espaço) de schema.tabela obrigatórias no dump.
#   MIN_DUMP_BYTES    tamanho mínimo aceitável do dump principal (padrão 20000).
#   RUN_ID            identificador da execução (GITHUB_RUN_ID).
#   BACKUP_LIMITE_ALERTA_BYTES / BACKUP_LIMITE_BLOQUEIO_BYTES  5 GB / 8 GB.
# Códigos de saída das guardas (nada é enviado nem apagado): 10 job no cron da
# credencial; 11 consumo do destino indeterminado; 12 bloqueio por limite.
#
# Saída: só nomes de etapa, tamanhos, contagens do índice e SHA-256. A saída de
# erro das ferramentas vai para arquivo e só é mostrada depois de mascarada.

set -Eeuo pipefail
umask 077
export LC_ALL=C

: "${SOURCE_DB_URL:?SOURCE_DB_URL não definida}"
: "${AGE_RECIPIENT:?AGE_RECIPIENT não definida}"
: "${BACKUP_DEST:?BACKUP_DEST não definida}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
LABEL="${BACKUP_LABEL:-diario}"
MIN_DUMP_BYTES="${MIN_DUMP_BYTES:-20000}"
RUN_ID="${RUN_ID:-${GITHUB_RUN_ID:-local}}"
REQUIRED_TABLES="${REQUIRED_TABLES:-$(grep -v '^#' "$HERE/required-tables.txt" | tr '\n' ' ')}"
AUX_TABLES="auth.users auth.identities storage.buckets storage.objects supabase_migrations.schema_migrations"

case "$LABEL" in diario|mensal|extraordinario) ;; *) echo "BACKUP_LABEL inválido" >&2; exit 2 ;; esac
case "$AGE_RECIPIENT" in age1*) ;; *) echo "AGE_RECIPIENT precisa ser uma chave pública age (age1...)" >&2; exit 2 ;; esac

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
NAME="alma-azul-${LABEL}-${STAMP}-${RUN_ID}"
# Cada rótulo no seu prefixo (diario/, mensal/, extraordinario/): é por
# prefixo que o bucket lock do R2 fixa o prazo mínimo de retenção.
KEY="${LABEL}/${NAME}"
WORK="$(mktemp -d)"
STEP="inicio"
UPLOADED=""

cleanup() {
  if [ -n "${SNAP_PID:-}" ]; then kill "$SNAP_PID" 2>/dev/null || true; fi
  rm -rf "$WORK"
}
trap cleanup EXIT
on_error() {
  echo "BACKUP_FALHOU etapa=${STEP} execucao=${RUN_ID}" >&2
  show_masked_errors "$WORK"
  # Sem manifesto ok não é backup: retira o que esta execução enviou.
  for obj in $UPLOADED; do remove_remote "$obj" || true; done
}
trap on_error ERR

# 0. Destino: nunca sobrescreve um backup existente.
STEP="destino"
for obj in "${KEY}.dump.age" "${KEY}.manifest.json"; do
  if remote_exists "$obj"; then echo "já existe um objeto com este nome no destino" >&2; false; fi
done

# 0b. Guardas (antes de qualquer carga na origem e de qualquer envio; nada é
# apagado). Saem com código próprio: o workflow avisa o monitor na hora.
#  - cron: a credencial de backup não pode ter job agendado (pg_read_all_data dá
#    acesso ao schema cron; um job seria persistência indevida);
#  - armazenamento: consumo precisa ser mensurável e estar abaixo do bloqueio.
STEP="guarda_cron"
CRON_JOBS=$(psql "$SOURCE_DB_URL" -X -q -At -v ON_ERROR_STOP=1 2> "$WORK/err.guarda_cron" \
  -c "select case when to_regclass('cron.job') is null then 0 else (select count(*) from cron.job where username = current_user) end" || echo erro)
if [ "$CRON_JOBS" != "0" ]; then
  echo "GUARDA_CRON: a credencial de backup tem job agendado no cron (ou não foi possível conferir: ${CRON_JOBS}). Backup interrompido; nada foi enviado." >&2
  show_masked_errors "$WORK"; exit 10
fi
STEP="guarda_armazenamento"
ALERT_BYTES="${BACKUP_LIMITE_ALERTA_BYTES:-5000000000}"    # 5 GB
BLOCK_BYTES="${BACKUP_LIMITE_BLOQUEIO_BYTES:-8000000000}"  # 8 GB
USAGE=$(bucket_usage_bytes || echo indeterminado)
case "$(storage_decision "$USAGE" 0 "$ALERT_BYTES" "$BLOCK_BYTES")" in
  indeterminado) echo "GUARDA_ARMAZENAMENTO: consumo do destino indeterminado. Backup interrompido antes de exportar; nada foi enviado." >&2
                 show_masked_errors "$WORK"; exit 11 ;;
  bloqueio) echo "GUARDA_ARMAZENAMENTO: bloqueado — consumo ${USAGE} B já passa de ${BLOCK_BYTES} B. Interrompido antes do snapshot e da exportação; backups existentes preservados." >&2
            exit 12 ;;
esac
echo "guardas_ok consumo=${USAGE}"

# 1. Snapshot compartilhado: a sessão fica aberta até os dois dumps terminarem.
STEP="snapshot"
mkfifo "$WORK/snap.in"
psql "$SOURCE_DB_URL" -X -q -At -v ON_ERROR_STOP=1 < "$WORK/snap.in" > "$WORK/snap.out" 2> "$WORK/err.snapshot" &
SNAP_PID=$!
exec 7> "$WORK/snap.in"
echo "begin isolation level repeatable read read only; select pg_export_snapshot();" >&7
for _ in $(seq 1 300); do [ -s "$WORK/snap.out" ] && break; kill -0 "$SNAP_PID" 2>/dev/null || break; sleep 0.1; done
SNAPSHOT="$(head -n1 "$WORK/snap.out" 2>/dev/null || true)"
[[ "$SNAPSHOT" =~ ^[0-9A-F-]+$ ]] || { echo "não foi possível exportar o snapshot" >&2; false; }

# 1b. Impressão digital estrutural e contagens de linhas, NO MESMO snapshot
# (nenhum dado de cliente: só definições, privilégios e contagens). Vai para o
# manifesto; a restauração recalcula e compara sem precisar da produção.
STEP="catalogo"
{ echo "begin isolation level repeatable read read only;"; echo "set transaction snapshot '${SNAPSHOT}';"; cat "$HERE/catalog.sql"; echo "commit;"; } \
  | psql "$SOURCE_DB_URL" -X -q -At -F '|' -v ON_ERROR_STOP=1 > "$WORK/catalog.out" 2> "$WORK/err.catalogo"
[ "$(grep -cE '^[a-z]+\|[0-9a-f]{32}\|[0-9]+$' "$WORK/catalog.out")" = "12" ] || { echo "impressão digital estrutural incompleta" >&2; false; }
CATALOG_JSON=$(awk -F'|' 'BEGIN{printf "{"} {printf "%s\"%s\": \"%s|%s\"", (NR>1?", ":""), $1, $2, $3} END{printf "}"}' "$WORK/catalog.out")

# 2. Exportação.
STEP="exportacao"
T0=$(date +%s)
pg_dump --format=custom --compress=9 --no-password --snapshot="$SNAPSHOT" \
  --schema=public --file "$WORK/public.dump" "$SOURCE_DB_URL" 2> "$WORK/err.pg_dump_public"
# Ganchos de teste (só com destino file://, nunca no workflow): pausa entre os
# dois dumps para o teste gravar na origem, ou derruba a sessão exportadora.
if [ "${BACKUP_DEST#file://}" != "$BACKUP_DEST" ]; then
  if [ -n "${BACKUP_TEST_PAUSE:-}" ]; then
    : > "${BACKUP_TEST_PAUSE}.pronto"
    for _ in $(seq 1 600); do [ -e "${BACKUP_TEST_PAUSE}.continuar" ] && break; sleep 0.1; done
  fi
  if [ "${BACKUP_TEST_FAULT:-}" = "encerrar_snapshot" ]; then kill "$SNAP_PID" 2>/dev/null || true; wait "$SNAP_PID" 2>/dev/null || true; fi
fi
AUX_ARGS=()
for t in $AUX_TABLES; do AUX_ARGS+=(--table="$t"); done
pg_dump --format=custom --compress=9 --no-password --snapshot="$SNAPSHOT" \
  --data-only "${AUX_ARGS[@]}" --file "$WORK/auxiliar.dump" "$SOURCE_DB_URL" 2> "$WORK/err.pg_dump_auxiliar"
# A sessão exportadora precisa ter sobrevivido aos dois dumps.
kill -0 "$SNAP_PID" 2>/dev/null || { echo "a sessão do snapshot terminou antes dos dumps" >&2; false; }
echo "commit;" >&7
exec 7>&-
wait "$SNAP_PID" 2>/dev/null || true
SNAP_PID=""
T_EXPORT=$(( $(date +%s) - T0 ))

# 3. Conferência pelo índice dos próprios dumps (sem ler dados).
STEP="conferencia_do_dump"
pg_restore --list "$WORK/public.dump" > "$WORK/toc.public" 2> "$WORK/err.toc"
pg_restore --list "$WORK/auxiliar.dump" > "$WORK/toc.auxiliar" 2>> "$WORK/err.toc"
DUMP_BYTES=$(file_size "$WORK/public.dump")
[ "$DUMP_BYTES" -ge "$MIN_DUMP_BYTES" ] || { echo "dump pequeno demais: ${DUMP_BYTES} bytes (mínimo ${MIN_DUMP_BYTES})" >&2; false; }
MISSING=""
for t in $REQUIRED_TABLES; do
  toc_has_table "$t" "$WORK/toc.public" "$WORK/toc.auxiliar" || MISSING="$MISSING $t"
done
for t in $AUX_TABLES; do toc_has_table "$t" "$WORK/toc.auxiliar" || MISSING="$MISSING $t"; done
[ -z "$MISSING" ] || { echo "tabelas obrigatórias ausentes do dump:${MISSING}" >&2; false; }
count() { grep -c "$1" "$WORK/toc.public" || true; }
TABLES=$(count ' TABLE public ')
DATA_ENTRIES=$(( $(count ' TABLE DATA ') + $(grep -c ' TABLE DATA ' "$WORK/toc.auxiliar" || true) ))
FUNCTIONS=$(count ' FUNCTION public ')
TRIGGERS=$(count ' TRIGGER public ')
POLICIES=$(count ' POLICY public ')
SEQUENCES=$(count ' SEQUENCE public ')
INDEXES=$(count ' INDEX public ')
CONSTRAINTS=$(( $(count ' CONSTRAINT public ') + $(count ' FK CONSTRAINT public ') ))
ACLS=$(count ' ACL public ')
for n in "$TABLES" "$FUNCTIONS"; do [ "$n" -gt 0 ] || { echo "índice sem tabelas ou funções de public" >&2; false; }; done
PG_DUMP_VERSION=$(pg_dump --version | awk '{print $NF}')

# 4. Empacotar e cifrar com a chave pública; o texto em claro é apagado em seguida.
STEP="criptografia"
tar -C "$WORK" -cf "$WORK/backup.tar" public.dump auxiliar.dump
rm -f "$WORK/public.dump" "$WORK/auxiliar.dump"
age --encrypt --recipient "$AGE_RECIPIENT" --output "$WORK/backup.tar.age" "$WORK/backup.tar" 2> "$WORK/err.age"
rm -f "$WORK/backup.tar"
ENC_BYTES=$(file_size "$WORK/backup.tar.age")
ENC_SHA=$(sha_of "$WORK/backup.tar.age")
AGE_VERSION=$(age --version 2>/dev/null || echo desconhecida)

# 4b. Guarda final de armazenamento, medida de novo (outra execução pode ter
# enviado algo) e com o tamanho real deste backup + folga do manifesto.
STEP="guarda_armazenamento"
USAGE=$(bucket_usage_bytes || echo indeterminado)
DECISION=$(storage_decision "$USAGE" $(( ENC_BYTES + 1000000 )) "$ALERT_BYTES" "$BLOCK_BYTES")
case "$DECISION" in
  indeterminado) echo "GUARDA_ARMAZENAMENTO: consumo do destino indeterminado. Envio cancelado; backups existentes preservados." >&2; show_masked_errors "$WORK"; exit 11 ;;
  bloqueio) echo "GUARDA_ARMAZENAMENTO: bloqueado — consumo ${USAGE} B + novo ${ENC_BYTES} B passaria de ${BLOCK_BYTES} B. Envio cancelado; backups existentes preservados." >&2; exit 12 ;;
  alerta) echo "ALERTA_ARMAZENAMENTO consumo=${USAGE} novo=${ENC_BYTES} alerta=${ALERT_BYTES} bloqueio=${BLOCK_BYTES}"
          [ -n "${GITHUB_OUTPUT:-}" ] && echo "alerta_armazenamento=1" >> "$GITHUB_OUTPUT" ;;
esac

# 5. Envio sem sobrescrita e 6. verificação do objeto armazenado.
STEP="envio"
T1=$(date +%s)
put_new "$WORK/backup.tar.age" "${KEY}.dump.age"
UPLOADED="${KEY}.dump.age"
if [ "${BACKUP_TEST_FAULT:-}" = "corromper_envio" ] && [ "${BACKUP_DEST#file://}" != "$BACKUP_DEST" ]; then
  printf 'x' >> "${BACKUP_DEST#file://}/${KEY}.dump.age"   # gancho de teste, só com destino local
fi
T_UPLOAD=$(( $(date +%s) - T1 ))
STEP="verificacao_do_objeto"
get_remote "${KEY}.dump.age" "$WORK/check.age"
[ "$(sha_of "$WORK/check.age")" = "$ENC_SHA" ] || { echo "SHA-256 do objeto armazenado não confere" >&2; false; }

# 7. Manifesto — gravado por último; é o que marca o backup como completo.
STEP="manifesto"
FINISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cat > "$WORK/manifest.json" <<JSON
{
  "formato": 3,
  "status": "ok",
  "nome": "${NAME}",
  "rotulo": "${LABEL}",
  "execucao": "${RUN_ID}",
  "inicio": "${STARTED_AT}",
  "fim": "${FINISHED_AT}",
  "objeto": "${KEY}.dump.age",
  "conteudo": ["public.dump", "auxiliar.dump"],
  "snapshot_compartilhado": true,
  "sha256": "${ENC_SHA}",
  "bytes_cifrado": ${ENC_BYTES},
  "bytes_dump_public": ${DUMP_BYTES},
  "pg_dump": "${PG_DUMP_VERSION}",
  "age": "${AGE_VERSION}",
  "indice": { "tabelas_public": ${TABLES}, "tabelas_com_dados": ${DATA_ENTRIES}, "funcoes": ${FUNCTIONS}, "gatilhos": ${TRIGGERS}, "politicas": ${POLICIES}, "sequencias": ${SEQUENCES}, "indices": ${INDEXES}, "restricoes": ${CONSTRAINTS}, "permissoes": ${ACLS} },
  "catalogo": ${CATALOG_JSON},
  "segundos": { "exportacao": ${T_EXPORT}, "envio": ${T_UPLOAD} },
  "etapas": { "snapshot": "ok", "catalogo": "ok", "exportacao": "ok", "conferencia_do_dump": "ok", "criptografia": "ok", "envio": "ok", "verificacao_do_objeto": "ok" }
}
JSON
put_new "$WORK/manifest.json" "${KEY}.manifest.json"
UPLOADED="$UPLOADED ${KEY}.manifest.json"
trap - ERR
echo "[backup] ok nome=${NAME} bytes=${ENC_BYTES} sha256=${ENC_SHA} tabelas_public=${TABLES} funcoes=${FUNCTIONS} exportacao=${T_EXPORT}s"
