# Backup e recuperação da plataforma (F3-B)

Estado (18/12/2026): **ATIVO.** Backup diário às 04:17 BRT (no dia 1, cópia
mensal), no repositório privado `almaazulacademy/alma-azul-backups`.

## Resumo de operação

- **Como funciona:** GitHub Actions (repositório privado) lê a produção com a
  role `backup_leitura` (somente leitura), cifra com a chave pública `age` e
  envia ao R2 (`alma-azul-backups`) sem sobrescrever. Retenção pelo bucket
  lock: `diario/` 35 dias, `mensal/` 400, `extraordinario/` 90. Nada é apagado
  pelo GitHub.
- **Guardas:** para se a role tiver job no cron, se o consumo do bucket não
  puder ser medido ou se passar de 8 GB (§6.0). Nada é apagado.
- **Avisos:** falha ou bloqueio → e-mail nativo do GitHub (execução com falha).
  Armazenamento: log `ALERTA_ARMAZENAMENTO` a partir de 5 GB e alerta da
  Cloudflare "R2 Storage usage above 5000000000"; orçamento da conta: alerta
  de US$ 1. Não são teto de cobrança.
- **Pausar:** apagar a variável `BACKUP_PRODUCAO_HABILITADO` do repositório
  privado.
- **Custo previsto:** ~5 MB por backup → menos de 0,5 GB no total, dentro da
  franquia gratuita do R2 (10 GB): **US$ 0/mês**.
- **Homologado em 18/12/2026:** 1º backup real (4,9 MB, exportação 24 s) e
  recuperação num projeto descartável com os 6 critérios `ok` em 414 s; os
  dados reais foram apagados do projeto descartável em seguida.
- **Recuperar:** §7.1. A chave privada fica só com o Rudah (duas cópias).

## 1. Diagnóstico da infraestrutura (09/12/2026, somente leitura)

Feito no SQL Editor de produção dentro de `begin transaction read only` com
`rollback`. Foram consultadas só contagens e tamanhos, sem nenhuma linha de
cliente.

| Item | Valor |
| --- | --- |
| Projeto | `obnfszwagiknpjbeccjo`, plano **Free** (sem backup automático nem PITR) |
| PostgreSQL | 17.6 |
| Banco inteiro | 126 MB |
| `cron` | 83 MB (`cron.job_run_details`: histórico de execução desde 02/08, a cada minuto) |
| `public` | 29 MB, 43 tabelas, todas com RLS; 279 funções (239 `security definer`), 49 gatilhos, 15 políticas, 3 enums, 0 views |
| `auth` | 1,9 MB: 7 usuários, 7 identidades, só o provedor e-mail |
| `storage` | **nenhum bucket e nenhum arquivo** |
| Maiores tabelas | `payment_webhook_log` 14 MB (~36 mil linhas), `payment_events` 7,9 MB (~19 mil), `reservations` 2,6 MB (~1,7 mil), `admin_audit_log` 0,8 MB |
| Extensões | plpgsql, pg_net, pg_stat_statements, uuid-ossp, pgcrypto, supabase_vault, pg_cron |
| Agendamentos no banco | 2 jobs `pg_cron`, a cada minuto (expirar pré-reservas, alertas de última hora) |
| Agendamentos na Vercel | 2 crons (`payment-reconciliation` às 12h20 UTC, `confirmation-emails` às 12h UTC) |
| Vault | 2 segredos (usados pelos jobs) |
| Papéis fora do padrão | `cli_login_postgres` (do Supabase CLI) |
| Registro nativo de migrations | 4 entradas (a última de 26/11). **A maior parte das migrations foi aplicada à mão no SQL Editor e não está registrada lá.** |
| FKs de `public` para `auth.users` | 11: `admin_users` e `profiles` em cascade; reservas, auditoria, convites, stand-by, remarcações e envios com `set null` |
| Reservas por mês | ago 581 · set 537 · out 322 · nov 245 · dez (até 09/12) 48 |

**Volume a proteger:** cerca de 30 MB de dados úteis (`public` + `auth`), que
viram poucos MB comprimidos. O crescimento observado fica abaixo de 15 MB por
mês, quase todo nos logs de webhook de pagamento. O `cron.job_run_details` não
precisa de backup: é histórico técnico que se regenera.

**Consequência:** as migrations do GitHub **não** bastam para reconstruir a
estrutura. Há o schema legado (`profiles`, `is_admin`), gatilhos que só existem
em produção e migrations aplicadas à mão. Por isso o backup exporta a estrutura
real do banco, e não o repositório.

## 2. O que o backup recupera e o que não recupera

