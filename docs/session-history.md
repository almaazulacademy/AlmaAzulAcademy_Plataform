# Histórico de Experiências — fundação de banco (F1), painel (F2) e detalhamento (F3)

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
`admin_session_notes_update`. As RPCs de lote não têm tela nem rota.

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
  vez por página.
- **Remover exige motivo**, de 3 a 500 caracteres. A remoção é lógica: a F1
  guarda quem saiu, quando, por quem e por quê.
- Instrutor desativado continua vinculado e aparece marcado como
  "desativado". Ele pode ser mantido, mas não pode ser incluído de novo.
- Depois de salvar, a linha e os indicadores do recorte se atualizam no lugar,
  sem nova consulta e sem trocar de página. Os filtros e a página continuam os
  mesmos. Se a turma deixa de pertencer ao recorte (por exemplo, quando o filtro
  "sem instrutor" está ligado), ela sai da lista com o aviso "saiu do recorte".
  A navegação por documento do PR #95 continua valendo.
- **Conflito de revisão** acontece quando outra pessoa salvou antes. A tela
  mostra quem está vinculado agora e mantém a escolha de quem estava editando
  para revisar. Nada é sobrescrito sem aviso.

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
- Número brasileiro: DDD válido, celular com 9 dígitos começando por 9 ou fixo
  com 8 dígitos começando de 2 a 5.
- Número estrangeiro só é reconhecido com `+` ou `00` explícito. Um número sem
  prefixo que não forma um brasileiro válido **não** ganha `+55`: aparece como
  "telefone inválido — sem link".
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
     situação atual.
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

### Linha do tempo

- Vem das últimas 100 entradas de auditoria que a RPC devolve. A tela avisa
  quando o limite é atingido.
- Mudanças de instrutores feitas no mesmo instante e pela mesma pessoa formam
  **uma** operação; o banco grava uma linha por instrutor.
- A tela não inventa ordem. Operações com o mesmo horário aparecem marcadas
  como simultâneas. A sequência só é mostrada quando o próprio dado a traz
  (revisão das observações ou versão da fotografia).

### Limitações (contratos da F1)

- A lista de elegíveis traz toda a equipe ativa com acesso ao painel, ADMIN e
  OPERATOR incluídos, e não só quem tem papel INSTRUCTOR. É o contrato da F1 e
  não foi alterado.
- As mudanças de instrutores não guardam revisão por evento. Por isso o
  agrupamento usa o instante da transação e a pessoa que fez a mudança.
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

### Proposta de backup (não aplicada)

As escritas da F3 são dados operacionais novos (vínculos, validações,
observações) que não existem em nenhum outro lugar. Hoje o projeto está no plano
**Free** do Supabase, que **não** tem backup gerenciado acessível.

| | A — backup lógico próprio | B — Supabase Pro |
| --- | --- | --- |
| Como | `pg_dump` diário (GitHub Actions agendado) com a connection string em secret, arquivo cifrado com `age`/GPG antes de sair do runner, guardado em bucket privado (por exemplo Cloudflare R2 ou Backblaze B2) | Backups diários gerenciados pelo Supabase |
| Custo | ~US$ 0–1/mês (armazenamento de poucos MB) | US$ 25/mês por organização; PITR é add-on pago à parte (valor maior, exige compute acima do mínimo) |
| Retenção | definida por nós (ex.: 30 diários + 12 mensais) | 7 dias no Pro; PITR com janela contratada |
| Criptografia | cifrado no runner; chave privada só fora do GitHub | em repouso pelo provedor |
| Granularidade | até 24 h de perda | 24 h (diário) ou segundos (PITR) |
| Risco | depende de manter o workflow; a senha do banco vira secret do GitHub | depende de um único provedor; restauração pelo painel |

**Recomendação:** começar pela **A** antes de ligar a escrita. O custo é quase
zero, a retenção é longa e a cópia fica fora do provedor. Se o volume
operacional crescer, considerar a **B** depois. As duas não se excluem.

Qualquer opção só vale com **teste de restauração**: restaurar mensalmente o
último arquivo em um Postgres descartável (local ou CI), rodar o postcheck da F1
e conferir as contagens das quatro tabelas do histórico, registrando data e
resultado.

Procedimento proposto para a A, que precisa de autorização:

1. criar o bucket e a chave `age`;
2. guardar a connection string e a chave pública como secrets;
3. criar o workflow com `pg_dump --format=custom` e `age -r`;
4. fazer a primeira restauração de teste.

Nada disso foi configurado: nenhum upgrade, nenhuma exportação de dado real e
nenhum serviço novo. Os preços devem ser conferidos na página oficial no dia da
decisão.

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
