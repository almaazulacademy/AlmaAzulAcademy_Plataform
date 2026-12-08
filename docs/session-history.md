# Histórico de Experiências — fundação de banco (F1)

Estado: **migration escrita e testada, não aplicada em produção.** Nenhuma tela,
rota ou automação usa estas funções ainda. A F2 (listagem em `/admin/historico`)
depende de autorização própria.

Migration: `supabase/migrations/202612110001_session_history_foundation.sql`.

## O que a F1 entrega

- Vínculo N:N turma ↔ instrutor, com papel opcional (principal/auxiliar),
  origem, remoção lógica com motivo e histórico completo.
- Situação operacional de cada turma (realizada / não realizada), validada pelo
  admin, com fotografia imutável dos números no momento da validação e revisões
  encadeadas com motivo obrigatório.
- Observações internas da turma, com histórico de cada alteração.
- Leitura paginada com KPIs do conjunto filtrado inteiro e detalhe da turma.
- Edição em lote (instrutores e situação) com prévia que não escreve e
  confirmação tudo ou nada.

Não entrega: tela, rota de API, recuperação histórica, relatórios, automação de
vínculo, CRM ou WhatsApp. Nada aqui muda `sessions.status`, reservas, pagamentos
ou check-ins.

## Tabelas

Todas com RLS ligada, nenhuma policy e nenhum privilégio para `anon`,
`authenticated` ou `service_role`. O único caminho é pelas RPCs
`security definer`.

### `session_instructors`

Um vínculo por linha. Nunca é apagado (gatilho), só removido logicamente.

| Coluna | Observação |
| --- | --- |
| `session_id` | → `sessions`, RESTRICT |
| `instructor_user_id` | → `admin_users`, RESTRICT (P1) |
| `display_name_snapshot` | nome na hora do vínculo |
| `assignment_role` | `LEAD`, `ASSISTANT` ou nulo |
| `source` | `MANUAL`, `BACKFILL` (recuperação futura) ou `AUTO_CHECKIN` (automação futura; nenhuma RPC grava hoje) |
| `evidence` | JSON ≤ 1 KB, chaves `kind` (`CHECKIN_AUDIT`, `CSV`, `ADMIN_NOTE`), `reference`, `row`, `note`, `matchedBy`; sem dado pessoal. Só `BACKFILL` aceita evidência |
| `assigned_by`, `assigned_at`, `batch_id` | quem, quando, lote |
| `removed_at`, `removed_by`, `removal_reason` | os três juntos; motivo de 3 a 500 caracteres, sem dado pessoal |

Um vínculo ativo por instrutor por turma (índice único parcial). Depois de
criado, só o papel muda (enquanto ativo) ou passa a removido, uma vez. Remover e
acrescentar de novo cria outra linha, então o histórico mostra as duas.

A automação futura deve consultar os vínculos removidos (`removed_at` não nulo)
antes de propor um vínculo, para não recriar o que o admin tirou de propósito.

### `session_operational_records`

Uma linha por turma, criada na primeira escrita.

| Coluna | Observação |
| --- | --- |
| `outcome`, `not_held_reason` | sempre iguais aos da fotografia vigente (gatilho) |
| `current_snapshot_id` | FK composta `(id, session_id)`: só fotografia da mesma turma, e sempre a versão mais recente |
| `admin_notes` | até 2000 caracteres, sem dado pessoal |
| `instructors_revision`, `outcome_revision`, `notes_revision` | contadores monotônicos do controle otimista; nunca diminuem (gatilho) |

### `session_operational_snapshots`

Imutável: atualizar, apagar e truncar são recusados (`SNAPSHOT_IMMUTABLE`).

- `version_number` 1, 2, 3…; a versão 1 não substitui nada e não tem motivo;
  a versão N substitui exatamente a N−1 (`SNAPSHOT_CHAIN_INVALID` caso
  contrário), com motivo obrigatório. A FK `(supersedes_snapshot_id, session_id)`
  impede apontar para fotografia de outra turma.
- `outcome` `HELD`/`NOT_HELD`; motivo de não realização (P2): `WEATHER`,
  `NO_PARTICIPANTS`, `LOW_DEMAND`, `OPERATIONAL`, `OTHER`.