| Elemento | Como volta |
| --- | --- |
| Reservas, pagamentos, eventos e logs de webhook, estornos, cupons, check-ins, sessões, experiências, bases, equipe e instrutores, auditoria, Histórico de Experiências | **Dump lógico**: schema `public` inteiro, com estrutura e dados |
| Funções, gatilhos, políticas RLS, grants, enums, sequências | **Dump lógico** (`public`) |
| Usuários e identidades (`auth.users`, `auth.identities`) | **Dump lógico, só os dados.** As senhas vão como hash. Sessões e refresh tokens **não** voltam: todos fazem login de novo |
| Metadados do Storage (`storage.buckets`, `storage.objects`) | Dump lógico. Hoje está vazio |
| **Conteúdo** dos arquivos do Storage | **Não está no dump.** Hoje não existe nenhum arquivo. Se um dia existir, precisa de cópia à parte (S3 do Storage para o bucket de backup) |
| Registro nativo de migrations | Dump lógico (dados) |
| Jobs do `pg_cron` e segredos do Vault | **Procedimento à parte.** O comando dos jobs pode conter segredo e o Vault é cifrado com a chave do projeto. São recriados pelas migrations ou à mão, com segredos novos |
| Configurações de Auth (URLs de redirecionamento, SMTP, modelos de e-mail, provedores) | **Procedimento à parte.** Ficam no painel do Supabase, não no banco: guardar uma cópia escrita (sem segredos) junto do runbook |
| Variáveis da Vercel, chaves do Resend e da InfinitePay | **Fora do escopo do dump.** São reconfiguradas apontando para o projeto novo |
| Papéis personalizados | Não há nenhum (`cli_login_postgres` é do CLI) |

## 3. Arquitetura final

```
Repositório PRIVADO almaazulacademy/alma-azul-backups (GitHub Actions, 04:17 BRT)
  └─ sessão psql: begin repeatable read read only; pg_export_snapshot()  ← fica aberta
       ├─ catalog.sql no MESMO snapshot → impressão digital + contagens (sem dado pessoal)
       ├─ pg_dump 17 --snapshot --schema=public           (estrutura + dados)
       └─ pg_dump 17 --snapshot --data-only auth/storage/migrations
            └─ sessão exportadora ainda viva? → commit
                 └─ conferência do índice (tabelas obrigatórias, tamanho mínimo)
                      └─ age (chave PÚBLICA) → texto em claro apagado
                           └─ R2: <rótulo>/<nome>.dump.age  (If-None-Match:*, SHA-256)
                                └─ baixa de volta, confere SHA-256
                                     └─ <rótulo>/<nome>.manifest.json status:"ok" (último)
                                          └─ sinal de vida para o monitor externo
Dia 1 de cada mês: o mesmo agendamento grava com rótulo "mensal" (prefixo mensal/).

Mac da Alma Azul (manual, mensal): token só leitura → baixa → confere manifesto e
SHA-256 → decifra com a chave privada LOCAL → restaura num Postgres descartável
local → compara com a impressão digital do manifesto → registro de recuperação →
(só então) plano de retenção e exclusão com token próprio → apaga o descartável.
```

- **Ferramenta: `pg_dump` 17, dois dumps sobre o MESMO snapshot.**
  - No `pg_dump`, `--schema` não tem efeito quando há `--table`, e os demais
    objetos deixam de sair. A primeira versão deste PR combinava os dois;
    erro apontado na revisão e corrigido.
  - A sessão exportadora (`pg_export_snapshot()`) fica aberta até os dois dumps
    terminarem; antes do `commit` o script confere que ela continua viva. Se a
    sessão cair antes do segundo dump, o `pg_dump` não consegue importar o
    snapshot e o backup falha (`etapa=exportacao categoria=snapshot_invalido`),
    sem manifesto — há teste disso.
  - **Prova de consistência (CI):** o teste pausa o backup entre os dois dumps,
    confirma na origem um usuário novo em `auth.users` e apaga os objetos do
    Storage, e só então deixa o segundo dump rodar. O backup restaurado tem o
    número de usuários e de objetos **do início**, não o de depois.
  - **Por que não `supabase db dump`:** papéis, schema e dados saem em
    execuções separadas, sem snapshot comum.
- **Conexão:** session pooler, porta 5432, IPv4. O pooler em modo transação
  (6543) não serve. A conexão direta é só IPv6 no Free.
- **Versão:** cliente 17 (PGDG) para servidor 17.6; as versões exatas de
  `pg_dump` e `age` ficam em cada manifesto.

### Automação: GitHub Actions

- Repositório **privado** dedicado (seção 3.1). O principal é público e seus
  logs de Actions também; ele nunca recebe credencial de backup.
- **Custo:** o Free inclui 2.000 minutos/mês em repositório privado; cada
  execução leva 2 a 3 minutos (com a instalação do cliente): cerca de 90
  minutos por mês.
