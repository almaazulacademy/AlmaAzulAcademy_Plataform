# Banco de dados

[README](../README.md) · [Arquitetura](architecture.md) · [Pagamentos](payments.md) · [Deploy](deployment.md)

## Fonte de verdade documentada

O schema vem de `202608010001_reservation_platform.sql` e `202608010002_admin_dashboard_mvp.sql`. Não foi executada nenhuma consulta ou migration remota para produzir este documento, e a aplicação desses arquivos no ambiente de produção não está confirmada.

Não existe tabela `profiles`. A autorização administrativa usa `admin_users`, ligada diretamente a `auth.users`.

## Compatibilidade com o schema legado

O projeto Supabase existente contém versões legadas de `experiences`, `sessions`, `reservations`, `reservation_status` e `session_status`. A tentativa da migration `202608010001_reservation_platform.sql` falhou porque `CREATE TYPE` ignorou o tipo já existente, mas o restante do arquivo passou a usar labels novos.

`202608020001_legacy_schema_compatibility.sql` prepara esse schema sem apagar tabelas, colunas, dados ou tipos. Os labels são renomeados no próprio enum: `pending` → `PRE_RESERVED`, `confirmed` → `CONFIRMED`, `expired` → `EXPIRED`, `cancelled` → `CANCELLED`; e `scheduled` → `OPEN`, `completed` → `CLOSED`, `cancelled` → `CANCELLED`. `completed` vira `CLOSED` porque representa uma sessão encerrada e não deve reabrir vendas.

Campos editoriais legados são preservados. `summary`, `image_url` e `status` recebem projeções de `short_description`, `cover_image` e `active`. `spots_available` também permanece, mas é somente um snapshot legado: a fonte canônica é `available_spots`, calculada por capacidade menos confirmadas e pré-reservas ainda válidas.

A migration é idempotente e também tolera uma instalação limpa. Se encontrar reservas legadas sem `cpf_hash`, interrompe a transação em vez de inventar dados pessoais. O inventário informado registra zero reservas; essa precondição deve ser reconfirmada imediatamente antes da aplicação.

Para o banco legado específico, a cópia operacional está em `supabase/bootstrap/legacy_schema_compatibility.sql`. Seu corpo SQL é idêntico ao da migration 003, precedido apenas por instruções operacionais. A ordem obrigatória é: backup; inventário; bootstrap manual; validação; migration 001; migration 002; migration 003/reaplicação idempotente; primeiro administrador; testes completos.

## Extensões e tipos

### Extensões

- `pgcrypto`, no schema `extensions`: hash do CPF.
- `pg_cron`: execução automática da expiração.

### Enums

`reservation_status`:

- `PRE_RESERVED`
- `CONFIRMED`
- `EXPIRED`
- `CANCELLED`
- `AWAITING_RESCHEDULE` (adicionado por `202610130001_reservation_status_awaiting_reschedule.sql`; reserva paga, fora da turma original e sem nova data — não ocupa vaga. Ver [reservation-standby.md](reservation-standby.md))

`session_status`:

- `OPEN`
- `CLOSED`
- `CANCELLED`
- `ARCHIVED` (adicionado pela migration `202608040001_session_archived_status.sql`; sessão com histórico de reservas removida pelo admin em vez de excluída — some das páginas públicas e da agenda padrão, mas reservas, pagamentos e relatórios permanecem intactos)

O status de `experiences` é `text` com check para `DRAFT`, `PUBLISHED`, `COMING_SOON` ou `ARCHIVED` (`COMING_SOON` veio com a migration multi-base; só `PUBLISHED` é reservável, e só em base `ACTIVE`).

## Relacionamentos

```text
bases       1 ─── N experiences   (multi-base: ver multi-base.md)
experiences 1 ─── N sessions
experiences 1 ─── N reservations
sessions    1 ─── N reservations
reservations 1 ── N payment_events
```

Exclusões de experiências, sessões e reservas relacionadas usam `ON DELETE RESTRICT` nos vínculos definidos pela migration.

## Tabelas

### Tabelas administrativas da Sprint 4

