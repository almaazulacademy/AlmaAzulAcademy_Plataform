# Backup e recuperação da plataforma (F3-B)

Estado: **preparado e testado só com dados fictícios. Nada está ligado em
produção.** Não há segredo configurado, bucket criado, exportação real nem
agendamento ativo.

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

## 3. Arquitetura recomendada

```
GitHub Actions (repositório privado dedicado, 1x/dia 04:17 BRT)
  └─ pg_dump 17 → session pooler do Supabase (IPv4), UM snapshot consistente
       └─ conferência do índice (tabelas obrigatórias, tamanho mínimo)
            └─ age (chave PÚBLICA) → texto em claro apagado
                 └─ envio S3 → Cloudflare R2 (bucket privado, jurisdição UE, bucket lock 35 dias)
                      └─ baixa de volta e confere SHA-256
                           └─ manifesto status:"ok" (o último objeto enviado)
Mensal: restauração automática num Postgres descartável do runner → compara contagens
```

- **Ferramenta: `pg_dump` 17 direto, em dois dumps sobre o MESMO snapshot.**
  - **Por que dois dumps:** no `pg_dump`, `--schema` não tem efeito quando
    `--table` é usado, e objetos que não são tabelas deixam de ser exportados.
    A primeira versão deste PR combinava os dois e, por isso, teria exportado
    só as tabelas listadas, sem funções, gatilhos e políticas. Erro apontado na
    revisão e corrigido.
  - **Como fica:**
    1. uma sessão `psql` abre `begin isolation level repeatable read read only`
       e chama `pg_export_snapshot()`, ficando aberta até o fim;
    2. `pg_dump --snapshot=<id> --schema=public` exporta tudo de `public`:
       tabelas, dados, funções, sequências e seus valores, índices, gatilhos,
       políticas RLS, restrições, tipos, donos e permissões;
    3. `pg_dump --snapshot=<id> --data-only --table=…` exporta só os dados de
       `auth.users`, `auth.identities`, `storage.buckets`, `storage.objects` e
       `supabase_migrations.schema_migrations`;
    4. a sessão faz `commit`.

    Os dois arquivos enxergam exatamente o mesmo instante: uma reserva e o
    usuário que ela referencia não podem divergir.
  - **Por que não `supabase db dump`:** ele gera papéis, schema e dados em
    execuções separadas, sem snapshot comum. O alerta do Supabase sobre o
    `pg_dump` cru trazer internos da plataforma não se aplica: de
    `auth`/`storage` só saem dados, e a estrutura vem do próprio projeto novo.
  - **A confirmar no primeiro backup real:** importar o snapshot através do
    session pooler. O Supavisor em modo sessão entrega uma conexão dedicada e o
    snapshot é do mesmo servidor, então deve funcionar. Se não funcionar, o
    script falha na etapa `exportacao`, sem manifesto, e a alternativa é a
    conexão direta (exige IPv6 no runner ou o add-on de IPv4).
- **Conexão:** o session pooler na porta 5432 (IPv4) funciona a partir do
  GitHub Actions sem o add-on de IPv4. A conexão direta é só IPv6 no Free. O
  pooler em modo transação (6543) **não** serve para `pg_dump`.
- **Versão:** cliente 17 para servidor 17.6. O `pg_dump` exige versão do
  cliente igual ou maior que a do servidor; o workflow instala o 17 do PGDG.
- **Consistência:** `pg_dump` exporta tudo numa transação `repeatable read`,
  então reserva e pagamento saem do mesmo instante.

### Automação: GitHub Actions

- **Custo:** em repositório público, os runners padrão são gratuitos e
  ilimitados. Em repositório privado, o plano Free inclui 2.000 minutos por mês;
  uma execução leva cerca de 2 a 3 minutos (com a instalação do cliente), o que
  dá uns 90 minutos por mês mais a restauração mensal. Cabe com folga.
- **Risco a resolver:** este repositório é **público**, e logs de Actions de
  repositório público são públicos. O script não imprime dado nem segredo
  (há teste que confere isso), mas a recomendação é rodar o backup num
  **repositório privado dedicado** que só contenha `scripts/backup` e o workflow.