- `session_starts_at`, `session_ends_at`, `validated_at` (o momento real da
  validação; `validated_at >= session_ends_at`).
- `capacity_at_validation` (a vigente) e `capacity_at_creation` (só com fonte
  confiável: o `SESSION_CREATED` que o painel grava na mesma transação da
  criação; sem ele, nulo — nunca estimado).
- Contagens: `confirmed_reservations`, `confirmed_participants`,
  `present_participants`, `registered_absences`, `participants_without_info`,
  `reservations_full`, `reservations_partial`, `reservations_absent`,
  `reservations_without_info`.
- `data_fingerprint`: md5 da capacidade e de (reserva, quantidade, presença) de
  cada reserva confirmada.

Invariantes (restrições `check`):

- **confirmados = presentes + ausências registradas + sem informação**;
- reservas = completas + parciais + ausentes + sem informação.

E, no fim da transação (gatilho de restrição adiado), **os totais do cabeçalho
são iguais à soma dos itens** (`SNAPSHOT_TOTALS_MISMATCH`), inclusive se alguém
tentar acrescentar item depois.

### `session_operational_snapshot_items`

Uma linha por reserva confirmada da fotografia, só com ids e números:
`reservation_id` (→ `reservations`, RESTRICT), `quantity`, `checked_in_count`
(nulo = sem informação), `checked_in_at`, `checkin_method`. Nome e telefone
continuam só na reserva. A FK `(snapshot_id, session_id)` impede item de uma
turma numa fotografia de outra. Imutável.

## Indicadores

| Indicador | Origem |
| --- | --- |
| Reservas confirmadas | reservas `CONFIRMED` da turma |
| Pessoas confirmadas | soma de `quantity` |
| Presentes verificados (P4, principal) | soma de `checked_in_count` |
| Ausências registradas | `quantity − checked_in_count` quando há registro (inclusive check-in com zero) |
| Sem informação de presença | `quantity` das reservas sem registro — **nunca** contado como ausência |
| Capacidade na validação | `sessions.capacity` no momento da fotografia |
| Capacidade de criação | `SESSION_CREATED` auditado; nulo quando não há |

Situação exibida (`situation`):

| Valor | Quando |
| --- | --- |
| `HELD` / `NOT_HELD` | o admin validou |
| `CANCELLED` | sem validação, `sessions.status = CANCELLED` |
| `SCHEDULED` / `IN_PROGRESS` | ainda não começou / não terminou |
| `ENDED_WITH_PRESENCE` | encerrada, sem validação, com presença positiva |
| `ENDED_PENDING` | encerrada, sem validação, sem presença positiva |

Nada é classificado como realizado sozinho: nem por o horário ter passado, nem
por ter reserva, nem por ter check-in. Check-in com zero não é evidência de
realização. A fotografia validada num dia posterior ao da turma (horário de
Brasília) aparece com `retroactive: true` no detalhe.

## RPCs

Todas recebem `p_actor_id` (o usuário autenticado, passado pelo servidor) e
conferem o papel no banco. Só a `service_role` executa. Erros vêm na mensagem
(`ADMIN_FORBIDDEN`, `SESSION_DATA_CHANGED`…); conflitos trazem `detail` em JSON
com o estado atual.

| RPC | Quem | Escreve |
| --- | --- | --- |
| `admin_session_history_list(actor, filters, limit, offset)` | ADMIN, OPERATOR | não |
| `admin_session_history_detail(actor, session)` | ADMIN, OPERATOR | não |
| `admin_session_history_eligible_instructors(actor, search)` | ADMIN | não |
| `admin_session_instructors_set(actor, session, expected_revision, instructors, reason)` | ADMIN | sim |
| `admin_session_instructors_batch(actor, items, dry_run, source, batch_id)` | ADMIN | só sem `dry_run` |
| `admin_session_outcome_record(actor, session, outcome, not_held_reason, expected_revision, expected_fingerprint, revision_reason)` | ADMIN | sim |
| `admin_session_outcome_batch(actor, items, dry_run, batch_id)` | ADMIN | só sem `dry_run` |
| `admin_session_notes_update(actor, session, expected_revision, notes)` | ADMIN | sim |