- `admin_users`: autoriza o UUID do Supabase Auth, nome de exibição, papel `ADMIN`/`OPERATOR` e estado ativo.
- `admin_audit_log`: registra ator, ação, entidade, motivo e metadados das mutações.
- `platform_settings`: singleton com nome da empresa, WhatsApp, email e PIX, consultado como somente leitura pelo MVP.
- `reservation_session_changes`: histórico tipado das trocas administrativas de turma — reserva, sessão anterior, sessão nova, **experiência anterior e experiência nova**, ator, quantidade, valor preservado, preço das duas sessões e motivo opcional. Adicionada pela migration `202608240001_admin_change_reservation_session.sql`, com `on delete restrict` nas FKs para o histórico não sumir junto com uma sessão ou experiência excluída; as duas colunas de experiência vieram em `202608310001_admin_cross_experience_rescheduling.sql`, com backfill das linhas já gravadas.

A migration também adiciona `sessions.internal_notes`, `experiences.image_url` e `experiences.display_order` com limites e índices apropriados.

### `experiences`

Cadastro transacional de experiências.

| Campo | Tipo/restrição | Finalidade |
| --- | --- | --- |
| `id` | `uuid`, PK | Identificador |
| `slug` | `text`, único, obrigatório | Chave usada pela landing e RPC de listagem |
| `title` | `text`, obrigatório | Nome público |
| `summary` | `text`, obrigatório | Resumo usado no fluxo de reserva |
| `status` | `text`, default `PUBLISHED` | `DRAFT`, `PUBLISHED` ou `ARCHIVED` |
| `created_at`, `updated_at` | `timestamptz` | Auditoria básica |

A migration inclui um `upsert` da Imersão Paranoá. Isso cadastra a primeira experiência, sem limitar a tabela a ela.

### `sessions`

Agenda, preço e capacidade de cada edição.

| Campo | Tipo/restrição | Finalidade |
| --- | --- | --- |
| `id` | `uuid`, PK | Identificador da sessão |
| `experience_id` | `uuid`, FK | Experiência proprietária |
| `starts_at` | `timestamptz` | Data e hora de início |
| `duration_minutes` | inteiro positivo | Duração |
| `price_cents` | inteiro não negativo | Preço unitário em centavos |
| `capacity` | inteiro positivo | Limite total de pessoas |
| `status` | `session_status`, default `OPEN` | Disponibilidade operacional |
| `created_at`, `updated_at` | `timestamptz` | Auditoria básica |

A migration também adiciona essas colunas com `ADD COLUMN IF NOT EXISTS` para compatibilidade e associa sessões sem `experience_id` à Imersão Paranoá. A adequação de dados preexistentes ainda deve ser conferida antes da aplicação em produção.

### `reservations`

Dados pessoais, quantidade, ciclo de vida e referência de checkout.

| Campo | Tipo/restrição | Finalidade |
| --- | --- | --- |
| `id` | `uuid`, PK | Identificador interno e `order_nsu` do gateway |
| `public_code` | `text`, único | Código entregue ao participante |
| `idempotency_key` | `uuid`, único | Identifica uma tentativa lógica de criação |
| `experience_id`, `session_id` | FKs obrigatórias | Contexto reservado |
| `status` | `reservation_status` | Ciclo de vida |
| `full_name` | `text` | Nome do participante responsável |
| `cpf_hash` | `text` | SHA-256 do CPF normalizado |
| `cpf_last4` | `char(4)` | Referência limitada para operação futura |
| `phone`, `email` | `text` | Contato informado |
| `quantity` | inteiro de 1 a 20 | Pessoas bloqueadas/confirmadas |
| `unit_price_cents` | inteiro não negativo | Preço capturado no momento da reserva |
| `total_cents` | coluna gerada | `quantity * unit_price_cents` |
| `notes` | `text`, até 500 caracteres | Observações opcionais |
| `expires_at` | `timestamptz` | Fim da retenção de 2 horas |
| `payment_provider` | `text`, opcional | Provedor associado |
| `provider_reference` | `text`, opcional | Referência externa |
| `checkout_url` | `text`, opcional | URL hospedada de pagamento |
| `confirmed_at`, `cancelled_at` | `timestamptz`, opcionais | Marcos de estado |
| `created_at`, `updated_at` | `timestamptz` | Auditoria básica |