- **Agendamentos em repositório público são desligados após 60 dias sem
  atividade.** Mais um motivo para o repositório privado e para o alerta de
  "backup atrasado".
- Já preparado em `.github/workflows/backup-producao.yml`:
  - só `workflow_dispatch`, com o agendamento comentado;
  - `if: vars.BACKUP_PRODUCAO_HABILITADO == 'true'`;
  - ambiente `backup-producao` com aprovação;
  - `concurrency` sem cancelar a execução em curso;
  - `timeout-minutes: 30` e `permissions: contents: read`.

### Armazenamento externo: R2 × B2 (preços consultados em 09/12/2026)

| | Cloudflare R2 | Backblaze B2 |
| --- | --- | --- |
| Gratuito | 10 GB por mês, 1 milhão de operações classe A e 10 milhões classe B | 10 GB |
| Acima disso | US$ 0,015/GB por mês; classe A US$ 4,50/milhão | US$ 6,95/TB por mês |
| Saída de dados | Grátis | Grátis até 3× o volume guardado |
| Proteção contra exclusão | **Bucket locks** (retenção por prefixo; bloqueia exclusão, sobrescrita e o próprio ciclo de vida) | **Object Lock** (sem custo extra) |
| Credencial restrita | Token de API por bucket, leitura e escrita | Application key por bucket, inclusive por prefixo |
| Localização | **Jurisdição UE** (a única opção de residência; não há região Brasil) | Regiões nos EUA ou na UE |
| Exige cartão | Sim, para ativar o R2 | Não no gratuito |

**Volume real:** 42 cópias (30 diárias + 12 mensais) de cerca de 5 MB cifrados
dão uns 210 MB. **Os dois ficam no gratuito.**

**Recomendação: Cloudflare R2**, com bucket privado em jurisdição UE e bucket
lock de 35 dias no prefixo `diario/` e de 400 dias em `mensal/` (ver 7.1). Motivos:

- a saída de dados é sempre grátis, o que conta para a restauração mensal;
- o bucket lock impede que até uma credencial vazada apague as cópias recentes;
- tem API S3 padrão.

O B2 é a alternativa equivalente se não houver cartão disponível.

**Dados pessoais:** os arquivos ficam no exterior, mas **cifrados com uma chave
que só a Alma Azul tem**: o provedor guarda bytes ilegíveis. Isso reduz, mas
não elimina, a avaliação de transferência internacional da LGPD. Vale
registrar a decisão no inventário de tratamento.

### Custo mensal estimado

| Item | Custo |
| --- | --- |
| R2 (cerca de 0,2 GB, menos de 2 mil operações por mês) | US$ 0 |
| GitHub Actions (repositório privado, cerca de 120 minutos de 2.000) | US$ 0 |
| `age`, `pg_dump` | US$ 0 |
| **Total** | **US$ 0** enquanto o volume ficar abaixo de 10 GB |

**Supabase Pro**, para comparação:

- US$ 25 por mês com 7 dias de backups diários;
- PITR é um add-on de cerca de US$ 100 por mês por 7 dias de janela.

O Pro não protege contra perda da conta ou do projeto e guarda só 7 dias. O
backup próprio fica fora do Supabase, guarda 30 dias mais 12 meses e custa
zero, mas exige manutenção e teste. **Os dois se complementam.** Se o volume
de pagamentos crescer a ponto de 24 horas de perda ser inaceitável, o Pro com
PITR passa a fazer sentido.

## 3.1 Repositório privado dedicado (aprovado como direção; ainda não criado)

O repositório principal continua público e **nunca** recebe credencial de
produção. O backup real roda num repositório **privado** à parte:

- **Nome sugerido:** `almaazulacademy/alma-azul-backups`, privado.
- **Conteúdo:** só `scripts/backup/` e `required-tables.txt`, o workflow
  (`backup-producao.yml`, mais o de verificação de atraso e o de restauração
  mensal), `README` e o runbook (`docs/backup.md`). Sem código da aplicação.
- **Publicação dos scripts:** o repositório principal continua sendo a fonte e
  os testes rodam no CI dele. A cópia para o privado é feita por PR no privado,
  com a mensagem citando o commit de origem (`scripts de a1b2c3d`) e
  `sha256sum` dos arquivos conferido contra o commit. Nada de sincronização
  automática com token entre os repositórios.