INSTRUCTOR não tem acesso a nenhuma delas.

### Leitura

`admin_session_history_list` — filtros (chave desconhecida é recusada):
`scope` (`ENDED` padrão, ou `ALL`), `from`/`to` (`AAAA-MM-DD`) ou `month`
(`AAAA-MM`), sempre pelo dia de Brasília; `baseId`, `experienceId`,
`instructorId` (vínculo ativo), `situation`, `withoutInstructor`. `limit` 1–100,
`offset` 0–100000. Ordem `starts_at desc, id desc` (determinística, sem
repetição entre páginas). Devolve `{ total, limit, offset, kpis, rows }`; os KPIs
são do conjunto filtrado inteiro, não da página. Cada linha traz contagens ao
vivo, instrutores ativos, situação, versão validada, revisões e
`dataChangedSinceValidation`.

`admin_session_history_detail` — turma, capacidade de criação, registro,
revisões, contagens ao vivo e impressão digital, evidências (reservas que saíram
depois do fim, Stand-by, aguardando reagendamento), instrutores ativos e
removidos, participantes (titular com nome e telefone; acompanhantes só
contados em `companionsWithoutData`; sem e-mail, sem CPF), reservas que saíram,
Stand-by, todas as versões da fotografia (itens da vigente comparados com o
estado atual) e as últimas 100 entradas de auditoria da turma.

As duas são `stable`, rodam em transação somente leitura e **não** chamam
`expire_pre_reservations` (que escreve). Não tomam trava.

### Instrutores

`instructors` = `[{ "userId": uuid, "role": "LEAD" | "ASSISTANT" | null }]`, até
10, sem repetir. É a lista desejada: o banco calcula o que acrescentar, remover
e trocar de papel.

- Acrescentar exige ADMIN ou INSTRUCTOR ativo (`INSTRUCTOR_NOT_ELIGIBLE`).
  Quem já está vinculado e foi desativado pode continuar na lista (e trocar de
  papel) sem impedir a edição dos demais.
- Remover exige `reason` (`REMOVAL_REASON_REQUIRED`), sem dado pessoal
  (`REASON_INVALID`).
- `expected_revision` diferente da atual: `SESSION_INSTRUCTORS_CHANGED`, com
  `detail = {"sessionId", "currentRevision"}`. Lista igual à atual: nada muda
  (`changed: false`).

### Situação

`admin_session_outcome_record` exige a turma encerrada (`SESSION_NOT_ENDED`), a
revisão e a impressão digital que o admin viu na prévia
(`EXPECTED_STATE_REQUIRED`). `HELD` em turma `CANCELLED` é recusado. Já validada:
`revision_reason` obrigatório; primeira vez: proibido. Revisão vencida:
`SESSION_OUTCOME_CHANGED`. Dados mudaram desde a prévia (presença, quantidade,
reserva confirmada ou cancelada, capacidade): `SESSION_DATA_CHANGED` e nada é
gravado.

A fotografia é gerada num único comando: totais e itens vêm do mesmo
instantâneo, e só são gravados se a impressão digital for a aprovada. Por isso a
fotografia é sempre a que o admin viu.

### Lotes

1 a 100 turmas distintas por lote. `dry_run = true` só lê (roda em transação
somente leitura) e devolve, por turma, o estado atual, a revisão, a impressão
digital, erros e — na situação — uma sugestão conservadora e avisos:

- presença positiva → sugere `HELD` (sem sugestão se a turma está `CANCELLED`);
- nenhuma reserva confirmada e nada saiu da turma → sugere `NOT_HELD` /
  `NO_PARTICIPANTS`;
- nenhuma confirmada porque reservas saíram (troca depois do fim, Stand-by,
  aguardando reagendamento) → sugere `NOT_HELD` sem motivo, com aviso;
- só check-ins com zero, ou nenhum registro → sem sugestão, com aviso;
- escolha contrária à evidência → aviso (`NOT_HELD_WITH_PRESENCE`,
  `HELD_WITHOUT_POSITIVE_PRESENCE`).