- `.github/workflows/backup-producao.yml` (preparado, desligado):
  - só `workflow_dispatch`; o agendamento diário está comentado;
  - `if: vars.BACKUP_PRODUCAO_HABILITADO == 'true'`;
  - rótulo: o informado no disparo manual; no agendamento, `mensal` no dia 1 e
    `diario` nos demais;
  - `concurrency` sem cancelar a execução em curso; `timeout-minutes: 30`;
    `permissions: contents: read`; `actions/checkout` fixado por SHA;
  - **sem chave privada, sem exclusão, sem retenção** no GitHub;
  - passo final de "sinal de vida" para o monitor (seção 6).

### Armazenamento externo: R2 × B2 (preços consultados em 09/12/2026)

| | Cloudflare R2 | Backblaze B2 |
| --- | --- | --- |
| Gratuito | 10 GB por mês, 1 milhão de operações classe A e 10 milhões classe B | 10 GB |
| Acima disso | US$ 0,015/GB por mês; classe A US$ 4,50/milhão | US$ 6,95/TB por mês |
| Saída de dados | Grátis | Grátis até 3× o volume guardado |
| Proteção contra exclusão | **Bucket locks** por prefixo (bloqueiam exclusão e sobrescrita) | **Object Lock** |
| Credencial restrita | Token por bucket: leitura, ou leitura e escrita | Application key por bucket/prefixo |
| Localização | **Jurisdição UE** (não há região Brasil) | EUA ou UE |
| Exige cartão | Sim, para ativar o R2 | Não no gratuito |

**Recomendação: R2**, bucket privado em jurisdição UE. **Dados pessoais:** os
arquivos ficam no exterior, cifrados com uma chave que só a Alma Azul tem.
Isso reduz, mas não elimina, a avaliação de transferência internacional da
LGPD; registrar a decisão no inventário de tratamento.

**Compatibilidade S3 usada × R2** (documentação oficial; **nada foi testado
contra o R2** — o CI usa destino `file://`):

| Operação | Uso | R2 | Estado |
| --- | --- | --- | --- |
| `PutObject` com `If-None-Match: *` | envio sem sobrescrita | suportado (cabeçalhos condicionais) | confirmar no 1º backup real; se for ignorado, o `head-object` anterior e o bucket lock ainda impedem a sobrescrita |
| `--checksum-algorithm SHA256` | integridade no envio | suportado (SHA-256 entre os algoritmos aceitos) | confirmar no 1º backup real; o script também baixa e confere o SHA-256 |
| `HeadObject`, `GetObject` | conferência e restauração | suportado | — |
| `DeleteObject` | só a limpeza de um envio incompleto da própria execução | suportado; recusado pelo lock dentro do prazo | o incompleto fica e sai pela retenção depois |

### Custo mensal estimado

| Item | Custo |
| --- | --- |
| R2 (≈ 0,2 GB; menos de 2 mil operações/mês) | US$ 0 |
| GitHub Actions privado (≈ 90 de 2.000 minutos) | US$ 0 |
| Monitor externo (plano gratuito, seção 6) | US$ 0 |
| `age`, `pg_dump` | US$ 0 |
| GitHub Pro, **se** a proteção de branch/ambientes no privado for desejada (seção 3.1) | US$ 4 (opcional) |
| **Total** | **US$ 0** (ou US$ 4 com o GitHub Pro) |

**Supabase Pro**, para comparação: US$ 25/mês com 7 dias de backups diários;
PITR ≈ US$ 100/mês por 7 dias. Não protege contra perda da conta e guarda só 7
dias. O backup próprio guarda 30 dias + 12 meses fora do Supabase. **Os dois
se complementam**; o Pro com PITR passa a valer se 24 h de perda ficarem
inaceitáveis.

## 3.1 Repositório privado `almaazulacademy/alma-azul-backups` (não criado)

**Plano do GitHub.** A conta `almaazulacademy` é pessoal. No **GitHub Free**,
repositórios privados **não** têm proteção de branch/rulesets aplicada nem
ambientes (environments) com aprovação e segredos próprios; isso exige o
**GitHub Pro** (US$ 4/mês). Confirmar na criação, em *Settings → Branches* e
*Settings → Environments*.

- **Alternativa segura no Free:** a conta é a **única** com acesso (sem
  colaboradores); segredos de **repositório**; o workflow roda só a partir da
  `main` (checagem `github.ref == 'refs/heads/main'` no job); token de acesso
  pessoal nenhum; 2FA ativo na conta. O risco residual é a própria conta: quem
  a controla já controla tudo, com ou sem proteção de branch.
- **Com o Pro:** ambiente `backup-producao` com segredos próprios, restrito à
  `main` e com aprovação obrigatória em disparos manuais; ruleset na `main`
  (sem push direto, sem force push, sem exclusão).

Passo a passo (na ativação, com aprovação):

1. Criar `almaazulacademy/alma-azul-backups`, **privado**, vazio, sem template.
2. Publicar os scripts aprovados: copiar `scripts/backup/` e o workflow do
   commit aprovado deste repositório; no commit, citar a origem
   (`scripts de <sha>`); conferir com `shasum -a 256 scripts/backup/*` que os
   hashes batem com os do commit de origem (lista no PR).