O CPF em texto simples é usado somente durante a requisição e a execução da RPC; a migration persiste hash e últimos quatro dígitos.

### `payment_events`

Trilha idempotente dos resultados de pagamento processados.

| Campo | Tipo/restrição | Finalidade |
| --- | --- | --- |
| `id` | `uuid`, PK | Identificador |
| `reservation_id` | FK obrigatória | Reserva relacionada |
| `provider` | `text` | Nome do gateway |
| `provider_event_id` | `text` | ID da transação/evento |
| `event_type` | `text` | `PAYMENT_CONFIRMED` ou `PAYMENT_AFTER_EXPIRATION` no código atual |
| `amount_cents` | inteiro não negativo | Valor retornado e validado |
| `payload` | `jsonb` | Payload e resultado de `payment_check` |
| `processed_at` | `timestamptz` | Momento do processamento |

`provider + provider_event_id` é único, evitando registrar duas vezes o mesmo evento.

## Capacidade e vagas restantes

A função `available_spots(session_id)` implementa:

```text
vagas restantes = capacidade
                 - soma(CONFIRMED)
                 - soma(PRE_RESERVED com expires_at > now())
```

O resultado nunca fica abaixo de zero por causa de `greatest(0, ...)`.

Pré-reservas vencidas deixam de contar na mesma consulta, mesmo antes da próxima execução do cron. Sessões só são listadas quando a experiência está `PUBLISHED`, a sessão está `OPEN`, `starts_at > now()` e existem vagas.

## Criação da pré-reserva e proteção contra overbooking

`create_pre_reservation`:

1. valida quantidade, nome e formato básico do CPF;
2. devolve a criação existente quando a mesma `idempotency_key` é repetida pelo mesmo CPF;
3. seleciona a sessão com `FOR UPDATE`;
4. rejeita sessão inexistente, fechada ou passada;
5. marca retenções vencidas daquela sessão como `EXPIRED`;
6. soma `CONFIRMED` e `PRE_RESERVED` ainda válidas;
7. rejeita a operação com `INSUFFICIENT_SPOTS` se ultrapassar a capacidade;
8. cria a reserva com `expires_at = now() + interval '2 hours'`.

O lock serializa transações concorrentes para a mesma sessão. O frontend mostra disponibilidade, mas a decisão final pertence à RPC.

## Expiração, confirmação e cancelamento

- `expire_pre_reservations` muda retenções vencidas para `EXPIRED` e retorna a quantidade afetada.
- `pg_cron` agenda essa função a cada minuto com o nome `expire-alma-azul-pre-reservations`.
- `cancel_pre_reservation` muda uma retenção ativa para `CANCELLED`.
- `confirm_reservation_payment` bloqueia a reserva, confere status, validade e valor total antes de `CONFIRMED`.
- Pagamento recebido após expiração gera `PAYMENT_AFTER_EXPIRATION`, mantém/libera a vaga e retorna `false`.

O agendamento está definido na migration, mas sua existência no Supabase de produção precisa ser verificada após a aplicação.

## Funções e RPCs

| Função | Finalidade | Acesso definido |
| --- | --- | --- |
| `set_updated_at()` | Trigger de atualização | Execução direta revogada |
| `expire_pre_reservations()` | Expira retenções | `service_role`; cron executa como proprietário/agendador |
| `available_spots(uuid)` | Calcula vagas | `anon`, `authenticated`, `service_role` |
| `list_open_sessions(text)` | Lista sessões futuras por slug | `anon`, `authenticated`, `service_role` |
| `get_booking_session(uuid)` | Obtém sessão reservável | `anon`, `authenticated`, `service_role` |
| `create_pre_reservation(...)` | Criação atômica | somente `service_role` |
| `attach_payment_checkout(...)` | Associa checkout válido | somente `service_role` |
| `cancel_pre_reservation(uuid)` | Cancela retenção | somente `service_role` |
| `lookup_reservation(text, text)` | Busca por CPF + código | somente `service_role` |
| `confirm_reservation_payment(...)` | Confirma pagamento validado | somente `service_role` |