- **Permissões:**
  - só a conta `almaazulacademy` como administradora;
  - branch `main` protegida (PR obrigatório, sem push direto, sem force push);
  - Actions permitidas só para ações do GitHub fixadas por SHA;
  - `GITHUB_TOKEN` só leitura.
- **Segredos:** só no ambiente `backup-producao` do repositório privado, com
  aprovação obrigatória para execuções manuais e restrito à branch `main`.
- **Execuções:** agendada diária; manual (`workflow_dispatch`) para o backup
  extraordinário; verificação de atraso diária; restauração mensal num
  Postgres descartável do runner.
- **Logs:** privados, retidos por 90 dias (padrão), sem dados nem segredos
  (a saída das ferramentas é mascarada).

## 3.2 Revisão de segurança dos scripts

| Ponto | Tratamento |
| --- | --- |
| Saída de erro do `pg_dump`, `pg_restore`, `psql` e AWS CLI | Vai para arquivos dentro do diretório temporário. Na falha, só as 20 primeiras linhas de cada um são mostradas, depois de **mascaradas**: URLs de conexão, hosts do Supabase, `postgres.<ref>`, e-mails, IPs, qualquer texto entre aspas, valores de chave (`Key (x)=(…)`) e linhas DETAIL/CONTEXT/COPY são removidos. O teste confere que nenhum dado fictício, e-mail ou URL aparece em nenhuma saída, inclusive nas falhas |
| Arquivos temporários em claro | `mktemp -d` com `umask 077` (só o dono lê). O dump é apagado logo depois de cifrado e o diretório é removido em qualquer saída (`trap EXIT`). O runner do GitHub é descartado ao fim do job |
| Privilégios mínimos | O backup só lê, num snapshot `read only`. O workflow tem `contents: read`. A credencial do bucket de envio é restrita ao bucket (R2: *Object Read & Write* só nele) |
| Proteção dos backups válidos | **Bucket lock** do R2 de 35 dias no prefixo dos diários e de 400 dias no dos mensais: nenhuma credencial, nem a de envio vazada, consegue apagar ou sobrescrever dentro do prazo |
| Envio × exclusão | No R2 o token de escrita também pode apagar, e é o bucket lock que impede. A **retenção** não usa a credencial de envio: roda num job separado, com outra credencial, em `--dry-run` até a aprovação, e só apaga o que `retention.mjs` liberar e o lock permitir |
| Sobrescrita | Nome único (`rotulo-data-hora-execução`). O script confere que nada existe com esse nome e envia com `If-None-Match: *`, então o próprio serviço recusa se o objeto já existir |
| Manifesto e checksums | O objeto é baixado de volta e o SHA-256 conferido antes do manifesto. A restauração recusa manifesto sem `status: ok` ou com SHA-256 inválido e confere o SHA-256 antes de decifrar |
| Versões | `actions/checkout` fixado por SHA (v4.2.2), runner `ubuntu-24.04` fixo, cliente PostgreSQL major 17 do repositório oficial (PGDG) e `age` do Ubuntu. As versões exatas de `pg_dump` e `age` ficam em cada manifesto |
| Restauração acidental em produção | Marca de autorização com código no próprio destino, mais destino vazio, mais URL (ver seção 7). Não depende do host |

## 4. Criptografia e segredos

- **`age` com chave pública.** O workflow conhece só a chave pública
  (`age1…`). A privada (`AGE-SECRET-KEY-…`) é gerada pelo Rudah no próprio
  computador e **nunca** vai para o GitHub, para o chat ou para o bucket.
- Guarda da chave privada, em duas cópias independentes:
  1. no gerenciador de senhas do Rudah;
  2. impressa ou em pendrive, num lugar físico separado.

  Sem ela, nenhum backup se abre. **Perder a chave é perder todos os backups.**
- **Separação:** quem envia (credencial S3 só de escrita e leitura do bucket)
  não consegue decifrar; quem decifra (chave privada) não tem a credencial
  de envio.