3. *Settings → Actions → General*: permitir só ações do GitHub (e as fixadas
   por SHA), `GITHUB_TOKEN` só leitura, sem aprovar PRs.
4. Proteção da `main` (Pro) ou a alternativa do Free acima.
5. Segredos: `SUPABASE_BACKUP_DB_URL`, `AGE_RECIPIENT` (pública),
   `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET_PREFIX`, `BACKUP_S3_ACCESS_KEY_ID`,
   `BACKUP_S3_SECRET_ACCESS_KEY`, `BACKUP_HEARTBEAT_URL`. Digitados pelo Rudah
   na tela do GitHub — nunca no chat.
6. Variável `BACKUP_PRODUCAO_HABILITADO=true`.
7. Execução **manual** (`rotulo=extraordinario`) e conferência do manifesto.
8. Primeiro teste de recuperação (seção 7.2).
9. Só então descomentar o agendamento diário (o dia 1 vira mensal sozinho).
10. Monitor externo ligado (seção 6).

Atualizações futuras dos scripts: PR no repositório principal (onde rodam os
testes) → depois de mergeado, cópia por PR no privado com o hash conferido.
Nada de sincronização automática com token entre os dois.

## 3.2 Revisão de segurança

| Ponto | Tratamento | Onde foi provado |
| --- | --- | --- |
| Erros das ferramentas | **Não são reproduzidos.** O log recebe só mensagens escritas pelo script: `BACKUP_FALHOU etapa=…`, `erro_ferramenta etapa=… categoria=…` de um vocabulário fechado (`conexao_indisponivel`, `permissao_negada`, `snapshot_invalido`…) e a contagem de linhas. Máscara por regex não é tratada como garantia; o texto original fica só no temporário | CI: nas 6 falhas e 11 recusas, nenhuma saída contém `ERROR:`, `FATAL`, `pg_dump:`, `psql:`, `age:`, URL, e-mail ou dado fictício |
| Dump em claro | Só em `mktemp -d` com `umask 077`; apagado logo depois de cifrado e de novo no `trap EXIT`; nunca vai para log nem artefato (o workflow não publica artefatos) | CI: o objeto armazenado não começa com `PGDMP` |
| Credenciais em mensagens | Nenhuma mensagem do script interpola URL ou segredo | CI |
| Cifra antes de transferir | `age` com a chave pública antes de qualquer envio | CI |
| Sem sobrescrita | Nome único; `head-object` antes; `If-None-Match: *`; no destino local, `mv -n` | CI (destino local); R2 a confirmar |
| Conferência do objeto | Baixa de volta e confere SHA-256 antes do manifesto | CI: corrupção no envio falha sem manifesto |
| Manifesto por último | Só depois de todas as conferências; sem ele a restauração recusa | CI |
| Interrupção | `trap ERR` remove o que a execução enviou; o que o lock impedir de remover fica sem manifesto e é ignorado pela restauração e pela retenção (que só apaga incompleto depois do prazo do lock) | CI (falhas), R2 a confirmar |
| Privilégio mínimo | Backup só lê, num snapshot `read only`; workflow `contents: read`; tokens R2 separados por função | desenho |
| Restauração em produção | Marca de autorização no próprio destino + destino vazio + URL; não depende do host (o pooler é compartilhado) | CI: 11 recusas |
| Versões | ação por SHA, runner fixo, PG 17 do PGDG, versões no manifesto | desenho |

## 4. Criptografia e chave `age`

- O GitHub conhece só a chave **pública** (`age1…`). A **privada**
  (`AGE-SECRET-KEY-…`) fica exclusivamente com a Alma Azul: nunca no GitHub
  (nem como segredo), no chat, no bucket ou em pasta sincronizada.
- **Perder a chave é perder todos os backups.** Duas cópias independentes:
  1. gerenciador de senhas do Rudah (item seguro, com o conteúdo do arquivo);
  2. impressa (ou pendrive) em lugar físico separado.
- **Rotação:** par novo por ano; a chave antiga continua guardada, porque abre
  as cópias antigas. Credenciais do R2 a cada 6 meses.

### Passo a passo da geração (no Mac, na ativação)

1. Instalar o `age` (seção 7.2, passo único).
2. Numa sessão do Claude Code no Mac: `age-keygen -o ~/AlmaAzulBackup/chave-age.txt`
   com permissão `600`; o comando mostra só a chave **pública**, que vai para o
   segredo `AGE_RECIPIENT`.
3. O Rudah abre o arquivo e copia o conteúdo para o gerenciador de senhas e
   para a cópia física. Ninguém cola a chave no chat.
4. Teste: cifrar e decifrar um arquivo de texto qualquer com o par.