A sugestão nunca é aplicada sozinha. A confirmação (`dry_run = false`) exige,
para cada item, a escolha do admin e o estado esperado; trava as turmas em ordem
determinística, revalida tudo e, se qualquer item estiver vencido ou inválido,
recusa o lote inteiro (`BATCH_REJECTED`, `detail` com os problemas). Aplicado,
cada turma ganha sua linha de auditoria com o mesmo `batchId`.

### Observações

`admin_session_notes_update` grava o texto (ou nulo para limpar) com revisão
otimista (`SESSION_NOTES_CHANGED`). A auditoria `SESSION_NOTES_UPDATED` guarda
o texto anterior e o novo (P5).

## Concorrência e travas

### Travas explícitas

Toda escrita do histórico numa turma (instrutores, situação, observações, avulsa
ou em lote) faz, nesta ordem e antes de ler qualquer dado:

1. `pg_advisory_xact_lock(hashtextextended('session_history:' || session_id, 0))`.
   Lotes tomam as chaves em ordem crescente (`session_history_lock_many`).
2. `session_history_lock_rows`: `FOR KEY SHARE` nas reservas **confirmadas** da
   turma (só na situação, que fotografa reservas), em ordem de `id`, e depois
   `FOR KEY SHARE` na turma, em ordem de `id`.
3. Na situação, `FOR UPDATE` na linha do próprio `session_operational_records`.

O passo 2 segue a ordem da plataforma: estorno, troca de turma, confirmação
manual e reconciliação travam **a reserva e depois a turma**. Sem ele, a FK da
fotografia travaria a turma (cabeçalho) antes das reservas (itens), na ordem
inversa — um deadlock possível com estorno ou troca de turma na mesma turma.
`FOR KEY SHARE` é a trava mais fraca: não bloqueia `FOR SHARE` nem
`FOR NO KEY UPDATE`; só espera e faz esperar quem pede `FOR UPDATE` na mesma
linha.

### Travas implícitas

- FKs das tabelas novas: `FOR KEY SHARE` em `sessions`, `reservations`,
  `admin_users` (instrutor, quem atribuiu, removeu, criou, atualizou) e
  `auth.users` (autor da auditoria), já cobertas pelo passo 2 nas duas
  primeiras. `admin_set_instructor_active` (`FOR UPDATE` em `admin_users`) pode
  esperar uma escrita do histórico, sem ciclo: o histórico nunca espera por ela
  segurando outra trava que ela peça.
- Índices únicos e gatilhos: só nas tabelas novas; os gatilhos só leem as
  tabelas do histórico.
- Nenhum gatilho em tabela existente; nenhuma escrita em `sessions`, reservas,
  pagamentos ou check-ins.

### Quem espera quem (mesma turma)

| Operação da plataforma | Trava que pede | Espera uma escrita do histórico aberta? |
| --- | --- | --- |
| `create_pre_reservation` | turma `FOR UPDATE` | sim, até o commit |
| `admin_confirm_reservation`, `reconcile_reservation_payment` | reserva, depois turma `FOR UPDATE` | sim, até o commit |
| `confirm_reservation_payment` (webhook/retorno) | reserva, depois turma `FOR SHARE` | **não** (compatível) |
| `admin_register_checkin`, estorno, Stand-by, troca de turma | reserva `FOR UPDATE` | só se a reserva for **confirmada e da turma em validação** |
| leitura do histórico, prévias (`dry_run`) | nenhuma | nunca |

E o inverso: se uma dessas operações está aberta, a escrita do histórico espera
no passo 2, **antes** de fotografar. Quando segue, lê o estado já confirmado e,
se ele mudou desde a prévia, recusa com `SESSION_DATA_CHANGED` sem gravar nada
— nunca fotografa um estado diferente do aprovado.

Turmas diferentes não se bloqueiam. Leituras e prévias não abrem transação de
escrita (`pg_current_xact_id_if_assigned()` nulo, testado) e não tomam advisory
lock.

### Garantia × medição