- **Segredos do workflow,** só no ambiente `backup-producao`:
  - URL do session pooler, com uma senha de banco **exclusiva para backup** se
    possível. No Free, é a senha do `postgres`: rotacioná-la exige atualizar a
    Vercel também, por isso registrar a data da última troca;
  - credencial do bucket;
  - chave pública.
- **Rotação:**
  - credencial do bucket a cada 6 meses ou ao menor sinal de vazamento;
  - chave `age` nova por ano. As cópias antigas continuam abríveis com a chave
    antiga, que também deve ser guardada;
  - senha do banco conforme a política geral.
- **Nada em log:**
  - sem `set -x`;
  - a saída tem só nome, tamanho, SHA-256 e contagens;
  - um teste confere que nem os dados fictícios nem a URL aparecem.

  O texto em claro só existe em `mktemp -d` com `umask 077` e é apagado logo
  depois de cifrado, e de novo no `trap` de saída.

## 5. Retenção

- 30 cópias diárias, mais a primeira cópia de cada mês nos últimos 12 meses.
- Backup extraordinário (`rotulo=extraordinario`) antes de toda migration ou
  operação em lote.
- `scripts/backup/retention.mjs` decide o que **pode** sair e nunca apaga:
  - o backup ok mais recente;
  - nada, se o último ok tiver mais de 48 horas;
  - nada, se o último teste de restauração falhou;
  - nada, se não houver nenhum backup ok.

  Objetos sem manifesto ok só saem depois de 2 dias. A exclusão real só
  acontece depois dessa checagem, e o bucket lock impede excluir qualquer
  coisa com menos de 35 dias.
- **Custo da política:** cerca de 210 MB, dentro do gratuito.

## 6. Integridade e monitoramento

Cada execução grava `<nome>.manifest.json` **por último**. O manifesto traz:

- data e hora de início e de fim, e o id da execução;
- as versões de `pg_dump` e `age`;
- o tamanho do dump e o do arquivo cifrado;
- o SHA-256 do objeto cifrado;
- a contagem de entradas do índice (tabelas com dados, funções, gatilhos,
  políticas);
- os tempos e o resultado de cada etapa.

Não traz nenhum dado pessoal nem segredo.

| Alerta | Como dispara |
| --- | --- |
| Falha de exportação, criptografia ou envio | O job falha (`set -Eeuo pipefail`) e o GitHub manda e-mail ao dono do repositório; a saída diz `BACKUP_FALHOU etapa=…` |
| Arquivo vazio ou incompleto | Tamanho mínimo, tabelas obrigatórias no índice (`required-tables.txt`) e SHA-256 do objeto baixado de volta; sem isso não há manifesto |
| Backup atrasado | Workflow de verificação diária (a fazer na ativação): falha se o manifesto ok mais recente tiver mais de 26 horas |
| Falha no teste de recuperação | O workflow mensal de restauração falha e trava a retenção (`lastRestoreTestOk=false`) |
| Crescimento inesperado | Na ativação: comparar `bytes_dump` com a mediana dos 7 anteriores e alertar acima de 2× ou abaixo de 0,5× |

## 7. Recuperação de desastre

**Regras de ouro:**

- nunca restaurar sobre a produção. O `restore.sh` **não confia na URL nem no
  host**, porque o session pooler é o mesmo para vários projetos. Antes de
  escrever qualquer coisa, ele conecta no destino e exige:
  1. **marca de autorização no próprio destino:** o schema
     `restauracao_autorizada`, com uma linha cujo código (16 ou mais
     caracteres, de uso único) é igual a `RESTORE_TARGET_CODE`. Quem cria a
     marca é a pessoa que acabou de criar o banco novo. A produção nunca tem
     essa marca;
  2. na restauração completa, `public` **sem nenhuma tabela** e `auth.users`
     **vazio**. A produção tem 43 tabelas e usuários, então é recusada mesmo
     que alguém crie a marca nela por engano (há teste disso);
  3. URL sem o identificador do projeto de produção (barreira extra, não a
     principal);
  4. na restauração seletiva, a marca e as tabelas escolhidas **vazias**;
- restaurar sempre num projeto ou banco **novo**;
- uma aplicação apontada para um banco restaurado em teste **não pode** ter
  chaves do Resend, da InfinitePay nem `CRON_SECRET` de produção.