## 5. Retenção

| Prefixo | Quem grava | Bucket lock (mínimo) | Retenção normal |
| --- | --- | --- | --- |
| `diario/` | agendamento, dias 2–31 | 35 dias | 30 cópias |
| `mensal/` | agendamento do dia 1 (objeto próprio) | 400 dias | 12 cópias |
| `extraordinario/` | disparo manual antes de migration ou operação em lote | 90 dias | só o lock |

O manifesto e o arquivo cifrado ficam no **mesmo prefixo**
(`<rótulo>/<nome>.manifest.json` e `.dump.age`), então recebem a mesma
proteção. A "primeira diária do mês" **não** é cópia mensal: só conta como
mensal o que foi gravado em `mensal/` (há teste disso).

`scripts/backup/retention.mjs` **planeja** e não apaga. Falha de modo seguro —
nada sai quando:

- não há registro de recuperação, ou o mais recente é ilegível, sem resultado,
  com resultado desconhecido ou com data no futuro;
- a última recuperação falhou ou qualquer conferência dela (dados, estrutura,
  permissões, integridade, funcional) não deu `ok` — inclusive `nao_verificado`;
- a última tentativa de recuperação foi **recusada ou interrompida** antes das
  conferências (o registro sai em qualquer saída do `restore.sh`);
- o registro não tem a versão dos scripts, ou o SHA-256 não bate com o
  manifesto, ou o backup recuperado não existe mais;
- a última recuperação tem mais de **40 dias** (teste atrasado);
- não há backup ok, ou o mais recente tem mais de **48 horas**.

Quando libera, mantém sempre: a **última cópia comprovadamente recuperável**
(mesmo fora da política), o backup ok mais recente, 30 diárias, 12 mensais e
**tudo o que ainda está dentro do prazo do lock** do seu prefixo. Prefixo
desconhecido ou data ilegível: nunca é planejado para exclusão.

O registro de recuperação é gerado pelo próprio `restore.sh`
(`registro_recuperacao={…}`): nome do backup, SHA-256, data, resultado,
versão dos scripts e o resultado das conferências de dados, estrutura,
permissões, integridade e funcional (seção 6.1). Não é um
booleano digitado à mão.

**Sem regra de ciclo de vida no bucket:** ela apagaria por idade mesmo com os
backups parados. A exclusão é manual, mensal, depois de uma recuperação ok,
com um token que não está no GitHub.

## 6. Integridade e monitoramento

Manifesto (`formato: 3`, gravado por último): início, fim, execução, versões,
tamanhos, SHA-256, contagens do índice, tempos e a **impressão digital do
snapshot** (`catalogo`: 12 categorias `md5|quantidade` — conteúdo de todas as tabelas, funções, privilégios
efetivos, RLS, políticas, restrições, gatilhos, índices, colunas, sequências,
tipos e contagem de linhas por tabela). Nenhum dado pessoal nem segredo.

**Monitoramento sem depender só das notificações do GitHub** (que não avisam
quando um agendamento simplesmente não roda):

| Situação | Como é detectada |
| --- | --- |
| Execução falhou | O job falha → e-mail do GitHub; **e** o sinal de vida não é enviado |
| Execução não aconteceu (agendamento desligado, repositório inativo, GitHub fora) | **Monitor externo do tipo "dead man's switch"** (ex.: Healthchecks.io, plano gratuito): espera um sinal a cada 24 h com tolerância de 2 h e alerta por e-mail quando ele **não** chega |
| Backup incompleto, manifesto ausente, checksum inválido | O sinal de vida só é enviado depois do manifesto ok; qualquer falha antes disso vira ausência de sinal |
| Backup atrasado | Mesmo monitor (sinal ausente por mais de 26 h) |
| Teste mensal de recuperação atrasado | Segundo verificador no mesmo monitor, com período de 35 dias, tocado só pelo teste mensal quando o registro sai `ok` |
| Falha de recuperação | O teste mensal não toca o verificador (alerta por atraso) e a retenção trava sozinha (registro `falhou`) |

O monitor recebe só uma requisição sem conteúdo; não recebe dados. Ele é um
serviço externo a contratar (gratuito) **na ativação**, com aprovação.

### 6.0 Guardas antes do envio (custo e credencial)

O `backup.sh` para — sem enviar e **sem apagar nada** — e o workflow avisa o
monitor na hora (`/fail`) quando:

| Código | Guarda | Quando |
| --- | --- | --- |
| 10 | `GUARDA_CRON` | a credencial `backup_leitura` é dona de algum job no `pg_cron` (ou não deu para conferir). O `pg_read_all_data` dá acesso ao schema `cron`; um job seria persistência indevida |
| 11 | `GUARDA_ARMAZENAMENTO` indeterminado | não foi possível medir o consumo do bucket — objetos completos **e partes de uploads multipart incompletos** (`list-objects-v2`, `list-multipart-uploads`, `list-parts`, todas permitidas à chave de envio). Qualquer falha de comunicação ou permissão para. Nunca supõe zero |
| 12 | `GUARDA_ARMAZENAMENTO` bloqueio | consumo atual já acima de **8 GB** (para antes do snapshot e da exportação) ou consumo **+ o novo backup** passaria de 8 GB |