- **Garantia arquitetural:** a espera de uma operação da plataforma é limitada à
  duração de uma RPC do histórico (uma transação curta, sem chamada externa);
  nenhuma operação da plataforma é recusada por causa do histórico; sem ciclo
  de travas com os fluxos existentes (ordem reserva → turma).
- **Medição (Postgres 17 do CI, `t.diagnostic` no log):** lote de 100 turmas de
  instrutores com reservas e pagamentos acontecendo; lote de 100 situações sem
  concorrência e com check-ins. Os números variam com a máquina; os testes só
  exigem que a espera de uma reserva fique limitada à duração do lote e que o
  lote de 100 termine em menos de 15 s.
- **Sob alta demanda:** um lote de 100 turmas segura as 100 turmas até o fim. As
  pré-reservas dessas turmas esperam esse tempo; webhooks de pagamento não.
  Lotes grandes devem rodar fora do pico; a F2 pode limitar o tamanho padrão.

## Pagamentos

Testado em Postgres real com os fluxos reais (`confirm_reservation_payment`,
`reconcile_reservation_payment`, `admin_confirm_reservation`,
`admin_record_payment_refund`), sem transação financeira real:

- **Pagamento iniciado antes da validação:** a validação espera; o pagamento é
  confirmado uma vez; a validação recusa a prévia vencida
  (`SESSION_DATA_CHANGED`); uma nova prévia inclui o pagamento.
- **Pagamento iniciado durante a fotografia:** a confirmação manual e a
  reconciliação esperam o commit e seguem; o webhook não espera. O resultado é
  idêntico ao de uma turma sem histórico (depois do início, a confirmação
  automática recusa e a reconciliação registra `PAYMENT_AFTER_SESSION_START` —
  regra existente, não do histórico). A fotografia fica com o estado aprovado e
  o detalhe passa a mostrar `dataChangedSinceValidation`.
- **Pagamento entre a prévia e a confirmação:** prévia vencida recusada; depois
  de validada, uma confirmação posterior não altera a fotografia (cabeçalho e
  itens); uma revisão explícita fotografa o estado novo.
- **Pagamentos concorrentes com um lote:** sem deadlock; nenhum pagamento
  recusado ou duplicado; capacidade intocada; o lote aplica inteiro (com as
  impressões aprovadas) ou é recusado inteiro.
- As RPCs de pagamento, reserva e check-in são as mesmas antes e depois da
  migration (definição, `security definer`, configuração e permissões —
  testado).

## Limitação conhecida — requisito obrigatório da F2

`sessions` passa a ser referenciada com `ON DELETE RESTRICT`. Apagar pelo painel
(`admin_delete_session`) uma turma sem reservas **mas com histórico** (vínculo de
instrutor, observação ou situação) falha com erro de FK e nada é apagado. Turmas
sem histórico continuam sendo apagadas. É coerente com D8 (preservar
histórico), e a F1 não altera a função existente.

**Requisito obrigatório da F2:** antes de publicar qualquer tela do histórico, o
painel precisa tratar esse caso — reconhecer a recusa e explicar ao admin que a
turma tem histórico e por isso não pode ser apagada (sugerindo fechar ou
cancelar a turma), em vez de mostrar um erro genérico. Sem apagar histórico e
sem mudar o `RESTRICT`.

## Evidências da F1 (CI)