### Recuperação integral (perda do banco, corrupção ou perda do projeto)

1. Criar um projeto Supabase novo (Free), na mesma região, com o mesmo
   PostgreSQL 17.
2. No computador do Rudah, com a chave privada:

   ```sql
   -- no SQL Editor do PROJETO NOVO (confira o nome do projeto no topo da tela)
   create schema restauracao_autorizada;
   create table restauracao_autorizada.alvo (codigo text not null, criado_em timestamptz default now());
   insert into restauracao_autorizada.alvo (codigo) values ('<código gerado agora>');
   ```

   ```bash
   BACKUP_DEST=s3://… S3_ENDPOINT_URL=… BACKUP_NAME=<nome> AGE_IDENTITY_FILE=<chave> TARGET_DB_URL=<projeto novo> RESTORE_TARGET_CODE=<o mesmo código> bash scripts/backup/restore.sh
   ```

   Depois da restauração, apagar a marca (`drop schema restauracao_autorizada cascade`).

   O script confere o destino, o manifesto e o SHA-256, decifra e restaura numa
   transação única: entra tudo ou nada. Os dados de `auth` entram com
   `session_replication_role = replica`, para não disparar os gatilhos do
   próprio Auth.
3. Recriar o que não está no dump:
   - os 2 jobs do `pg_cron`;
   - os segredos do Vault;
   - as configurações de Auth (URLs, SMTP, modelos).
4. **Antes** de reconectar:
   - conferir as contagens contra o manifesto;
   - conferir funções, gatilhos e políticas (o script imprime);
   - conferir que nenhuma restrição ficou sem validação.
5. Vercel: trocar as variáveis do Supabase (URL, anon key, service role) para o
   projeto novo e fazer deploy.
6. **Reconciliação de pagamentos:** tudo o que aconteceu entre o backup e o
   desastre não está no banco restaurado (até 24 horas).
   - Consultar a InfinitePay (painel e `payment_check`) para cada link do
     período.
   - Rodar o cron de reconciliação (`/api/cron/payment-reconciliation`).
   - Conferir os webhooks recebidos fora do banco.
   - Reservas pagas e ausentes precisam ser recriadas à mão, com o comprovante.
7. E-mails: avisar os usuários do painel que precisarão entrar de novo (as
   sessões não voltam). Confirmações já enviadas no período não são reenviadas
   automaticamente.

### Recuperação seletiva (registros apagados ou alterados por engano)

1. Restaurar o backup inteiro num banco **descartável**.
2. Comparar e copiar só as linhas necessárias para a produção, com SQL revisado.
   `RESTORE_SCOPE=selecao RESTORE_TABLES="public.x"` traz só os dados de uma
   tabela para um banco à parte que já tenha a estrutura.

### Credenciais comprometidas

- **URL do banco:** trocar a senha do banco e atualizar a Vercel e o segredo.
- **Credencial do bucket:** revogar e emitir outra. O bucket lock impede
  apagar as cópias recentes.
- **Chave privada `age`:** gerar par novo, trocar a pública no workflow e
  tratar as cópias antigas como expostas. Elas só têm valor para quem também
  tiver acesso ao bucket.

## 7.1 Pontos de arquitetura esclarecidos (revisão de 09/12)

### Teste mensal de restauração sem a chave privada no GitHub

**A chave privada nunca vai para o GitHub**, nem como segredo de Actions. O
teste mensal é **manual e acompanhado**, no computador da Alma Azul:

1. Preparação única (uma vez só, com o Rudah digitando a senha do Mac quando o
   instalador pedir): Homebrew, `postgresql@17` e `age`. Sem Docker.
2. A chave privada fica num arquivo do próprio Mac (fora de qualquer pasta
   sincronizada), além das duas cópias de guarda. Ninguém a cola em chat.
3. Uma vez por mês, uma sessão do Claude Code no Mac:
   - baixa o backup mais recente com uma credencial **só de leitura** do bucket;
   - cria um banco descartável **local** (`initdb` numa pasta temporária, porta
     sem acesso externo), com a marca de autorização;
   - roda `restore.sh` apontando `AGE_IDENTITY_FILE` para o arquivo — o
     conteúdo da chave nunca é lido para o log;
   - compara contagens e o catálogo estrutural com o manifesto e grava o
     resultado (data, nome, tempos, ok/falhou) num registro sem dados pessoais;
   - apaga o banco descartável.