A partir de **5 GB** o backup segue, mas um segundo monitor
(`BACKUP_STORAGE_ALERT_URL`) recebe `/fail` e avisa por e-mail. O consumo é
medido duas vezes: antes de exportar (não carrega a produção à toa) e depois de
cifrar, com o tamanho real. Execuções simultâneas não disputam o limite porque o
workflow roda uma por vez (`concurrency: backup-producao`).

**Limite honesto:** isso controla só os envios do backup. Não é um teto de
cobrança da conta Cloudflare — para isso há o alerta financeiro da própria
Cloudflare.

### 6.1 O que o registro de recuperação afirma — e o que não afirma

Cada conferência tem o nome exato do que verifica; todas precisam dar `ok`
para o registro ser `ok`:

| Conferência | O que verifica de fato |
| --- | --- |
| `dados_contagens` | Linhas por tabela iguais às do snapshot de origem |
| `dados_conteudo` | md5 do **conteúdo** de todas as tabelas de `public` e das de auth/storage/migrations igual ao do snapshot. No manifesto vai **um único md5** sobre a lista `tabela:md5` — nenhum valor, linha ou hash por tabela. Fuso, formato de data e de números são fixados para o texto das linhas ser o mesmo na origem e no destino |
| `estrutura` | Funções (definição, dono, security definer, search_path), RLS/FORCE, políticas, restrições e validação, gatilhos, índices, colunas, sequências, tipos |
| `permissoes` | Privilégios efetivos de PUBLIC, `anon`, `authenticated`, `service_role` e `postgres` |
| `integridade` | Nenhuma restrição sem validação; todo gatilho aponta para função existente |
| `funcional` | `functional-check.sql`, numa transação **desfeita**: `anon` não lê reservas, equipe, auditoria nem pagamentos; a leitura administrativa da F1 (detalhe de uma turma real) funciona; a escrita administrativa da F1 grava e audita. Nada disso permanece: sem `nextval`, que o rollback não desfaz |

**Não afirma:** que a aplicação web (Next.js), os e-mails, os pagamentos, os
crons ou o Auth do Supabase funcionam — isso só o ensaio num projeto Supabase
descartável mostra (seção 7.3), e esse ensaio tem registro próprio. Uma
restauração **seletiva** é registrada como `seletiva` e nunca conta como teste
de recuperação. Manifesto sem as 12 categorias é recusado antes de restaurar.

## 7. Recuperação de desastre

**Regras de ouro:**

- nunca restaurar sobre a produção. O `restore.sh` não confia na URL nem no
  host (o pooler é compartilhado). Antes de escrever, ele conecta no destino e
  exige:
  1. **marca de autorização no próprio destino** (schema
     `restauracao_autorizada` com um código de 16+ caracteres, de uso único,
     igual a `RESTORE_TARGET_CODE`); a produção nunca tem essa marca;
  2. restauração completa: `public` **sem tabelas** e `auth.users` **vazio** —
     a produção é recusada mesmo se alguém criar a marca nela (há teste);
  3. URL sem o identificador da produção (barreira extra);
  4. seleção: a marca e as tabelas escolhidas **vazias**;
- restaurar sempre num banco ou projeto **novo**;
- um ambiente restaurado não pode ter chaves do Resend, da InfinitePay nem
  `CRON_SECRET` de produção (seção 7.3).

### 7.1 Recuperação integral (perda do banco ou do projeto)

1. Criar um projeto Supabase novo (mesma região, PostgreSQL 17).
2. Ligar as extensões usadas (`pgcrypto`, `uuid-ossp`, `pg_net`, `pg_cron`,
   `pg_stat_statements`, `supabase_vault`).
3. No SQL Editor do **projeto novo** (conferir o nome no topo da tela), criar
   a marca:

   ```sql
   create schema restauracao_autorizada;
   create table restauracao_autorizada.alvo (codigo text not null, criado_em timestamptz default now());
   insert into restauracao_autorizada.alvo (codigo) values ('<código gerado agora>');
   ```

   Criar também a tabela de histórico de migrations com as colunas da
   produção (sem ela, a restauração para sem gravar nada):

   ```sql
   create schema if not exists supabase_migrations;
   create table if not exists supabase_migrations.schema_migrations (
     version text primary key, statements text[], name text,
     created_by text, idempotency_key text unique, rollback text[]);
   ```