Run [48109593326](https://github.com/almaazulacademy/AlmaAzulAcademy_Plataform/actions/runs/48109593326),
commit `38c0737`, PostgreSQL 17 real (`postgres:17` do CI, `TEST_DATABASE_URL`):

- `tests/session-history-concurrency.test.ts`: 22 de 22 aprovados, nenhum
  ignorado — inclusive a prévia durante escrita aberta (a falha anterior), a
  ordem das travas, estorno + troca de turma + check-in reais, os quatro
  cenários de pagamento e as medições com 100 turmas. Nenhum deadlock;
  fotografias com totais = itens em todos os cenários.
- `tests/session-history.test.ts` (PGlite): 40 de 40, inclusive o contrato das
  RPCs de pagamento, reserva e check-in idêntico antes e depois da migration.
- `tests/session-history-scripts.test.ts` (PGlite): 5 de 5 (preflight, postcheck,
  rollback que recusa com dados).
- Lote × pagamentos (5 rodadas): 2 lotes aplicados, 3 recusados inteiros por
  prévia vencida; nenhum pagamento recusado ou duplicado.

Medições (uma execução; variam com a máquina):

| Medição | Tempo |
| --- | --- |
| Lote de 100 turmas (instrutores) | 172 ms |
| Reserva + pagamento, máximo sem lote / durante o lote | 10 ms / 163 ms |
| Prévia de situação de 100 turmas | 47 ms |
| Confirmação de 100 situações sem concorrência | 204 ms |
| Confirmação com check-ins simultâneos | 52 ms (recusada: prévia vencida) |
| Check-in em turma do lote / em outra turma, máximo | 48 ms / 3 ms |

A única falha desse run foi em `tests/coupon-rate-limit-concurrency.test.ts`,
sem relação com o histórico (a migration não toca objeto de cupom): defeito
intermitente preexistente no limite de tentativas — `coupon_attempt_take` pode
devolver `retryAfterSeconds` 901 quando a janela foi aberta por uma transação
concorrente que começou depois, e a aplicação, que aceita no máximo 900,
responde 503 em vez de 429. Reproduzido igual na `main` e corrigido na
aplicação, sem migration, no PR #93 (mergeado em 08/12/2026, `6da2390`); esta
branch foi atualizada com a `main` depois disso.

## Dados pessoais

- Tabelas novas não guardam nome, telefone, e-mail ou CPF de clientes.
- Textos livres (motivos, observações, evidência) e todos os metadados de
  auditoria passam por `session_history_text_is_safe`: recusa `@` e qualquer
  sequência de 8 ou mais dígitos depois de descartar UUIDs, hashes, datas,
  horas e separadores comuns de telefone/CPF. É uma **proteção complementar de
  melhor esforço, e não uma garantia absoluta**: um nome, um endereço ou um
  número escrito por extenso passam. A regra principal é não pedir dado pessoal
  nesses campos.
- Metadados de auditoria limitados a 2 KB; nas observações, que guardam o texto
  anterior e o novo (até 2000 caracteres cada, com escapes de JSON), 32 KB.
- O detalhe mostra nome e telefone do titular para a operação (ADMIN e
  OPERATOR); acompanhantes não recebem o contato do titular.

## Revisão de segurança

- **SECURITY DEFINER:** as 8 RPCs, com `search_path = public`. Todas as
  referências a tabelas e funções são qualificadas com `public.`, e só a
  `service_role` (servidor) e o dono executam: um objeto temporário não muda o
  que elas leem.
- **Permissões:** `revoke` de `public`, `anon`, `authenticated` e
  `service_role` em tabelas e nas 32 funções; `grant execute` só das 8 RPCs à
  `service_role`. As 24 funções internas não são chamáveis pela API. Conferido
  no postcheck e nos testes.
- **RLS:** ligada nas quatro tabelas, sem política: nenhum acesso direto, nem da
  `service_role`.
- **Papéis e identidade:** `p_actor_id` vem da sessão autenticada no servidor;
  cada RPC confere no banco `is_active_admin` (leitura: ADMIN/OPERATOR) ou
  `is_active_owner_admin` (escrita: ADMIN). Conta desativada perde o acesso na
  hora.
- **Concorrência otimista:** revisões só crescem (ABA detectado); a situação
  exige revisão e impressão digital da prévia; o perdedor de uma disputa recebe
  o erro de revisão, não outro.
- **Fotografia:** totais e itens gerados no mesmo comando, conferidos por
  gatilho (totais = soma dos itens); imutável; versões encadeadas sem buraco.
- **Lotes:** tudo ou nada.
- **Instrutor desativado:** o vínculo existente continua (e pode trocar de papel
  ou ser removido); novo vínculo exige conta ativa.
- **Limites:** até 10 instrutores por turma, motivos de 3 a 500 caracteres,
  observações até 2000, evidência e metadados limitados em tamanho (todo
  texto dentro deles passa pela barreira de dado pessoal).
- **Leituras:** sem efeito colateral (não expiram pré-reservas, não tomam trava,
  não abrem transação de escrita).

## Decisões (P1–P8)

| | Decisão | Onde |
| --- | --- | --- |
| P1 | FK RESTRICT para `admin_users`; desativar é o fluxo | apagar conta com histórico falha; o rollback do cadastro por convite (usuário sem `admin_users`) segue funcionando |
| P2 | motivos de não realização | `WEATHER`, `NO_PARTICIPANTS`, `LOW_DEMAND`, `OPERATIONAL`, `OTHER` |
| P3 | lote só com prévia e confirmação | `dry_run` + revalidação na confirmação |
| P4 | presentes verificados como indicador principal | sem informação separado, nunca como ausência |
| P5 | histórico das observações | `SESSION_NOTES_UPDATED` com anterior e novo |
| P6 | recuperação futura por CSV | `source = BACKFILL` e `evidence`; nada de integração com Drive |
| P7 | elegibilidade futura: INSTRUCTOR sim, ADMIN só autorizado | não implementado (F6); hoje o vínculo manual aceita ADMIN e INSTRUCTOR ativos |
| P8 | `sessions.status` intocado | nenhuma RPC escreve em `sessions` (testado) |

## Publicação (precisa de autorização)

1. Atualizar a linha de base: rodar
   `supabase/diagnostics/session_history_foundation_preflight.sql` dentro de
   `begin transaction read only; … rollback;`. `SESSION_HISTORY_PREFLIGHT_OK`
   precisa dar OK. `FUNCOES_PUBLIC_COMPARADAS_COM_F0` compara com a F0
   (247 funções, `8a9653f9999fabc2f6f9867d924f6f9d`); diferente, entender o
   motivo antes. Guardar os quatro valores `LINHA_DE_BASE_*`.
2. Aplicar a migration no SQL Editor.
3. Colar os quatro valores no topo de
   `supabase/diagnostics/session_history_foundation_postcheck.sql` e rodar
   (também somente leitura). `SESSION_HISTORY_POSTCHECK_OK` precisa dar OK: os
   objetos novos conferem um a um com o repositório, os existentes são iguais ao
   preflight e não há objeto inesperado.

Sem tela publicada, aplicar a migration não muda nada para clientes, instrutores
ou admins.

## Rollback

`supabase/rollback/202612110001_session_history_foundation.rollback.sql` remove
só os objetos da F1. **Recusa** (`SESSION_HISTORY_ROLLBACK_REFUSED`, nada
removido) se qualquer das quatro tabelas tiver linha. As entradas que as RPCs
gravaram em `admin_audit_log` ficam. Idempotente.

## Testes

- `tests/session-history.test.ts` (PGlite): estrutura, aditividade, privilégios,
  autorização por papel, elegibilidade, instrutor desativado, ABA, remoção e
  reatribuição, presença zero/parcial/sem informação, invariantes, impressão
  digital vencida, revisões e imutabilidade, cruzamento entre turmas, totais ×
  itens, capacidade, retroativa, observações, barreira de dado pessoal, lotes
  (prévia somente leitura, vencida, limite 100, atomicidade), sugestões,
  paginação e KPIs, filtros, leitura sem expirar pré-reserva, detalhe sem
  e-mail/CPF, auditoria sem dado de cliente e regressão.
- `tests/session-history-concurrency.test.ts` (Postgres real, obrigatório no
  CI): 8 escritas simultâneas, lotes em ordem inversa sem deadlock, fila do
  advisory lock, prévia e leituras durante escrita aberta (só estado
  confirmado, sem espera, sem transação de escrita), check-in concorrente,
  aberto antes e durante a fotografia, ordem das travas (reserva → turma),
  estorno + troca de turma + check-in reais contra a validação, os quatro
  cenários de pagamento, travas sobre pré-reserva, pagamento e check-in em
  turmas futuras e em outras turmas, e medições com lotes de 100 turmas. A
  espera por trava é verificada em `pg_locks` (trava pedida e não concedida),
  não por tempo.
- `tests/session-history-scripts.test.ts` (PGlite): preflight, postcheck
  (inclusive detectando mudança inesperada) e rollback (recusa com dados,
  volta à linha de base, idempotente).