4. O Rudah só confirma o resultado. Nenhum comando para ele digitar além da
   senha do Mac na instalação.

Teste anual mais completo: o mesmo, mas num **projeto Supabase novo e
descartável** (o Free permite 2 projetos), para provar Auth/Storage reais.
A produção nunca é destino de teste.

### Nomes e caminhos × prefixos protegidos pelo bucket lock

Corrigido nesta revisão: o objeto agora fica em `<rótulo>/<nome>`
(`diario/`, `mensal/`, `extraordinario/`), que é exatamente o que o bucket
lock do R2 protege por prefixo. Antes, tudo ia para a raiz e uma regra de lock
por prefixo `diario/` não pegaria nada. O teste confere o caminho.

| Prefixo | Quem grava | Bucket lock (mínimo) | Retenção |
| --- | --- | --- | --- |
| `diario/` | workflow diário | 35 dias | 30 cópias |
| `mensal/` | workflow do dia 1 (`rotulo=mensal`) | 400 dias | 12 cópias |
| `extraordinario/` | disparo manual antes de migration | 35 dias | junto com as diárias |

O `restore.sh` deriva o prefixo do nome e recusa nomes fora do padrão
(inclusive tentativas de caminho com `../`).

### Compatibilidade com um projeto Supabase novo

O teste de CI usa PostgreSQL 17 puro com `auth`/`storage` simulados. Num
projeto Supabase novo:

- **public:** a restauração recria tudo (tabelas, funções, RLS, grants para
  `anon`/`authenticated`/`service_role`, que já existem no projeto novo).
- **Extensões:** `pgcrypto`, `uuid-ossp`, `pg_net`, `pg_cron`,
  `pg_stat_statements` e `supabase_vault` precisam estar ligadas antes (ficam
  em `extensions`, fora do dump de public). O catálogo `dependencias_externas`
  lista exatamente o que public espera fora dele.
- **auth.users / identities:** os dados entram com a mesma versão do Auth;
  se o projeto novo tiver colunas a mais, a carga por `COPY` com colunas
  nomeadas funciona; se tiver a menos, falha e é preciso ajustar à mão.
  **Só se prova no ensaio real num projeto novo.**
- **Fora do dump:** jobs do `pg_cron`, segredos do Vault, configurações de
  Auth (provedores, URLs, templates), arquivos do Storage (hoje vazio),
  variáveis da Vercel. Esses ficam no procedimento de DR, item por item.

### Separação entre credenciais de envio e de exclusão

O R2 não tem token "só envio": a permissão de escrita também apaga. Por isso:

- **GitHub (envio):** token de escrita restrito ao bucket. O que o protege de
  apagar é o **bucket lock**: nenhum objeto com menos de 35 dias (diários) ou
  400 dias (mensais) pode ser apagado ou sobrescrito, nem com esse token, nem
  com a conta. O envio usa `If-None-Match: *` e nunca sobrescreve.
- **Exclusão (retenção):** **não roda no GitHub.** É feita no teste mensal,
  depois da restauração aprovada, com um token separado guardado só no Mac,
  seguindo o plano do `retention.mjs`. Se a restauração do mês falhar, nada é
  apagado.
- **Leitura (teste mensal):** token só de leitura, também fora do GitHub.

### Proteção da última cópia recuperável

Três camadas independentes:

1. **Bucket lock:** as 35 últimas diárias e as 12 últimas mensais não podem
   ser apagadas por ninguém durante o prazo.
2. **Regra da retenção:** nunca apaga o backup ok mais recente; não apaga nada
   se o último ok tiver mais de 48 horas, se não houver nenhum ok ou se o
   último teste de restauração falhou.
3. **Exclusão só depois de restaurar:** quem apaga é o teste mensal, e só
   depois de provar que uma cópia mais nova abre e confere.

Sem regra de ciclo de vida automática no bucket: ela apagaria por idade mesmo
se os backups tivessem parado.

## 8. Teste com dados fictícios (CI)

