# Histórico de Experiências — fundação de banco (F1), painel (F2), detalhamento (F3), validação em lote (F4-A), recuperação de instrutores por check-in (F4-B), pela planilha (F4-C) e relatório dos instrutores (F5)

Estado: **F1 aplicada em produção em 08/12/2026** (ver
[Implantação da F1](#implantação-da-f1-08122026)). **F2** (listagem em
`/admin/historico`) em produção e **ligada só em Production** desde 08/12/2026
(#94 = `792b141`); correção de filtros e navegação no PR #95 (`92e83da`,
homologação 15/15 em 09/12/2026) — F2 **encerrada**. **F3** (detalhe, edição de
instrutores, validação e observações) escrita em PR draft, atrás de
`SESSION_HISTORY_DETAIL_ENABLED` e `SESSION_HISTORY_WRITE_ENABLED`, **ambas
desligadas** — ver [Detalhamento e gestão (F3)](#detalhamento-e-gestão-f3).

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

**Atendido na F2, sem migration:** `adminMutationError` reconhece a mensagem do
Postgres `update or delete on table "sessions" violates RESTRICT setting of
foreign key constraint "…" on table "<tabela>"` (código 23001; o formato 23503,
sem "RESTRICT setting of", também é aceito) apenas quando `<tabela>` é `session_instructors`,
`session_operational_records` ou `session_operational_snapshots`, e responde
409 com "Esta turma tem registros no Histórico de Experiências (instrutores,
situação ou fotografia de validação) e não pode ser excluída. Em vez de
excluir, edite a turma e mude o status para Fechada ou Cancelada — o histórico
é preservado." Vale também para turma encerrada: em `/admin/sessoes`, período
"Passadas", a turma tem "Editar", e `admin_update_session` não exige data
futura (testado). O painel mostra a mensagem do 409 no próprio diálogo de
exclusão (`role="alert"`). Qualquer outra violação de FK continua no erro genérico de antes; a
exclusão de turma sem histórico e o arquivamento de turma com reservas não
mudam. A FK e `admin_delete_session` ficam como estão.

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

## Implantação da F1 (08/12/2026)

| Item | Registro |
| --- | --- |
| Projeto | `obnfszwagiknpjbeccjo` (Production) |
| Migration | `202612110001_session_history_foundation.sql`, SHA-256 `af06b95a7a6499ed8994b0cd87255f4179c0af4ae2ccfc8d5f7d31bb5c0b5b49` (arquivo fixado no commit `a57808d`) |
| Aplicação | SQL Editor, transação única, `lock_timeout` 5 s, `statement_timeout` 120 s; commit às 16:22:21 BRT (19:22:21 UTC) |
| Preflight imediatamente anterior | 0 falha, 0 atenção; linha de base idêntica à registrada às 15:45 |
| Postcheck | 16/16 OK (às 16:22 e de novo às 16:27): 32/32 funções iguais ao repositório, 8 RPCs só `service_role`, 24 internas sem acesso, 13 gatilhos, 12 FK `RESTRICT`, RLS 4/4 sem policy, tabelas vazias, objetos existentes iguais à linha de base |
| Merge | PR #92 por squash às 16:24 BRT = `62ea029` (migration com o mesmo SHA-256 na `main`) |
| CI da `main` | run 48141616606: 1813/1813, 0 falha, 0 pulado; 22/22 de concorrência em PostgreSQL 17.12 |
| Deploy | Production `8388948295` (success) |
| Flags | nenhuma alterada |
| `supabase_migrations.schema_migrations` | não tocada (o repositório não registra migrations lá; aplicação manual, como as anteriores) |

### Recomendação de infraestrutura — backup

O projeto está no plano Free do Supabase: **sem backup agendado e sem PITR**. O
rollback lógico da F1 só funciona com as tabelas vazias. Antes da F3 (primeira
fase que grava vínculos, situação e fotografias), definir uma estratégia de
backup — plano com backup diário/PITR ou um backup lógico periódico
(`pg_dump`) guardado fora do Supabase. Nada foi alterado no plano.

### Observação independente — redirecionamento de domínio

Durante a conferência pós-implantação, um link de turma em
`https://www.almaazulacademy.com.br/reservar/…` redirecionou para o domínio sem
`www` (`almaazulacademy.com.br`), que o navegador do app não abriu. Não tem
relação com o histórico; não foi investigado nem alterado. Vale conferir a
configuração de domínios da Vercel em uma tarefa separada.

## Painel (F2)

Rota `/admin/historico`, item "Histórico de Experiências" em **Operação**, logo
depois de Lista de Presença. Só leitura: nenhum botão de edição, nenhum link para
página que ainda não existe, nenhum nome ou telefone de cliente.

### Portas de acesso

1. `requireAdmin()` no servidor: ADMIN e OPERATOR ativos entram; INSTRUCTOR vai
   para `/instrutor?acesso=negado`; sem login ou com conta desativada vai para
   `/login` (a leitura de `admin_users` exige `is_active`).
2. `SESSION_HISTORY_ADMIN_ENABLED` (padrão desligada): desligada, o item some do
   menu **e** a página responde 404 — também para quem digita o endereço.
3. A RPC confere o ator de novo no banco (`ADMIN_FORBIDDEN`). O ator é sempre o
   `userId` da sessão do servidor; nada vindo do navegador vira identidade.

### Fonte dos dados

- Lista e indicadores: só `admin_session_history_list` (`stable`, sem trava, sem
  `expire_pre_reservations`), em `lib/admin/session-history-data.ts`. As quatro
  tabelas nunca são lidas direto. A resposta é validada campo a campo
  (`parseHistoryPage`): só os campos conhecidos passam, e as invariantes do
  contrato (confirmados = presentes + ausências + sem informação, soma das
  situações = total, `limit`/`offset` iguais aos pedidos) são conferidas; fora do
  contrato a página mostra erro em vez de números incompletos.
- Bases e experiências: `listAdminBases` e `listAdminExperiences` (as mesmas do
  resto do painel; ambas só leitura).
- Filtro de instrutor: `admin_users` lida no servidor, só `user_id`,
  `display_name`, `role` e `is_active` (nunca e-mail).

**Limitação do filtro de instrutor.** A RPC de elegíveis da F1 é só do ADMIN, e
o OPERATOR também filtra, então ela não é usada aqui. A lista vem de
`admin_users` (ADMIN e INSTRUCTOR, ativos **e** desativados — desativados
aparecem marcados "(desativado)"). Consequências:

- aparecem também pessoas sem nenhum vínculo (o filtro devolve vazio);
- o filtro da RPC (`instructorId`) considera só vínculos **ativos** — vínculo
  removido não entra;
- quem foi vinculado e depois virou OPERATOR some da lista de opções (o vínculo
  continua aparecendo nas linhas).

Confirmado em teste: um INSTRUCTOR com vínculo que depois vira OPERATOR some das
opções do filtro (e o id dele na URL é descartado com aviso), mas continua
aparecendo nas linhas das turmas em que está vinculado; a RPC filtraria
corretamente pelo vínculo, porque não olha o papel atual.

**Proposta futura (não implementada, exige migration):** uma RPC de leitura
`admin_session_history_instructor_options(actor)` para ADMIN e OPERATOR que
devolva as pessoas com qualquer vínculo (ativo ou removido) — id, nome,
`is_active` e papel atual — e, opcionalmente, um filtro `instructorScope`
(`ACTIVE` | `ANY`) em `admin_session_history_list` para incluir vínculos
removidos. Resolve os três pontos sem expor `session_instructors`.

### Filtros (na URL)

| Parâmetro | Valores | Padrão |
| --- | --- | --- |
| `periodo` | `30dias`, `mes` (+ `mes=AAAA-MM`), `personalizado` (+ `de`/`ate`, `AAAA-MM-DD`), `tudo` | `30dias` = hoje e os 29 dias anteriores, pelo dia de Brasília |
| `escopo` | `encerradas`, `todas` | `encerradas` |
| `base` | slug da base | todas |
| `experiencia`, `instrutor` | uuid | todos |
| `situacao` | `realizada`, `nao-realizada`, `com-presenca`, `aguardando`, `cancelada`, `em-andamento`, `agendada` | todas |
| `sem-instrutor` | `1` | — |
| `por-pagina` | 25, 50, 100 | 25 |
| `pagina` | ≥ 1 (até `offset` 100000) | 1 |

Só ids e códigos — nenhum dado pessoal. Tudo é validado no servidor: valor que
não existe nas opções carregadas é descartado com aviso; período inválido volta
aos últimos 30 dias com aviso; página além do limite vai para a última
permitida. Aplicar filtros volta à página 1; "Limpar filtros" volta ao padrão;
voltar/avançar/atualizar preservam tudo (formulário GET). "Todo o histórico"
alcança agosto de 2026 e qualquer turma antiga.

### Sincronização dos filtros e navegação por documento (PR #95)

Na homologação da F2 apareceram dois defeitos: o formulário mostrava filtros
diferentes da URL, e a lista ficava parada na página anterior.

**Formulário dessincronizado (causa comprovada).** Os campos usavam
`defaultValue`/`defaultChecked`, e o seletor de período tinha estado próprio,
criado uma única vez. Quando "Limpar filtros" ou voltar/avançar trocavam de URL
sem recarregar o documento, o React reaproveitava os campos montados com os
valores antigos. Agora:

- o formulário é um rascunho controlado (`historyDraftFromFilters`) que nasce
  dos filtros já validados pelo servidor;
- ele é montado de novo a cada URL (`key` = URL canônica com a página);
- é remontado depois da hidratação e no `pageshow` com `persisted` (cache de
  voltar/avançar), sem depender só de `autoComplete="off"`;
- "Limpar filtros" também desfaz edições ainda não aplicadas.

**Lista presa (evidência obtida, causa interna não demonstrada).** Em build de
produção (Next 15.5.22), a segunda navegação client-side seguida dentro de
`/admin/historico` ficava suspensa: URL, lista e formulário parados, sem erro no
console. A reprodução foi feita em ambiente isolado, com dados fictícios e uma
página mínima:

| Variante | Navegações aplicadas |
| --- | --- |
| rápida e pequena | 6/6 |
| rápida e grande (~140 KB) | 6/6 |
| lenta (150 ms) e pequena | 10/10 |
| lenta e grande | 1/6 |

A página real, antes da correção, aplicou 1 de 7. O servidor de
desenvolvimento não reproduz o problema. O React fica suspenso no ponto do
roteador do Next que espera os dados do segmento; daí a hipótese de um defeito
do roteador com resposta grande e lenta. Essa causa interna não foi isolada no
código do Next: o que está demonstrado é o gatilho observado acima. Envolver os
dados num `<Suspense>` não resolveu (1/7).

**Por que navegação por documento.** Como o mecanismo que trava é a navegação
client-side do Next, aplicar, limpar e paginar passaram a carregar a página
inteira com a URL canônica: `<a href>` comum e
`window.location.assign(historyDraftHref(draft))`. Cada URL é uma página comum,
e voltar/avançar/atualizar mostram exatamente o que ela descreve. Não é
recarregamento forçado e não usa `router.refresh()`. Enquanto a navegação está
pendente, um novo envio do mesmo endereço é ignorado (5 s); filtros diferentes
passam.

**Só no Histórico.** A estratégia vale para os links internos da página e para
o item "Histórico de Experiências" do menu lateral (`document: true` em
`components/admin/admin-shell.tsx`). Ele precisa dela porque, clicado a partir
de uma página do histórico, é uma navegação para a mesma rota. Os demais itens
do menu e as outras áreas do painel seguem com o `Link` do Next. Destaque do
item ativo, estilo, fechamento do menu mobile, flag e permissões não mudam.

**Impacto esperado de desempenho.** Cada aplicar/paginar recarrega o documento
inteiro: HTML, layout do painel e JavaScript, que vem do cache do navegador. São
algumas dezenas de KB e um ciclo de hidratação a mais do que a navegação
client-side. As consultas ao banco são as mesmas, uma RPC por página.

**Reavaliação.** Depois de uma atualização do Next.js, refazer o roteiro do
ambiente isolado (build de produção, resposta grande e lenta, várias navegações
seguidas na mesma rota). Se a navegação client-side não travar mais, dá para
voltar a ela no Histórico.

### Indicadores e denominadores

Todos vêm dos KPIs do banco sobre o **recorte filtrado inteiro**, não da página.

| Indicador | Cálculo |
| --- | --- |
| Encerradas | realizadas + não realizadas + aguardando validação (com presença registrada e sem presença positiva registrada) |
| Aguardando validação | `ENDED_WITH_PRESENCE` + `ENDED_PENDING` (mostradas separadas) |
| Canceladas, em andamento, agendadas | contagem por situação (as duas últimas só com escopo "todas") |
| Sem instrutor | turmas do recorte sem vínculo ativo |
| Confirmados / presentes / ausências / sem informação | pessoas, somadas do recorte |
| **Ocupação** | confirmados ÷ capacidade somada de **todas** as turmas do recorte (inclusive canceladas) — calculada pelo banco; "—" quando a capacidade somada é zero |
| **Comparecimento** | presentes ÷ (presentes + ausências registradas). "Sem informação" fica fora do denominador; "—" quando ninguém tem presença registrada |
| **Cobertura do check-in** | (presentes + ausências) ÷ confirmados: quanto dos confirmados tem check-in registrado; "—" sem confirmados |

Nenhum percentual aparece como 0% por falta de base: sem denominador, aparece
"—" com a explicação. "Sem informação de presença" nunca é somado a ausências.

**Evolução prevista (não implementada):** a ocupação atual usa a capacidade de
todas as turmas do recorte, inclusive canceladas e não realizadas. Um indicador
futuro pode medir a ocupação **só das experiências realizadas** (confirmados ÷
capacidade das turmas `HELD`); exige um KPI novo na RPC (migration), por isso
fica para uma fase própria.

### Linhas

Data e horário (Brasília), experiência e base (nomes do banco), duração,
vagas, confirmados, presentes, ausências, sem informação, reservas, situação
(rótulo próprio para cada um dos 7 valores), motivo de não realização,
instrutores (papel e "desativado") ou "Sem instrutor", e o aviso "Mudou desde a
validação" quando `dataChangedSinceValidation`. Ordem do banco:
`starts_at desc, id desc`.

### Desempenho

Uma chamada de RPC por página (lista + KPIs juntos), mais três leituras pequenas
de opções em paralelo — todas só leitura: `listAdminBases` é um `select` em
`bases`; `listAdminExperiences` chama `admin_list_experiences` (`stable`) e lê
`experiences` e `bases`; as opções de instrutor são um `select` em
`admin_users`. Nenhuma consulta por linha. Paginação no banco
(`limit`/`offset`). Sem cache compartilhado (`force-dynamic`). Nenhum índice
novo. Medição com volume sintético em `tests/session-history-admin.test.ts`.

## Detalhamento e gestão (F3)

**Sem migration e sem mudança em funções SQL.** A F3 usa só os contratos da F1:
`admin_session_history_detail`, `admin_session_history_eligible_instructors`,
`admin_session_instructors_set`, `admin_session_outcome_record` e
`admin_session_notes_update`. As RPCs de lote não são usadas
pela F3; a de situação ganhou tela na [F4-A](#f4-a).

### Flags

| Flag | Liga | Depende de |
| --- | --- | --- |
| `SESSION_HISTORY_ADMIN_ENABLED` | listagem (F2) | — |
| `SESSION_HISTORY_DETAIL_ENABLED` | página de detalhe e as escritas feitas nela | a flag da listagem |
| `SESSION_HISTORY_WRITE_ENABLED` | qualquer escrita (edição rápida na listagem; no detalhe, junto com a anterior) | a flag da listagem |

Todas são de servidor e só valem com o valor exato `true`. Sem a flag da
listagem, as duas novas não têm efeito. Desligadas, a página de detalhe e as
rotas respondem **404**, e a listagem não mostra o link "Ver detalhes" nem o
botão de editar instrutores. Para desligar, basta apagar a variável e publicar
de novo: nada fica gravado.

### Permissões

| Papel | Leitura (detalhe, contatos, copiar, WhatsApp) | Escrita |
| --- | --- | --- |
| ADMIN | sim | sim |
| OPERATOR | sim | não (403; os botões nem aparecem) |
| INSTRUCTOR | não (vai para a área do instrutor) | não |
| Sem sessão ou conta desativada | não (401 / login) | não |

O ator vem **sempre** da sessão do servidor (`authorizeAdminApi` /
`requireAdmin`). Corpos com `actorId`, `p_actor_id` ou qualquer chave
desconhecida são recusados com 400. As escritas exigem a mesma origem (`Origin`
igual ao host), a mesma proteção das outras rotas do painel.

### Rotas

| Método e rota | Flags | Papel |
| --- | --- | --- |
| `GET /admin/historico/[sessionId]` | listagem + detalhe | ADMIN, OPERATOR |
| `GET /api/admin/session-history/eligible-instructors` | listagem + escrita | ADMIN |
| `GET /api/admin/session-history/[id]/state` | listagem + escrita | ADMIN (só revisões e instrutores, sem dados pessoais) |
| `PUT /api/admin/session-history/[id]/instructors` | listagem + escrita | ADMIN |
| `POST /api/admin/session-history/[id]/outcome` | listagem + detalhe + escrita | ADMIN |
| `PUT /api/admin/session-history/[id]/notes` | listagem + detalhe + escrita | ADMIN |

Não existe endpoint público de contatos. Os telefones só aparecem na página de
detalhe, que é renderizada no servidor para quem passou pelo `requireAdmin`.
Todas as respostas são `no-store`.

### Instrutores na listagem

- Popover no desktop e folha inferior no celular, com marcação de vários
  instrutores, busca (a partir de 7 opções) e papel opcional ("Responsável" ou
  "Apoio").
- A lista vem de `admin_session_history_eligible_instructors`, carregada uma
  vez por página. **Elegibilidade (contrato da F1, conferido no SQL e em
  teste por papel):**
  - podem receber **novo** vínculo: `is_active and role in ('ADMIN', 'INSTRUCTOR')`.
    ADMIN ativo (Rudah, Marcelo) pode ser instrutor de uma turma;
  - OPERATOR e qualquer conta desativada não recebem novo vínculo. O banco
    recusa com `INSTRUCTOR_NOT_ELIGIBLE`, mesmo que o pedido seja forçado;
  - vínculos já existentes são preservados quando a pessoa é desativada ou muda
    de papel: continuam na turma, marcados, e podem ser mantidos;
  - só ADMIN ativo edita os vínculos (`is_active_owner_admin`).
- **Remover exige motivo**, de 3 a 500 caracteres. A remoção é lógica: a F1
  guarda quem saiu, quando, por quem e por quê.
- Instrutor desativado continua vinculado e aparece marcado como
  "desativado". Ele pode ser mantido, mas não pode ser incluído de novo.
- **Depois de salvar, a listagem é relida do banco na mesma URL** (recarga de
  documento, `location.reload()`):
  - o banco é a única referência. Total, páginas, linhas e indicadores vêm de
    uma única chamada de `admin_session_history_list`, a mesma da F2. Não há
    conta no navegador nem consulta por linha;
  - filtros e página são os da URL. A turma que saiu do recorte some, as
    seguintes sobem e a página não fica vazia enquanto houver turmas depois
    dela. Se a página deixou de existir (por exemplo, ao editar a última turma
    da última página), o servidor mostra "Esta página não tem mais turmas" com
    "Ir para a última página";
  - documento, e não `router.refresh()`, pelo mesmo motivo do PR #95: a
    navegação do Next na mesma rota do histórico travava;
  - o aviso do que foi salvo e a posição de rolagem atravessam a recarga em
    `sessionStorage`, só na mesma URL e por até 15 segundos.

  A alternativa considerada, uma rota JSON que devolvesse o recorte para
  atualizar a tela sem recarregar, duplicaria no navegador a renderização dos
  estados vazio e de página além da última, que hoje é feita uma vez só no
  servidor.
- **Conflito de revisão** acontece quando outra pessoa salvou antes:
  - o editor **continua aberto** e mostra quem está vinculado agora, com a
    revisão nova;
  - o rascunho fica marcado e nada é gravado;
  - a pessoa decide: salva de novo, o que exige motivo se isso remover quem a
    outra pessoa vinculou, ou usa "Usar a lista atual";
  - a listagem não muda durante o conflito. Só quando o editor é fechado ou
    salvo é que ela é relida, e aí a turma pode sair do recorte.
- **Resultado desconhecido** é quando a rede cai, a resposta não chega ou vem
  5xx/408. Nesse caso:
  - a tela mostra "Não foi possível confirmar o resultado da operação. Confira o
    estado atual da turma antes de tentar novamente.";
  - em seguida consulta `/state` e mostra quem está vinculado agora (por
    exemplo, "o estado atual já corresponde à sua escolha");
  - nada é repetido automaticamente;
  - a revisão antiga protege contra duplicidade: se a gravação tiver entrado,
    repetir com ela dá conflito.

  Só uma recusa explícita (4xx) permite dizer "nada foi gravado". A mesma regra
  vale para validação, revisão e observações (`classifyMutationResponse`).

### Página de detalhe

- Mostra:
  - os números atuais;
  - os participantes: nome completo do titular, telefone completo, pessoas,
    acompanhantes sem cadastro individual e presença no formato `4/4`, `2/4`,
    `0/4` ou "Sem registro";
  - os instrutores, ativos e removidos (removidos com o motivo);
  - a situação, com as fotografias;
  - as observações;
  - a linha do tempo.
- "Voltar ao histórico" volta à listagem com os mesmos filtros. O endereço de
  volta (`?voltar=`) só aceita `/admin/historico?...` com caracteres seguros e
  até 1000 caracteres. Qualquer outro valor vira `/admin/historico`, então não
  há como redirecionar para fora do painel.

### Contatos

- O telefone é normalizado para exibição e cópia no formato internacional
  (`+5561999990000`), sem duplicar o código do país.
- Número brasileiro: DDD da lista da ANATEL (67 códigos), celular com 9
  dígitos começando por 9 ou fixo com 8 dígitos começando de 2 a 5.
- Número estrangeiro só é reconhecido com `+` ou `00` explícito. Um número sem
  prefixo que não forma um brasileiro válido **não** ganha `+55`: aparece como
  "formato não reconhecido — sem link", com o texto gravado visível para
  leitura manual. O número estrangeiro aparece com o selo "internacional".
- Limitação: sem `+`, um número estrangeiro que por acaso forme um brasileiro
  válido (DDD existente e tamanho certo) é lido como brasileiro. As reservas
  atuais gravam sempre `+55…`, então isso só afeta registros antigos digitados à
  mão.
- **Formato não é existência:** o sistema confere só o formato. Ele não sabe se
  o número existe, se é da pessoa ou se tem WhatsApp, e o botão diz isso no
  texto de ajuda.
- No celular, o número aparece inteiro (sem corte), com copiar e WhatsApp
  abaixo dele.
- OPERATOR vê nome e telefone completos, copia e abre o WhatsApp. Não consegue
  nenhuma escrita: 403 nas rotas e `ADMIN_FORBIDDEN` direto no banco.
- Sem telefone, a tela mostra "Telefone não informado".
- O botão do WhatsApp abre
  `https://wa.me/<dígitos>?text=Olá%2C%20tudo%20bem%3F%20Aqui%20é%20da%20Alma%20Azul%20Academy!%20🌊`
  (a mensagem vai codificada) em nova aba, com `noopener noreferrer`.
- Nada é enviado automaticamente, nada é exportado e não há integração com a
  API do WhatsApp.

### Validação da situação

1. Antes do fim da turma, o botão não aparece e a RPC também recusa a
   validação.
2. A pessoa escolhe "Realizada" ou "Não realizada"; para "Não realizada", também
   escolhe o motivo da lista da F1.
3. Uma **prévia** mostra os números que serão fotografados, avisos (turma sem
   reservas marcada como realizada, ausência de presença registrada, validação
   retroativa etc.) e exige a confirmação "Confirmo a situação e os números
   acima".
4. A gravação usa a impressão digital lida na prévia.
   - Se os dados mudaram nesse meio tempo (`SESSION_DATA_CHANGED`, por exemplo
     um check-in feito agora), nada é gravado: a tela mostra os novos números
     ("era X") e pede uma nova confirmação.
   - Se outra pessoa validou antes (`SESSION_OUTCOME_CHANGED`), a tela mostra a
     situação e a revisão atuais e volta à escolha. A escolha é mantida quando
     ainda faz sentido; com a turma já validada, passa a exigir motivo de
     revisão.
   - Nos dois casos, a resposta traz o estado inteiro (números, impressão
     digital, evidências contrárias, status comercial, situação, revisão e
     "mudou desde a validação"). A tela troca tudo de uma vez
     (`outcomeAfterChange`), recalcula os avisos só com esse estado e desfaz a
     confirmação. "Realizada" numa turma que passou a cancelada é desfeita.
   - Resultado desconhecido: a tela consulta o estado. Se a revisão da situação
     mudou, avisa que a gravação provavelmente entrou e pede para recarregar. Se
     não mudou, mostra os números atuais para uma nova confirmação. Nunca grava
     sozinha.
5. **Revisar** uma validação exige motivo. Toda versão continua guardada; nenhuma
   fotografia é apagada.

Cada fotografia mostra a versão, se é a vigente ou foi substituída, quem validou
e quando. Também aparecem:

- o selo **retroativa**, quando a validação foi feita depois do dia da
  experiência; os números são os do momento da validação;
- a comparação "na validação × atual", com "mudou" em destaque;
- "Capacidade original: não comprovada" quando não há registro de criação.

### Observações

- Texto interno com até 2000 caracteres, contador e uma orientação: não
  registrar dados sensíveis de clientes.
- Para limpar, basta salvar o texto vazio.
- Em caso de conflito, a pessoa escolhe entre "Usar o texto atual" e "Manter o
  meu e salvar".
- Resultado desconhecido: a tela consulta o texto atual. Se for igual ao seu,
  avisa; se for diferente, mostra os dois para você decidir.

### Linha do tempo

- Vem das últimas 100 entradas de auditoria que a RPC devolve. A tela avisa
  quando o limite é atingido.
- A auditoria da F1 não guarda identificador de operação nas edições avulsas
  de instrutores. Só existem o instante da transação, o **nome** do autor e, nos
  lotes, o `batchId`. Por isso:
  - "mesma operação em lote" aparece só quando os eventos têm o mesmo `batchId`;
  - eventos avulsos no mesmo instante ficam juntos visualmente, com o texto
    "registrados no mesmo instante (a auditoria não identifica se foram uma
    única operação)";
  - o nome do autor não entra no agrupamento, porque nomes iguais não são
    necessariamente a mesma pessoa. Quando os nomes diferem, cada evento mostra
    o seu.
- A tela não inventa ordem. Operações com o mesmo horário aparecem marcadas
  como simultâneas. A sequência só é mostrada quando o próprio dado a traz
  (revisão das observações ou versão da fotografia).

### Correção de 18/12/2026 — validação recusada em produção

Na primeira validação real, as três tentativas falharam com
`permission denied for table session_operational_snapshots` (403 do PostgREST,
500 no painel, nada gravado). Causa: os gatilhos de totais da fotografia são
adiados para o COMMIT e, em produção (PostgreSQL 17.6), rodam com o papel corrente
nesse momento — o `service_role` —, que por desenho não acessa as tabelas do
histórico. O PGlite e o PostgreSQL do CI rodam o gatilho adiado com o papel que
enfileirou o evento, por isso os testes passavam.

Correção (migration `202612180001`): a função `session_operational_snapshot_totals_check`
passa a ser `SECURITY DEFINER` com `search_path = public, pg_temp` (todos os objetos da função são qualificados por `public.`). Mesma regra; nenhum
privilégio novo. O teste `tests/session-history-deferred-triggers.test.ts` confere
no catálogo que todo gatilho adiado das tabelas do histórico roda como o dono e
que os papéis da API seguem sem acesso direto (sem a migration, ele falha).

### Limitações (contratos da F1)

- Na primeira entrega da F3, este documento dizia que a lista de elegíveis
  incluía OPERATOR. **Estava errado:** o SQL da F1 filtra `role in ('ADMIN',
  'INSTRUCTOR')`, e o teste por papel confirma isso.
- As mudanças de instrutores não guardam revisão nem identificador de operação
  por evento (fora dos lotes). A linha do tempo não afirma que são a mesma
  operação.
- A auditoria devolvida tem no máximo 100 entradas.

Nenhuma dessas limitações exige mudança no banco para a F3.

### Testes

- `tests/session-history-f3.test.ts` (32 testes) cobre:
  - flags e papéis, inclusive tentativa de se passar por outro ator;
  - instrutores (remoção com motivo, desativados, conflito);
  - contatos e normalização;
  - validação (prévia, `SESSION_DATA_CHANGED`, revisão);
  - observações, linha do tempo, retorno seguro e indicadores locais.
- Os testes rodam contra as RPCs reais em PGlite.
- `tests/session-history-f3-concurrency.test.ts` roda só no CI, em Postgres
  real (`TEST_DATABASE_URL`):
  - dois administradores salvando instrutores ao mesmo tempo dão um 200 e um 409
    com o estado atual;
  - duas validações simultâneas geram uma única fotografia;
  - uma validação durante um check-in em aberto espera e devolve
    `SESSION_DATA_CHANGED`, sem fotografia;
  - observações concorrentes.

### Homologação isolada

A homologação foi feita em um build de produção local (`next build` e
`next start`):

- banco PGlite em memória com **todas** as migrations e dados fictícios
  (pessoas "Exemplo", telefones inventados, domínio `exemplo.test`);
- autenticação substituída por um cookie fictício;
- tudo isso só no `.claude/` local, ignorado pelo git. Nada do ambiente de teste
  entrou no commit, e nada conversou com o Supabase.

São 14 cenários, mais 3 capturas extras, sem erro de console. O telefone copiado
é o internacional (`+55…`).

### Publicação (precisa de autorização)

Não há migration. Para publicar:

1. Mergear o PR.
2. Ligar, só em Production, `SESSION_HISTORY_DETAIL_ENABLED=true`. Isso libera
   só a leitura.
3. Depois de conferir, ligar `SESSION_HISTORY_WRITE_ENABLED=true`.

Rollback: apagar as flags e publicar de novo. As gravações já feitas continuam
no banco.

### Proposta de backup (não aplicada — decisão separada antes de ligar a escrita)

As escritas da F3 criam dados operacionais que não existem em nenhum outro lugar
(vínculos, validações com fotografia, observações). O projeto está no plano
**Free**, que não tem backup automático: a documentação do Supabase recomenda
que projetos Free exportem os dados regularmente com `supabase db dump` e
guardem cópias fora da plataforma. Nada abaixo foi executado. Não houve
exportação, automação, segredo criado nem mudança no Supabase.

#### Opção A — backup lógico próprio

| Item | Proposta |
| --- | --- |
| Viabilidade no Free | Sim: é o caminho que o próprio Supabase indica para o Free. |
| Conexão | **Session pooler** (`aws-…pooler.supabase.com:5432`, usuário `postgres.<ref>`), que é IPv4 e funciona a partir do GitHub Actions sem o add-on de IPv4. A senha é a do banco, guardada só como segredo. |
| Ferramenta | **Supabase CLI** (`supabase db dump`), que roda `pg_dump` excluindo os schemas gerenciados pelo Supabase. Um `pg_dump` cru traz internos da plataforma e dá erro de permissão na restauração. São três arquivos por execução: `--role-only`, o schema (padrão) e `--data-only`. |
| Escopo | Schema `public` inteiro (estrutura e dados), porque as tabelas do histórico dependem de `sessions`, `experiences` e `bases`, de `reservations`/`check-ins` (os números das fotografias), de `admin_users` e de `admin_audit_log` (a trilha). Também os dados de `auth.users`, que as FKs de `admin_users` exigem; um dump só das quatro tabelas do histórico **não** se restaura sozinho. Ficam fora o Storage (arquivos) e os segredos do Vault, que são outro escopo. |
| Frequência | Diária, de madrugada (BRT), e também manual antes de cada migration. |
| Retenção | 30 diários, mais 12 mensais (o do dia 1). |
| Armazenamento externo | Bucket privado fora do Supabase e fora do GitHub: Cloudflare R2 ou Backblaze B2. Credencial só de escrita para o workflow; a exclusão por retenção fica numa regra de ciclo de vida do bucket. |
| Criptografia | Os arquivos são cifrados com `age` **dentro** do runner, antes de sair, usando só a chave pública. A chave privada fica fora do GitHub (gerenciador de senhas do Rudah, mais uma cópia offline). O provedor do bucket nunca vê dado em claro. Isso importa porque o dump contém nomes, telefones e e-mails de clientes e da equipe. |
| Segredos | GitHub Actions: `SUPABASE_DB_URL` (session pooler), credencial do bucket só de escrita e chave pública `age`. Nada no repositório, nada em log (`set +x`, sem `echo`). Rotacionar a senha do banco se o workflow for desativado. |
| Custo | Perto de US$ 0/mês: alguns MB por dia cabem no gratuito do R2/B2 e nos minutos do Actions. |
| Monitoramento | O workflow falha alto: o e-mail de falha do GitHub vai para a conta da Alma Azul. Um passo confere tamanho mínimo e contagem de linhas das tabelas-chave, comparando com a execução anterior. Uma verificação semanal confirma que o arquivo mais recente tem menos de 26 h. Falha 2 dias seguidos vira alerta para decidir. |
| RPO | Até 24 h de perda; menos se houver dump manual antes de mudanças grandes. |
| RTO estimado | 1–3 h para ter o banco de volta num projeto novo (baixar, decifrar, restaurar papéis, schema e dados, conferir e apontar as variáveis). Não inclui DNS nem Storage. |

**Restauração (procedimento):**

1. Baixar o trio mais recente e decifrar com a chave privada.
2. Num Postgres **descartável** (local ou de CI, nunca a produção), restaurar na
   ordem papéis → schema → dados com `psql --single-transaction`, gatilhos de
   replicação desligados nos dados, como na documentação do Supabase.
3. Rodar o postcheck da F1 e comparar as contagens de `sessions`,
   `reservations`, `admin_users`, `admin_audit_log` e das quatro tabelas do
   histórico com o relatório gravado no backup.
4. Só depois, se for um desastre real, restaurar num projeto Supabase novo.

**Recuperabilidade se prova restaurando**, não pela existência do arquivo.
Proposta: um teste de restauração mensal automatizado no CI, em Postgres
descartável, com o último backup. Ele registra data, tamanho, contagens e
resultado do postcheck. Um backup que não passou nesse teste não conta como
backup.

#### Opção B — Supabase Pro

| | A — lógico próprio | B — Pro |
| --- | --- | --- |
| Custo | ~US$ 0 | US$ 25/mês (inclui US$ 10 de crédito de compute); PITR é add-on de ~US$ 100/mês por 7 dias de janela, fora do teto de gastos |
| Retenção | 30 diários e 12 mensais (definida por nós) | 7 dias de backups diários; PITR conforme contratado |
| RPO | 24 h | 24 h (diário) ou segundos (PITR) |
| RTO | 1–3 h, manual | Restauração pelo painel, no mesmo projeto (sobrescreve o estado atual) |
| Onde fica | Fora do Supabase (protege contra perda da conta ou do projeto) | Dentro do Supabase |
| Criptografia | Chave nossa, antes de sair | Do provedor, em repouso |
| Limitações | Depende de manter o workflow e testar a restauração; a senha do banco vira segredo do Actions | Não protege contra perda da conta; 7 dias é pouco para erro descoberto tarde; download dos backups físicos tem restrições |

**Recomendação:** a **A** antes de ligar a escrita da F3, com o primeiro teste
de restauração aprovado. Reavaliar a **B** (talvez com PITR) se o volume
operacional crescer. As duas se complementam. Os preços foram consultados em
09/12/2026 e devem ser conferidos na
[página de preços do Supabase](https://supabase.com/pricing) no dia da decisão.

Fontes:

- [Backups do Supabase](https://supabase.com/docs/guides/platform/backups)
- [Backups automatizados com GitHub Actions](https://supabase.com/docs/guides/deployment/ci/backups)
- [Conexões e pooler](https://supabase.com/docs/guides/database/connecting-to-postgres)
- [Uso do PITR](https://supabase.com/docs/guides/platform/manage-your-usage/point-in-time-recovery)
- [Restauração fora da plataforma](https://supabase.com/docs/guides/self-hosting/restore-from-platform)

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
- `tests/session-history-admin.test.ts` (F2; regras puras, PGlite e código):
  flag ligada/desligada, filtros da URL (padrão, ida e volta, página 1 ao
  mudar, inválidos descartados com aviso, limite de página), dias e meses de
  Brasília perto da meia-noite, só chaves do contrato para a RPC, contrato da
  resposta (campos desconhecidos e dados de cliente descartados, somas
  conferidas), indicadores com "—" sem base, mensagens de erro, opções de
  instrutor com desativados; contra a RPC real: situações, presença parcial,
  "sem informação" ≠ ausência, divergência da fotografia, KPIs iguais em todas
  as páginas, filtros, histórico antigo alcançável, agendada/em andamento só
  com "todas", recorte vazio, papéis (ADMIN e OPERATOR leem; INSTRUCTOR,
  desconhecido e ADMIN desativado recusados), tudo em transação somente
  leitura sem escrita, trava ou expiração de pré-reserva; exclusão com
  histórico (409 explicado), sem histórico (apaga) e com reservas (arquiva);
  volume de 3.000 turmas; e contratos de código (portas da rota, menu atrás da
  flag, nenhuma escrita, nenhuma tabela do histórico lida direto, nenhum botão
  ou link para página inexistente, nenhum dado de cliente).
- `tests/session-history-admin-volume.test.ts` (Postgres real, obrigatório no
  CI): 20.000 turmas e 40.000 reservas; tempo da página no início, meio e fim
  da paginação e com filtros de mês, sem instrutor e por instrutor.
- `tests/session-history-filters-sync.test.ts` (PR #95): URL canônica do
  rascunho, ida e volta, rascunho nascido da URL validada, campos controlados,
  contrato da navegação por documento (inclusive o bloqueio de envio repetido),
  chave do formulário por URL e item do menu (só o Histórico por documento).

### Fixture de cupons dependente do fuso (PR #95)

O CI do PR #95 (run 48206269661) reprovou `coupon-rate-limit` ("recusas que
contam"): `LIMITE-4` respondeu 200 em vez de 422. A fixture usava
`current_date - 1` e `current_date + 5`. `current_date` segue o fuso da sessão
do banco, que é UTC no CI, enquanto a regra comercial compara com
`coupon_today()` = `(now() at time zone 'America/Sao_Paulo')::date`. Entre 21:00
e 23:59 de Brasília as duas datas diferem. Nessa janela o cupom "vencido ontem"
pela data UTC ainda é válido em Brasília. O CI rodou às 22:38 BRT.

A regra comercial está certa e não mudou. Só as fixtures passaram a usar
`public.coupon_today() - 1` e `+ 5`. Para isso, `tests/coupon-validity-timezone.test.ts`:

- fixa o relógio no instante da falha (`tests/support/coupon-midnight-clock.ts`)
  e o fuso da sessão em UTC;
- reproduz a falha com a fixture antiga e mostra que a nova vence o cupom de fato;
- confere as bordas da meia-noite em UTC e em Brasília;
- garante que o arquivo não volte a usar `current_date`.

<a id="f4-a"></a>
## Validação em lote (F4-A)

**Sem migration e sem mudança em funções SQL.** Usa a listagem da F1
(`admin_session_history_list`) e a RPC de lote da F1
(`admin_session_outcome_batch`). O lote de instrutores
(`admin_session_instructors_batch`) é usado pela [F4-B](#f4-b).

### Flag e tamanho do lote

| Variável | Efeito | Padrão |
| --- | --- | --- |
| `SESSION_HISTORY_BATCH_ENABLED` | liga a tela, as rotas e o botão "Validar em lote" | desligada |
| `SESSION_HISTORY_BATCH_MAX_SIZE` | máximo de experiências por lote (1 a 100) | **5** |

A flag exige também as três da F2/F3 (listagem, detalhe e escrita). Um valor
inválido de tamanho volta para 5: nunca aumenta o limite. O limite é conferido
no servidor, não só na tela.

### Rotas (só ADMIN; 404 sem as flags)

| Método e rota | O que faz |
| --- | --- |
| `GET /admin/historico/validar-lote` | tela; todo o histórico por padrão |
| `POST /api/admin/session-history/batch/preview` | números, avisos e sugestão; não grava |
| `POST /api/admin/session-history/batch/apply` | grava o lote confirmado |

### Grupos

| Grupo | Critério | No lote |
| --- | --- | --- |
| Com presença | presentes > 0 | sugere "Realizada" |
| Sem reservas confirmadas | nenhuma reserva confirmada | sugere "Não realizada", com motivo |
| Reservas sem presença | reserva confirmada, nenhum presente | **não entra**: link para validar na página da experiência |
| Já validadas | situação registrada | não entra; identificada com selo |

O terceiro grupo inclui a turma em que só foram registradas ausências. Turmas
canceladas no cadastro, em andamento ou futuras não aparecem.

O motivo "Sem participantes" só vem preenchido quando nenhuma reserva saiu da
turma. Se houve transferência, Stand-by ou cancelamento, o ADMIN escolhe.

### Regras conferidas no servidor antes de gravar

1. `confirmed: true` e só as chaves do contrato; a revisão esperada é sempre 0,
   definida no servidor (o lote só faz a primeira validação).
2. Um ensaio na RPC com as mesmas impressões digitais. Se algo mudou, ou se a
   turma já foi validada: 409 com a lista das turmas.
3. Só grava "Realizada" com presença e "Não realizada" sem reservas
   confirmadas; o resto responde 422.
4. A gravação repete a impressão digital. Uma mudança entre o ensaio e a
   gravação faz a RPC recusar tudo (`BATCH_REJECTED`).

O lote é **uma transação: grava tudo ou nada**. Por isso o progresso na tela
mostra etapas (conferir, gravar, reler) e não uma contagem por turma. Se a
resposta se perder, a tela relê o banco e diz o que aconteceu; nunca repete o
pedido sozinha. O resumo final traz o `batchId`, o mesmo das fotografias e da
auditoria.

### Avisos

Transferidas, Stand-by, aguardando reagendamento e participantes sem registro
vêm da prévia da F1. As reservas canceladas são contadas à parte, lendo só o id
da turma. Se essa contagem falhar, a prévia falha: o aviso não some em silêncio.

### Desligar e reverter

Apagar a flag e publicar de novo. As validações já gravadas continuam válidas;
uma correção é feita na página da experiência, com motivo (F3).

### Evidências

- `tests/session-history-batch.test.ts`: regras, URL, grupos, avisos, permissões,
  tudo ou nada, recusas e dados comerciais intactos (PGlite, RPCs reais).
- `tests/session-history-batch-concurrency.test.ts` (PostgreSQL real,
  obrigatório no CI): lotes simultâneos em ordem inversa, check-in aberto
  durante o lote e lote de 100 turmas.

<a id="f4-b"></a>
## Recuperação de instrutores por check-in (F4-B)

**Sem migration e sem mudança em funções SQL.** Usa a listagem e a RPC de lote
de instrutores da F1 (`admin_session_instructors_batch`), com a origem
`BACKFILL`, que a F1 já previa. A planilha é assunto da [F4-C](#f4-c).

### Flag e tamanho do lote

| Variável | Efeito | Padrão |
| --- | --- | --- |
| `SESSION_HISTORY_INSTRUCTOR_RECOVERY_ENABLED` | liga a tela, as rotas e o botão "Recuperar instrutores" | desligada |
| `SESSION_HISTORY_INSTRUCTOR_RECOVERY_MAX_SIZE` | máximo de experiências por lote (1 a 100) | **5** |

Exige as flags de listagem, detalhe e escrita. É independente da flag e do
limite da F4-A.

### Rotas (só ADMIN; 404 sem as flags)

| Método e rota | O que faz |
| --- | --- |
| `GET /admin/historico/recuperar-instrutores` | tela; todo o histórico por padrão |
| `POST /api/admin/session-history/instructor-recovery/preview` | evidências, sugestão e quem pode ser vinculado; não grava |
| `POST /api/admin/session-history/instructor-recovery/apply` | grava os vínculos confirmados |

### Evidência e grupos

A evidência é quem registrou a presença (`reservations.checked_in_by`) das
reservas confirmadas com pelo menos um presente. Só são lidos o id da turma e o
id de quem registrou.

| Grupo | Critério | Na conferência |
| --- | --- | --- |
| Um instrutor | um único INSTRUCTOR registrou check-ins | vem marcado como sugestão |
| Vários instrutores | mais de um INSTRUCTOR | ninguém vem marcado |
| Só administrador | só quem não é INSTRUCTOR | nome como informação; ninguém vem marcado |
| Sem evidência | nenhum check-in | não entra; fica para a F4-C |
| Já com instrutor | há vínculo ativo | não entra |

Em qualquer grupo o ADMIN pode desmarcar, marcar vários e acrescentar outros
instrutores ativos. O papel (principal ou auxiliar) não é definido aqui.
Experiências ainda sem situação validada podem receber instrutores.

### Regras conferidas no servidor antes de gravar

1. `confirmed: true`, pelo menos um instrutor por turma, só chaves do contrato.
2. Um ensaio da RPC com a lista **vazia**: o que ela "removeria" são os vínculos
   ativos. Se houver algum, ou se a revisão mudou: 409 e nada é gravado.
3. Turma sem evidência de check-in: 422.
4. A gravação leva a mesma revisão. Um vínculo criado no meio faz a RPC recusar
   o lote inteiro. Por isso o lote nunca altera nem remove um vínculo.

### Origem e auditoria

Cada vínculo guarda `source = BACKFILL`, o `batch_id` e a evidência, montada no
servidor:

- quem fez check-in: `kind = CHECKIN_AUDIT`, com o número de reservas e se foi
  instrutor ou administrador;
- quem o ADMIN acrescentou sem ter check-in: `kind = ADMIN_NOTE`.

A auditoria registra um `SESSION_INSTRUCTOR_ADDED` por vínculo, com o ator, o
motivo "Recuperação histórica por check-in", a origem e o `batchId`.

### Desligar e corrigir

Apagar a flag e publicar de novo. Um vínculo errado é corrigido na página da
experiência, com motivo (F3); o registro anterior fica no histórico.

### Evidências

- `tests/session-history-recovery.test.ts` (PGlite, RPCs reais).
- `tests/session-history-recovery-concurrency.test.ts` (PostgreSQL real,
  obrigatório no CI): lotes simultâneos, edição manual no meio do lote e lote de
  100 turmas.

<a id="f4-c"></a>
## Recuperação de instrutores pela planilha (F4-C)

**Sem migration, sem mudança em funções SQL e sem conexão com o Google Drive.**
O ADMIN exporta a aba "Aulas" da planilha de controle em CSV e escolhe o arquivo
em `/admin/historico/recuperar-instrutores/planilha`. A gravação é a mesma da
F4-B (origem `BACKFILL`, tudo ou nada).

### Flag e tamanho do lote

| Variável | Efeito | Padrão |
| --- | --- | --- |
| `SESSION_HISTORY_INSTRUCTOR_SHEET_ENABLED` | liga a tela, as rotas e o botão "Usar a planilha" | desligada |
| `SESSION_HISTORY_INSTRUCTOR_SHEET_MAX_SIZE` | máximo de experiências por lote (1 a 100) | **5** |

Exige a F4-B ligada. O limite é independente dos outros lotes.

### Rotas (só ADMIN; 404 sem as flags)

`POST /api/admin/session-history/instructor-sheet/{match,preview,apply}`: cruzar,
conferir e gravar. Só `apply` grava. O servidor refaz a correspondência a cada
chamada, com os dados atuais.

### Privacidade

O CSV é lido no navegador. Só vão para o servidor o número da linha, a data, o
instrutor, o tipo e a quantidade. Nome de aluno, valores e observações não saem
do computador. As linhas não são guardadas; recarregar a página pede o arquivo.

### Leitura

- Tipos: I = Imersão, S = Remada Sunset, N = Nascer do Sol, L = Lua Cheia,
  RC = Rotas do Cápsula. A, AP, V, M, LIMP, % e SALDO são ignorados.
- Linha sem tipo, com tipo desconhecido, sem quantidade ou com data inválida é
  **incompleta**: fica fora e o número dela aparece na tela.
- Data sem ano só vale se a coluna auxiliar "Chave dia+instrutor" confirmar o dia.
- O nome precisa ser o nome completo de uma conta, ou um primeiro nome que só uma
  conta tenha. Na dúvida, ninguém é escolhido.

### Correspondência

A planilha não tem horário nem base: a chave é **data + tipo**. O total do dia
conta as turmas encerradas com reserva confirmada, inclusive as já vinculadas, e
não conta as validadas como não realizadas.

| Grupo | Critério | Na conferência |
| --- | --- | --- |
| Exata | todos com quantidade igual ao total do dia | vêm marcados como sugestão |
| Parcial | alguém com quantidade menor, ou turmas do tipo nas duas bases | ninguém vem marcado |
| Divergente | quantidade maior, pessoa sem conta ou desativada, ou instrutor que fez check-in e não está na planilha | ninguém vem marcado; o motivo aparece |
| Sem linha | houve reserva, mas a planilha não tem o dia e tipo | não entra |

Todas as experiências sem instrutor entram no cruzamento, com ou sem check-in, e
as duas origens aparecem juntas. As que já têm instrutor não entram, com a mesma
proteção da F4-B.

### Origem e auditoria

- Está na planilha: `kind = CSV`, com as linhas, a forma de correspondência e, se
  houver, a nota do check-in.
- Só fez check-in: evidência da F4-B (`CHECKIN_AUDIT`).
- Nenhum dos dois: `kind = ADMIN_NOTE`.

A auditoria registra um `SESSION_INSTRUCTOR_ADDED` por vínculo, com o motivo
"Recuperação histórica pela planilha de controle de aulas" e o `batchId`.

### Evidências

- `tests/session-history-sheet.test.ts` (PGlite, RPCs reais).
- `tests/session-history-sheet-concurrency.test.ts` (PostgreSQL real, obrigatório
  no CI).

<a id="f5"></a>
## F5 — Relatório dos instrutores

`/admin/historico/instrutores`, só ADMIN e só leitura. Flag
`SESSION_HISTORY_INSTRUCTOR_REPORT_ENABLED`, desligada por padrão; exige também o
histórico e o detalhe ligados. Desligada, a página e a exportação respondem 404.
Não precisa de migration. Para desligar, apague a variável e refaça o deploy.

### Regras dos totais

- Experiências, horas e participantes somam só as validadas como **realizadas**.
  A validar, não realizadas e canceladas sem validação aparecem à parte.
- Em conjunto, a experiência conta uma vez no total geral e uma vez para cada
  instrutor. As linhas dos instrutores não devem ser somadas.
- Horas vêm da duração cadastrada na turma, não do tempo medido.
- Validadas usam a **fotografia vigente**. Se os dados mudaram depois, a tela
  mostra os dois números e o total segue a fotografia. Sem validação, valem os
  dados atuais.
- Participante sem informação de presença tem coluna própria e nunca conta como
  presente.
- Os instrutores são os vínculos ativos de hoje, não os da data da validação.
- O dia e o mês são os de Brasília.

### Relatório parcial

Fica parcial se o período ainda não terminou, se há experiência a validar (com ou
sem reserva) ou se há realizada sem instrutor. A conta é sempre do período inteiro,
mesmo com filtros. Canceladas sem validação aparecem, mas não impedem o estado
"Sem pendências no site". Aulas regulares não fazem parte do relatório.

### Exportação

`GET /api/admin/instructor-report?arquivo=consolidado|individual|detalhado` com os
filtros da página. Filtro inválido é recusado. UTF-8 com BOM, `;` e vírgula
decimal; textos que pareceriam fórmula são neutralizados. O nome termina em
`-parcial` quando há pendência. Não há dado de cliente nem valor em dinheiro.

### Limites e futuro

- Período de até 366 dias; até 2.000 experiências por leitura. Acima disso, a
  página avisa e não exporta.
- As contas usam `ReportActivity`, um formato neutro com `source`. Aulas regulares
  poderão virar outra origem sem refazer os totais.

### Evidências

`tests/instructor-report.test.ts` (regras puras e RPCs reais em PGlite).