Todas são `SECURITY DEFINER` quando acessam regras protegidas e definem `search_path` explicitamente.

## Triggers

`set_updated_at` é executado antes de updates em:

- `experiences`;
- `sessions`;
- `reservations`.

## RLS e privilégios

RLS é habilitado nas quatro tabelas.

Policies públicas existentes:

- `published experiences are readable`: leitura de experiências `PUBLISHED` para `anon` e `authenticated`.
- `open future sessions are readable`: leitura de sessões `OPEN` e futuras para `anon` e `authenticated`.

Não há policy pública de leitura para `reservations` ou `payment_events`; privilégios dessas tabelas são revogados de `anon` e `authenticated`. RPCs críticas também têm execução pública revogada e são concedidas à `service_role`.

## Índices

- `sessions_experience_starts_at_idx`: experiência + início, somente sessões abertas.
- `reservations_session_occupancy_idx`: sessão + status + expiração para ocupação.
- `reservations_lookup_idx`: código público + hash do CPF.
- `reservations_expiration_idx`: expiração, somente `PRE_RESERVED`.
- Uniques de `slug`, `public_code`, `idempotency_key` e `(provider, provider_event_id)` também criam suporte de índice.

## Migration existente

| Arquivo | Conteúdo |
| --- | --- |
| `202608010001_reservation_platform.sql` | Schema completo de reservas, funções, RLS, seed da primeira experiência e cron |
| `202608010002_admin_dashboard_mvp.sql` | Autorização administrativa, auditoria, configurações e RPCs operacionais |
| `202608020001_legacy_schema_compatibility.sql` | Bootstrap idempotente e não destrutivo para o schema legado |
| `202608240001_admin_change_reservation_session.sql` | Histórico tipado e RPC transacional da troca administrativa de turma |
| `202608310001_admin_cross_experience_rescheduling.sql` | Reagendamento entre experiências: histórico com as duas experiências, invariante reserva ↔ sessão ↔ experiência e evolução das três RPCs |
| `202609150001_multi_base.sql` | Tabela `bases`, `experiences.base_id`/`is_exclusive`/`modality`, status `COMING_SOON`, invariante "publicada só em base ativa", Concha Acústica em breve, RPCs públicas do catálogo e `admin_base_dashboard_metrics`. Detalhes em [multi-base.md](multi-base.md) |
| `202612110001_session_history_foundation.sql` | Histórico de Experiências, F1 (**não aplicada em produção**): tabelas `session_instructors`, `session_operational_records`, `session_operational_snapshots` e `session_operational_snapshot_items` (RLS ligada, nenhum acesso pela API, nem da service role) e oito RPCs do histórico (só service role; leitura para ADMIN e OPERATOR, escrita só ADMIN), mais 24 funções internas sem acesso pela API. Não substitui função existente, não cria gatilho em tabela existente e não escreve em `sessions`, reservas, pagamentos ou check-ins. Detalhes em [session-history.md](session-history.md) |
| `202610130001_reservation_status_awaiting_reschedule.sql` | Somente o valor `AWAITING_RESCHEDULE` no enum `reservation_status` |
| `202610130002_reservation_standby.sql` | Tabela `reservation_standby`, colunas de ator e origem em `reservation_session_changes`, trigger `reservations_standby_guard`, travas nas funções de pagamento, receita com Stand-by e RPCs de Stand-by. Detalhes em [reservation-standby.md](reservation-standby.md) |
| `202610140001_reservation_standby_admin_panel.sql` | Painel de Stand-by: cria `admin_list_standby_reservations_page`, `admin_standby_reschedule_options`, `admin_reschedule_standby_same_price` e `admin_reservation_standby_history`, e retira da service role a execução de `admin_reschedule_reservation_from_standby`. Não toca tabela, linha nem o corpo de função existente |
| `202610150001_reservation_reschedule_email.sql` | E-mail de reagendamento vindo de Stand-by: tabelas `reservation_reschedule_emails` (fila, uma linha por reagendamento) e `reservation_reschedule_email_attempts` (registro das tentativas), trigger `reservation_session_changes_reschedule_email` e treze funções de fila. Não substitui função existente nem toca `integration_sync_jobs`. Detalhes em [reservation-standby.md](reservation-standby.md#e-mail-de-reagendamento) |
| `202610160001_reservation_standby_self_service.sql` | Autoatendimento do Stand-by e limite da consulta pública: limite de tentativas compartilhado entre as instâncias e entre `/api/reservations/lookup` e as rotas do autoatendimento (`customer_access_throttle`, com os baldes em HMAC e o segredo em `customer_access_throttle_secret`, ambas sem acesso nem da service role) e as RPCs `register_customer_access_attempt` e `customer_reschedule_overview`. Não substitui função existente nem toca linha. Detalhes em [reservation-standby.md](reservation-standby.md#autoatendimento-do-cliente) |
| `202610280001_special_events_foundation.sql` | Eventos especiais, fase 2: coluna `experiences.kind` (`REGULAR` por padrão, `EVENT` para evento especial), tabela `special_event_settings` (interruptor da publicação, desligado, sem acesso pela API), trigger `experiences_kind_guard` (tipo imutável depois da primeira sessão; evento só publicado com o interruptor ligado), trigger `reservations_event_kind_guard` (nenhuma reserva troca de sessão para outro tipo: `EVENT_KIND_MISMATCH`), leitura pública de eventos e listagens só da agenda regular, e cinco funções do painel. Não substitui função existente nem toca linha. Detalhes em [special-events.md](special-events.md) |
| `202610260002_waitlist_spot_email.sql` | Lista de espera, fase 6: cinco funções da fila do aviso de vaga — reivindicar e concluir só pela service role; a conferência antes do envio (`waitlist_spot_rejection`: inscrição ativa, turma aberta, publicada e futura, abertura aberta, vagas para o grupo, 3 avisos e 12 h), o payload e o núcleo internos. Concluir soma `notifications_sent` e grava `last_notified_at`, uma vez por aviso. Reaproveita `freeze_waitlist_email` e `fail_waitlist_email` sem mudá-las. Não cria tabela, coluna nem trigger, não toca linha; agendamento em `supabase/maintenance/`, à parte. Detalhes em [waitlist.md](waitlist.md#fase-6--envio-automático-dos-avisos-de-vaga) |
| `202610260001_waitlist_detection.sql` | Lista de espera, fase 5: tabela `waitlist_settings` (interruptor da detecção, desligado), coluna `waitlist_openings.closed_reason` e as funções `waitlist_detection_spots`, `waitlist_scan_session` e `waitlist_scan` — a varredura que abre e fecha aberturas e enfileira avisos `SPOT_AVAILABLE` pela régua da fase 1, sem enviar. Nada executável pela API. Não substitui função, não cria trigger em tabela existente, só lê reservas e sessões. Agendamento em `supabase/maintenance/`, à parte. Detalhes em [waitlist.md](waitlist.md#fase-5--detecção-automática-de-vagas) |
| `202610250002_waitlist_signup_email.sql` | Lista de espera, fase 3: a fila do e-mail de confirmação da inscrição — colunas `generation_uncertain` e `generation_started_at` em `waitlist_notifications`, `claim_token` em `waitlist_notification_attempts`, e oito funções (reivindicar, congelar, concluir e falhar só pela service role; núcleo, payload e régua internos). Só opera `JOINED`. Não substitui função, não cria trigger e não toca linha. Detalhes em [waitlist.md](waitlist.md#fase-3--inscrição-gratuita-confirmação-e-saída-pelo-link) |
| `202610250001_waitlist_foundation.sql` | Lista de espera, fase 1: tabelas `waitlist_entries`, `waitlist_openings`, `waitlist_notifications`, `waitlist_notification_attempts`, `waitlist_throttle` e `waitlist_throttle_secret` (RLS ligada e nenhum acesso pela API, nem da service role), `list_public_sessions` (as turmas de `list_open_sessions` mais as esgotadas, só para exibição) e as funções de inscrição, cancelamento, painel e manutenção. Não substitui função existente, não cria trigger em tabela existente e não toca linha. Nada é agendado nem enviado. Detalhes em [waitlist.md](waitlist.md) |

## RPCs administrativas

As funções `admin_dashboard_metrics`, `admin_list_experiences`, `admin_list_sessions`, `admin_list_reservations` e `admin_get_reservation` fornecem leituras operacionais. As funções de criação/atualização de sessões e experiências, exclusão de sessão, confirmação manual e cancelamento protegem as mutações.

Todas exigem um ator ativo, usam `SECURITY DEFINER` com `search_path` explícito e têm execução revogada de `public`, `anon` e `authenticated`. Somente `service_role` recebe `EXECUTE`; o servidor deriva `p_actor_id` da sessão validada, nunca do payload do cliente.

Confirmação manual e alteração de capacidade bloqueiam os registros necessários e recalculam a ocupação. Trocar a experiência de uma sessão com histórico e excluir uma sessão com reservas são proibidos.

### Troca de turma de uma reserva confirmada

`admin_change_reservation_session(actor, reservation, target_session, reason)` move uma reserva `CONFIRMED` para outra sessão da agenda — da mesma experiência ou de outra — dentro de uma transação:

1. trava a reserva com `FOR UPDATE`;
2. exige status `CONFIRMED` e destino diferente da sessão atual;
3. trava origem e destino com `FOR UPDATE`, **sempre na ordem dos ids** — a ordem fixa é o que evita deadlock entre duas trocas que cruzam origem e destino;
4. exige destino existente, `OPEN` e futuro; quando o destino é de outra experiência, exige que ela esteja `PUBLISHED` (`EXPERIENCE_NOT_AVAILABLE`);
5. expira as retenções vencidas do destino e recalcula a ocupação real;
6. rejeita com `INSUFFICIENT_SPOTS` quando a reserva inteira não cabe;
7. altera `session_id` **e** `experience_id`, relendo a linha para conferir a coerência (`RESERVATION_EXPERIENCE_DESYNC`);
8. grava `reservation_session_changes` — com as duas experiências — e `admin_audit_log`.

A vaga é liberada e ocupada pelo próprio vínculo: `available_spots` soma as reservas por `session_id`, então mover a linha já corrige as duas turmas, sem contador paralelo.

`admin_reservation_session_options(actor, reservation)` devolve a turma atual e as candidatas — toda a agenda futura e `OPEN` de experiências publicadas (mais a própria experiência da reserva), com `experienceTitle`, `experienceStatus`, `remainingSpots`, `capacity`, `status`, `priceCents` e um `fits` calculado no banco. Turmas sem vaga para a reserva inteira não entram na lista e são contadas em `hiddenForCapacity`. `admin_list_reservation_session_changes(actor, reservation)` devolve o histórico, com as duas experiências e o sinal `experience_changed`, para o detalhe da reserva.

### Coerência reserva ↔ sessão ↔ experiência

`reservations` guarda `session_id` e `experience_id`, e quatro leituras resolvem a experiência pela segunda coluna: `lookup_reservation`, `admin_get_reservation`, `admin_list_reservations` e `reservation_confirmation_email`. A trigger `reservations_experience_consistency` impõe que `experience_id` seja sempre a experiência de `session_id`, validando apenas quando esse par é escrito — confirmar, cancelar ou expirar uma reserva não passa por ela. `admin_update_session` já impedia a sessão de mudar de experiência tendo reservas, então o vínculo não pode divergir por nenhum caminho.

As três exigem ator administrativo ativo, são `SECURITY DEFINER` com `search_path` explícito e têm execução revogada de `public`, `anon` e `authenticated`.

Nada nessa operação cria reserva, cancela reserva, grava `payment_events` ou altera `unit_price_cents`/`total_cents`: o valor pago sobrevive a qualquer diferença de preço entre as duas sessões, que é apenas registrada no histórico.

Antes de aplicar em um banco com tabelas anteriores, faça backup e revise colunas/dados existentes. Este repositório não contém uma migration anterior nem um dump de produção que permita comprovar compatibilidade de dados.
