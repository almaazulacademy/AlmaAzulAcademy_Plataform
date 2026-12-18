# Funções comuns de backup.sh e restore.sh. Carregado com ".", não executado.

# Diz se o índice de um dump (pg_restore --list) tem os DADOS de schema.tabela.
# Lê os arquivos diretamente: `cat … | grep -q` falha sob pipefail por SIGPIPE
# quando o grep acha cedo e fecha a leitura (falso negativo, visto no CI).
# Uso: toc_has_table public.reservations arquivo1 [arquivo2 …]
toc_has_table() {
  local t="$1"; shift
  [[ "$t" =~ ^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$ ]] || { echo "nome de tabela inválido: $t" >&2; return 2; }
  grep -Fq -- " TABLE DATA ${t%%.*} ${t#*.} " "$@"
}

# Lista de restauração do schema public (lê `pg_restore --list` na entrada):
# tira o próprio schema (todo projeto já tem) e os privilégios padrão do papel
# supabase_admin — a plataforma os cria em todo projeto Supabase e o usuário
# postgres não pode alterá-los ("permission denied to change default
# privileges", visto na homologação em Supabase gerenciado). Os do postgres ficam.
restore_use_list() {
  grep -Ev '^;| SCHEMA - public | COMMENT - SCHEMA public | DEFAULT ACL public DEFAULT PRIVILEGES FOR [A-Z]+ supabase_admin$' || true
}

file_size() { stat -c %s "$1" 2>/dev/null || stat -f %z "$1"; }
sha_of() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# Mascara o que pode identificar pessoas, projeto ou conexão antes de qualquer
# mensagem de ferramenta chegar ao log: URLs de conexão, hosts do Supabase,
# usuários postgres.<ref>, e-mails, valores de chave ("Key (col)=(valor)"),
# linhas de dado (DETAIL/CONTEXT/COPY) e qualquer coisa entre aspas.
mask() {
  sed -E \
    -e 's#postgres(ql)?://[^[:space:]]+#<conexao>#g' \
    -e 's#[A-Za-z0-9._-]+\.(pooler\.)?supabase\.(co|com)#<host>#g' \
    -e 's#postgres\.[a-z0-9]{10,}#<usuario>#g' \
    -e 's#[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}#<email>#g' \
    -e 's#\)=\(.*\)#)=(<valor>)#g' \
    -e 's#"[^"]*"#"<texto>"#g' \
    -e "s#'[^']*'#'<texto>'#g" \
    -e 's#([0-9]{1,3}\.){3}[0-9]{1,3}#<ip>#g' \
    -e '/^(DETAIL|CONTEXT|COPY|LINE [0-9]+|HINT):?/d'
}

# Relata erros das ferramentas SEM reproduzir o texto delas. Máscara por
# expressão regular não é garantia, então o log só recebe mensagens escritas
# aqui: o nome da etapa e uma categoria de um vocabulário fechado. O texto
# original fica só no diretório temporário (umask 077), apagado na saída.
# BACKUP_DEBUG_LOCAL=1 mostra o texto mascarado, e só com destino file://
# (máquina local, dados fictícios); nunca no workflow de produção.
error_category() {
  local f="$1"
  if grep -qiE 'password authentication|no pg_hba|authentication failed' "$f"; then echo "autenticacao_recusada"
  elif grep -qiE 'could not connect|connection refused|could not translate host|timeout expired|server closed the connection|Network is unreachable' "$f"; then echo "conexao_indisponivel"
  elif grep -qiE 'permission denied|must be owner|must be superuser' "$f"; then echo "permissao_negada"
  elif grep -qiE 'invalid snapshot|snapshot .* does not exist|could not import' "$f"; then echo "snapshot_invalido"
  elif grep -qiE 'server version|aborting because of server version mismatch' "$f"; then echo "versao_incompativel"
  elif grep -qiE 'does not exist' "$f"; then echo "objeto_inexistente"
  elif grep -qiE 'already exists|duplicate key' "$f"; then echo "conflito_no_destino"
  elif grep -qiE 'violates|constraint' "$f"; then echo "restricao_violada"
  elif grep -qiE 'no identity matched|incorrect identity|header|decrypt' "$f"; then echo "decifragem_falhou"
  elif grep -qiE 'recipient|parse' "$f"; then echo "chave_publica_invalida"
  elif grep -qiE 'PreconditionFailed|412' "$f"; then echo "objeto_ja_existe"
  elif grep -qiE 'AccessDenied|403|InvalidAccessKeyId|SignatureDoesNotMatch' "$f"; then echo "armazenamento_negou_acesso"
  elif grep -qiE 'No space left' "$f"; then echo "sem_espaco"
  else echo "outro"; fi
}
show_masked_errors() {
  local f
  for f in "$1"/err.*; do
    [ -s "$f" ] || continue
    echo "erro_ferramenta etapa=${f##*/err.} categoria=$(error_category "$f") linhas=$(wc -l < "$f" | tr -d ' ')" >&2
    if [ "${BACKUP_DEBUG_LOCAL:-}" = "1" ] && [ "${BACKUP_DEST#file://}" != "${BACKUP_DEST:-}" ]; then
      head -n 20 "$f" | mask >&2
    fi
  done
}