`tests/backup-cycle.test.ts` roda no CI em PostgreSQL 17 real.

- **Origem:** todas as migrations, mais o que o Supabase fornece simulado
  (papéis, `auth`, `storage`, `extensions`, `cron` e o registro de migrations).
  Os dados fictícios são:
  - 2 contas de equipe com identidades;
  - 120 sessões e 3.000 reservas;
  - um vínculo de instrutor gravado pela RPC da F1, com auditoria;
  - metadados de Storage;
  - o registro de migrations.
- **Destino:** um banco **sem nenhuma tabela da aplicação**, só com o que um
  projeto Supabase novo já tem, mais a marca de autorização. Nada de migration
  aplicada antes: a estrutura inteira precisa vir do backup.

O teste então verifica:

1. **Backup:** snapshot compartilhado, dois dumps, conferência do índice, cifra,
   envio sem sobrescrita, SHA-256 do objeto baixado de volta e manifesto.
2. **Restauração completa** e comparação com a origem:
   - **dados:** md5 de todas as linhas, em todas as tabelas de `public` e nas
     de auth/storage/migrations;
   - **estrutura:**
     - funções: definição completa, dono, `security definer`, `search_path`;
     - **privilégios efetivos** de cada papel (PUBLIC, `anon`,
       `authenticated`, `service_role` e os demais) em funções, tabelas,
       sequências, colunas e no schema;
     - RLS e FORCE RLS por tabela; políticas com papéis e expressões;
     - restrições com o estado de validação;
     - sequências, com o último valor; índices; gatilhos e seu estado;
     - colunas, tipos e enums, visões;
     - dependências externas (auth, extensions);
     - a ACL bruta é registrada, mas só informa: NULL e o padrão explícito são
       a mesma permissão. `tests/backup-catalog.test.ts` prova que cada
       categoria acusa a mudança correspondente;
   - **referências:** nenhuma linha de `public` aponta para um usuário de
     `auth.users` inexistente, e todas as restrições estão validadas.
3. **Fluxo administrativo** no banco restaurado: o detalhe do histórico lê o
   vínculo e a RPC de observações grava.
4. **Restauração seletiva** da auditoria apagada, num banco descartável.
5. **Falhas de backup**, cada uma terminando sem manifesto e sem objeto no
   destino:
   - origem inacessível (falha no snapshot);
   - tabela obrigatória ausente;
   - dump pequeno demais;
   - chave pública inválida;
   - objeto corrompido no envio.
6. **Recusas da restauração**, todas sem escrever nada:
   - objeto adulterado;
   - chave errada;
   - manifesto sem ok;
   - URL de produção;
   - sem código ou com código errado;
   - banco sem marca;
   - **banco com a aplicação e usuários, mesmo tendo a marca**;
   - seleção numa tabela com dados.

   Depois das recusas, o teste confere que o destino continua vazio e que o
   banco "de produção" segue intacto.

Os tempos medidos ficam no log do CI (linha `tempos:`).

**Limitações do teste:**

- O `auth` e o `storage` do CI são simulados com poucas colunas. Num projeto
  Supabase real, os dados de `auth.users` só entram se a versão do Auth do
  projeto novo tiver as mesmas colunas, o que vale para projetos criados na
  mesma época. Isso só se prova no primeiro teste real.
- Senhas e identidades voltam como hash; sessões, não.

## 9. Metas de recuperação

- **RPO 24 horas:** adequado ao volume atual (cerca de 2 reservas por dia em
  dezembro, no pico 19 por dia em agosto). Um segundo horário (por exemplo
  12h BRT) custaria pouco e reduziria a perda máxima para cerca de 12 horas;
  vale a pena só se o volume de pagamentos voltar ao nível de agosto.
- **RTO de 1 a 3 horas:** **é estimativa**, não está comprovado. O tempo
  medido no CI cobre só a parte técnica (restaurar e conferir) com dados
  fictícios de tamanho parecido. Criar o projeto novo, reconfigurar Auth,
  Vercel, cron e Vault e reconciliar pagamentos é manual e só se mede no
  primeiro ensaio real.

## 10. Ativação (só com aprovação)

Ver o PR: o passo a passo das ações do Rudah e o plano do primeiro backup real.
