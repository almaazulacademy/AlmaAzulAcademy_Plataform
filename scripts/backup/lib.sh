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

# Mostra, mascarada e limitada, a saída de erro das ferramentas guardada em $1/err.*
show_masked_errors() {
  local f
  for f in "$1"/err.*; do
    [ -s "$f" ] || continue
    echo "--- ${f##*/err.} (mascarado) ---" >&2
    head -n 20 "$f" | mask >&2
  done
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