# Consumo atual do destino em bytes (todos os objetos do bucket, inclusive
# incompletos). Falha — em vez de supor zero — se não conseguir medir.
bucket_usage_bytes() {
  if [ "${BACKUP_TEST_FAULT:-}" = "consumo_indeterminado" ] && [ "${BACKUP_DEST#file://}" != "$BACKUP_DEST" ]; then return 1; fi
  case "$BACKUP_DEST" in
    file://*)
      local d="${BACKUP_DEST#file://}"
      [ -d "$d" ] || { echo 0; return 0; }
      local f; find "$d" -type f | while IFS= read -r f; do file_size "$f"; done | awk '{s+=$1} END{printf "%d\n", s+0}' ;;
    s3://*)
      # Objetos completos + partes de uploads multipart em andamento (que também
      # ocupam espaço até serem concluídos ou abortados). Qualquer falha = indeterminado.
      local out uploads parts key id
      out=$(aws s3api list-objects-v2 --endpoint-url "${S3_ENDPOINT_URL:?}" --bucket "$(s3_bucket)" \
              --query 'Contents[].Size' --output text 2> "$WORK/err.consumo") || return 1
      uploads=$(aws s3api list-multipart-uploads --endpoint-url "$S3_ENDPOINT_URL" --bucket "$(s3_bucket)" \
              --query 'Uploads[].[Key,UploadId]' --output text 2> "$WORK/err.consumo") || return 1
      parts=""
      while IFS=$'\t' read -r key id; do
        [ -n "$key" ] && [ "$key" != "None" ] || continue
        parts+=$'\n'$(aws s3api list-parts --endpoint-url "$S3_ENDPOINT_URL" --bucket "$(s3_bucket)" --key "$key" \
              --upload-id "$id" --query 'Parts[].Size' --output text 2> "$WORK/err.consumo") || return 1
      done <<< "$uploads"
      printf '%s\n%s\n' "$out" "$parts" | tr '\t' '\n' | awk '$1=="None"||$1==""{next} $1!~/^[0-9]+$/{bad=1} {s+=$1} END{if(bad) exit 1; printf "%d\n", s+0}' ;;
    *) return 2 ;;
  esac
}

# Decisão de armazenamento: storage_decision <consumo> <novo> <alerta> <bloqueio>
# -> "ok" | "alerta" | "bloqueio" | "indeterminado". O total considera o novo
# backup; bloqueia só ACIMA do limite. Entrada não numérica é indeterminada.
storage_decision() {
  local cur="$1" new="$2" alert="$3" block="$4"
  for n in "$cur" "$new" "$alert" "$block"; do [[ "$n" =~ ^[0-9]+$ ]] || { echo "indeterminado"; return 0; }; done
  local total=$(( cur + new ))
  if [ "$total" -gt "$block" ]; then echo "bloqueio"
  elif [ "$total" -ge "$alert" ]; then echo "alerta"
  else echo "ok"; fi
}

remote_exists() {
  case "$BACKUP_DEST" in
    file://*) [ -e "${BACKUP_DEST#file://}/$1" ] ;;
    s3://*) aws s3api head-object --endpoint-url "${S3_ENDPOINT_URL:?}" --bucket "$(s3_bucket)" --key "$(s3_key "$1")" >/dev/null 2>&1 ;;
    *) echo "BACKUP_DEST precisa começar com file:// ou s3://" >&2; return 2 ;;
  esac
}
s3_bucket() { local p="${BACKUP_DEST#s3://}"; echo "${p%%/*}"; }
s3_key() { local p="${BACKUP_DEST#s3://}"; local prefix=""; [ "$p" != "${p#*/}" ] && prefix="${p#*/}"; prefix="${prefix%/}"; echo "${prefix:+$prefix/}$1"; }

# Envia SEM sobrescrever: no S3, If-None-Match: * faz o próprio serviço recusar
# se o objeto já existir; no destino local, o arquivo é criado com noclobber.
put_new() {
  case "$BACKUP_DEST" in
    file://*)
      local dest="${BACKUP_DEST#file://}/$2"; local part; part="$(dirname "$dest")/.$(basename "$dest").partial"
      mkdir -p "$(dirname "$dest")"
      [ ! -e "$dest" ] || { echo "objeto já existe no destino" >&2; return 1; }
      cp "$1" "$part" && mv -n "$part" "$dest"
      [ ! -e "$part" ] || { rm -f "$part"; echo "objeto já existe no destino" >&2; return 1; } ;;
    s3://*)
      aws s3api put-object --endpoint-url "${S3_ENDPOINT_URL:?}" --bucket "$(s3_bucket)" --key "$(s3_key "$2")" \
        --body "$1" --if-none-match '*' --checksum-algorithm SHA256 > /dev/null 2> "$WORK/err.envio" ;;
  esac
}
get_remote() {
  case "$BACKUP_DEST" in
    file://*) cp "${BACKUP_DEST#file://}/$1" "$2" ;;
    s3://*) aws s3api get-object --endpoint-url "${S3_ENDPOINT_URL:?}" --bucket "$(s3_bucket)" --key "$(s3_key "$1")" "$2" > /dev/null 2> "$WORK/err.download" ;;
  esac
}
remove_remote() {
  case "$BACKUP_DEST" in
    file://*) rm -f "${BACKUP_DEST#file://}/$1" ;;
    # Com bucket lock a remoção pode ser recusada; o objeto sem manifesto é
    # tratado como incompleto e sai pela retenção depois do prazo.
    s3://*) aws s3api delete-object --endpoint-url "${S3_ENDPOINT_URL:?}" --bucket "$(s3_bucket)" --key "$(s3_key "$1")" > /dev/null 2>&1 ;;
  esac
}