4. No Mac, com a chave privada local, rodar o `restore.sh` (o Claude Code
   conduz; ver 7.2). Tudo entra numa transação: ou tudo, ou nada. Ao final,
   a conferência contra o manifesto precisa sair toda `ok`.
5. Recriar o que não está no dump: 2 jobs do `pg_cron`, segredos do Vault,
   configurações de Auth (URLs, SMTP, modelos).
6. `drop schema restauracao_autorizada cascade`.
7. Vercel: variáveis do Supabase para o projeto novo e deploy.
8. **Reconciliação de pagamentos** (até 24 h fora do backup): consultar a
   InfinitePay (painel e `payment_check`) para cada link do período; rodar a
   reconciliação; recriar à mão, com comprovante, reservas pagas ausentes.
9. Avisar a equipe do painel: as sessões de login não voltam.

### 7.2 Teste mensal de recuperação — manual, no Mac

A chave privada nunca sai do controle da Alma Azul; **nenhuma restauração
automática** roda no GitHub.

**Instalação única** (com autorização, numa sessão do Claude Code no Mac; o
Rudah só digita a **senha do Mac** quando o instalador pedir):

- Homebrew (gerenciador de pacotes do macOS);
- `postgresql@17` (servidor e cliente: `pg_dump`, `pg_restore`, `psql`,
  `initdb`) — o servidor só é ligado durante o teste, numa pasta temporária,
  sem aceitar conexões de fora;
- `age`;
- `awscli` (só para baixar do R2 com o token de leitura).

Nada de Docker.

**O que fica com o Rudah:** a chave privada (arquivo no Mac + duas cópias) e
os dois tokens do R2 que **não** vão para o GitHub — o de **leitura** e o de
**exclusão** — guardados no gerenciador de senhas e num arquivo local de
configuração com permissão `600`. Nunca colados no chat.

**Roteiro mensal (≈ 15 minutos; o Claude Code conduz, o Rudah só acompanha):**

1. Identificar o backup ok mais recente (lista do prefixo, só manifestos `ok`).
2. Baixá-lo com o token **só de leitura** para uma pasta temporária.
3. Conferir o manifesto (`status: ok`) e o SHA-256 do arquivo.
4. Decifrar localmente com a chave privada do Mac (o `restore.sh` lê o
   arquivo; o conteúdo da chave não aparece em nenhum log).
5. Criar um banco **descartável local** (`initdb` em pasta temporária, porta
   local), com os papéis do Supabase e a marca de autorização, e restaurar.
6. Conferir contagens, conteúdo, estrutura, permissões, integridade e os fluxos
   representativos (seção 6.1) contra a impressão
   digital do manifesto (automático no `restore.sh`).
7. Guardar o registro de recuperação (só nome, SHA-256, data, resultado,
   versão e conferências) em `~/AlmaAzulBackup/recuperacoes.jsonl` e tocar o
   verificador mensal do monitor.
8. Com o registro ok: gerar o plano de retenção; o Rudah aprova a lista; a
   exclusão usa o token de exclusão. Com qualquer falha: **nada é apagado** e
   o problema vira prioridade.
9. Desligar e apagar o banco descartável e a pasta temporária (o dump em claro
   nunca existe fora dela).

**Teste anual em Supabase gerenciado:** o mesmo roteiro, mas o destino é um
**projeto Supabase descartável** (seção 7.3).

### 7.3 Recuperação num projeto Supabase descartável — o que ainda precisa ser homologado

O ciclo em PostgreSQL 17 isolado é obrigatório e passou, mas **não é garantia
definitiva** de recuperação num Supabase gerenciado. A homologar:

| Ponto | Risco | Como testar |
| --- | --- | --- |
| Permissões do usuário `postgres` | Não é superusuário no Supabase; dono de objetos de `public` ok, mas `auth`/`storage` são de `supabase_auth_admin`/`supabase_storage_admin` | Restaurar e conferir que os `COPY` em `auth`/`storage` passam |
| `session_replication_role = replica` | Exige superusuário ou permissão concedida. O Supabase historicamente concede ao `postgres`, mas **não foi verificado** | Se for negado: carregar `auth`/`storage` antes de `public` sem o `set`, com os gatilhos do Auth desligados por `alter table … disable trigger user` (se o papel permitir) ou aceitando os gatilhos (não há gatilhos de `public` nessas tabelas) |
| Snapshot pelo session pooler | `pg_export_snapshot` + `--snapshot` dependem de conexões ao mesmo servidor; o Supavisor em modo sessão deve permitir | 1º backup real: falha clara em `etapa=exportacao` se não funcionar; alternativa = conexão direta (IPv6 ou add-on IPv4) |
| Extensões gerenciadas | Versões e schema `extensions` podem diferir | Ligar antes; o catálogo `dependencias_externas` lista o que `public` espera |
| Auth e identidades | Colunas de `auth.users` mudam entre versões do GoTrue | Projeto novo da mesma época; conferir login de uma conta de teste |
| Storage | Hoje vazio; conteúdo de arquivos não está no dump | Nada a restaurar hoje |
| Vault | Segredos cifrados com a chave do projeto: não voltam | Recriar à mão, com valores novos |
| `pg_cron` | Jobs não estão no dump de `public` | Recriar os 2 jobs depois de conferir tudo |
| Registro de migrations | Só 4 entradas; a maioria foi aplicada à mão | Volta como dado; não serve de fonte de estrutura |
| Schemas gerenciados | Restaurar estrutura de `auth`/`storage` é bloqueado/indesejado | O backup só traz **dados** deles; a estrutura vem do projeto novo |
| Configurações externas | Auth (URLs, SMTP), Vercel, Resend, InfinitePay | Lista no runbook; aplicar à mão |
| Reconciliação de pagamentos | Até 24 h fora do backup | Seção 7.1, passo 8 |

**Isolamento obrigatório do projeto de teste:** sem SMTP configurado no Auth
(nenhum e-mail sai), sem `RESEND_API_KEY`, sem chaves da InfinitePay, sem
`CRON_SECRET`, jobs do `pg_cron` **não** recriados, nenhuma aplicação da
Vercel apontada para ele. Apagado ao final. Não criado nesta etapa.

### 7.4 Recuperação seletiva e credenciais comprometidas

- **Seletiva:** restaurar o backup inteiro num banco descartável e copiar à mão
  só o necessário, com SQL revisado; ou `RESTORE_SCOPE=selecao
  RESTORE_TABLES="public.x"` para um banco que já tenha a estrutura e a tabela
  vazia.
- **URL do banco vazada:** trocar a senha e atualizar Vercel e segredo.
- **Token do R2 vazado:** revogar e emitir outro; o lock impede apagar as
  cópias protegidas.
- **Chave `age` vazada:** par novo, trocar a pública e tratar as cópias antigas
  como expostas a quem também tiver acesso ao bucket.

## 8. Teste com dados fictícios (CI, PostgreSQL 17 real)

`tests/backup-cycle.test.ts`. Origem com todas as migrations, papéis e
schemas do Supabase simulados, 2 contas, 120 sessões, 3.000 reservas, um
vínculo e uma auditoria gravados pela RPC da F1, Storage e registro de
migrations. Destino **sem nenhuma tabela da aplicação**.

1. Backup completo com manifesto `formato: 3`, objeto cifrado em `diario/`.
2. Restauração integral e comparação com a origem:
   - **dados:** md5 de todas as linhas, tabela a tabela;
   - **estrutura e permissões** (`tests/support/catalog.ts`): definição
     completa, dono, `security definer` e `search_path` das funções;
     privilégios **efetivos** de cada papel e de PUBLIC em funções, tabelas,
     sequências, colunas e schemas; GRANT OPTION; privilégios padrão para
     objetos futuros; donos e permissões dos schemas; RLS e FORCE RLS;
     políticas com papéis e expressões; restrições com validação e adiamento;
     sequências com valor e se já foram usadas; índices; gatilhos e estado;
     colunas; tipos; visões; dependências externas (FKs, padrões, políticas,
     gatilhos);
   - **ACL bruta:** só é aceita diferença comprovada "ACL explícita igual a
     `acldefault()` × NULL", objeto a objeto (36 objetos);
   - **CHECK:** só é aceita diferença em que a releitura da definição pelo
     parser do Postgres (recriada na origem numa transação desfeita) dá
     **exatamente** o texto restaurado, com os mesmos atributos (2 restrições:
     AND aninhado × achatado). A remoção de parênteses não é usada como prova;
   - conferência contra a impressão digital do manifesto e registro de
     recuperação aceito pela retenção;
   - nenhuma referência órfã a `auth.users`; RPCs da F1 funcionando.
3. Consistência do snapshot com gravação concorrente (seção 3).
4. Restauração seletiva da auditoria.
5. Restauração que não confere com o manifesto: sai com erro e registro
   `falhou`, que a retenção recusa.
6. 6 falhas de backup (origem inacessível, tabela ausente, dump pequeno,
   chave inválida, objeto corrompido, sessão do snapshot encerrada), todas
   sem manifesto nem objeto.
7. 11 recusas de restauração, nenhuma escrevendo nada.

Locais (sem PostgreSQL): índice do dump (SIGPIPE), retenção, catálogo e
impressão digital — cada categoria prova que acusa a mudança correspondente.

## 9. Metas de recuperação

- **RPO 24 h** (até ~26 h com a tolerância do monitor).
- **RTO 1–3 h: estimativa.** No CI, a parte técnica levou menos de 2 s com
  dados fictícios de tamanho parecido; o real inclui criar o projeto,
  extensões, Auth, Vercel, cron, Vault e reconciliação, que só se medem no
  primeiro ensaio num projeto descartável.
