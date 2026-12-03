# Pagamento depois do início da turma (Correção A)

[Homologação real (T4)](infinitepay-homologacao-real.md#7-resultados-da-homologação-03122026) · [Link protegido](infinitepay-link-protegido.md)

## Problema

Na homologação de 03/12/2026, o T4 mostrou que um Pix gerado com o link ainda válido continua pagável por cerca de 2,5 dias, mesmo depois do `valid_until`. A InfinitePay aceita esse pagamento e o reconhece como pago.

Até aqui, quando um pagamento assim chegava pelo webhook, pelo retorno, pelo botão "Verificar pagamento" ou pela fila, a reconciliação (`reconcile_reservation_payment`) confirmava a reserva se ainda houvesse vaga. **Ela não olhava se a turma já tinha acontecido.** O resultado seria uma reserva "confirmada" numa experiência passada, com e-mail de confirmação.

## Regra

A confirmação automática para no horário de início da turma. Depois disso:

| O quê | Como fica |
| --- | --- |
| Confirmação automática | **Nunca.** Vale para webhook, retorno, botão "Verificar pagamento" e fila |
| Registro financeiro | Evento `PAYMENT_AFTER_SESSION_START`, com o valor, a transação (`<transaction_nsu>:after-start`), o horário da turma e o status anterior. Avisos repetidos não duplicam |
| Vaga | A reserva não ocupa vaga e a capacidade não é tocada |
| E-mail e planilha | Não saem, porque só rodam quando há confirmação |
| Revisão | Motivo **"Pago depois do início da turma"** em "Pagamentos para revisar" (crítico) e contador `paidAfterSessionStart`. Na fila de identificadores, o alerta é `PAID_NOT_CONFIRMED` |
| Cliente no retorno | "Pagamento recebido": a experiência já tinha começado e a equipe vai falar com ele para remarcar ou devolver |
| Encaminhamento | Decisão humana: remarcar (confirmação manual pelo painel, que não muda, e depois a troca de turma) ou estornar pelo app da InfinitePay |

Reservas `CONFIRMED`, `AWAITING_RESCHEDULE` e `CANCELLED` seguem os caminhos de hoje. Essas checagens vêm antes da nova.

## Decisões

- **Corte = horário de início.** `payment_auto_confirm_cutoff_minutes()` devolve 0. Para parar a confirmação X minutos antes do início, basta uma migration de uma linha. Quem paga 1 minuto antes do início ainda é confirmado.
- **Fuso:** a comparação é `sessions.starts_at` (timestamptz) contra `now()`, dois instantes absolutos. Não há conversão de fuso.
- **Troca de horário:** vale o horário no momento da decisão. Turma adiada volta a aceitar; turma antecipada para o passado deixa de aceitar.
- **Concorrência:** `confirm_reservation_payment` trava a reserva e lê a turma com `for share`. É a mesma ordem (reserva, depois turma) da reconciliação e da confirmação manual. Uma troca de horário simultânea espera a decisão, e a decisão relê o horário já gravado. O teste em Postgres real cobre confirmação, reconciliação, troca de horário e cancelamento ao mesmo tempo: sem deadlock, e a reserva fica **confirmada ou com alerta, nunca as duas coisas**.
- **Sem início conhecido:** não confirma.
- **Confirmação manual pelo painel:** não muda. É decisão humana e serve à remarcação.

## Decisão pendente: e-mail de última hora para a equipe

Hoje, com `LAST_MINUTE_ALERTS_ENABLED` ligado em Production, uma confirmação **depois do início** gera o e-mail urgente "Confirmação após o início". Ele avisa a equipe no píer de que alguém pagou atrasado.

Com esta correção, os caminhos automáticos não confirmam mais. Por isso esse e-mail passa a sair **só quando alguém confirma pelo painel**. O pagamento depois do início aparece no painel, em "Pagamentos para revisar", mas **sem e-mail**.

O caso que sente a diferença é o de quem reserva minutos antes e paga um ou dois minutos depois do início. Opções:
1. **Aceitar como está:** a equipe confere o painel.
2. **Estender os alertas de última hora** com um tipo "Pagamento após o início (não confirmado)". Isso exige migration própria, porque a fila de alertas só aceita reservas confirmadas.
3. **Margem de tolerância:** confirmar até X minutos depois do início. Contraria a regra "nunca depois do início".

O teste antigo dos alertas foi ajustado. Ele agora prova que a confirmação automática recusa e que a confirmação manual depois do início continua gerando o alerta.

## Limitações que continuam

- **Pagamento sem retorno e sem webhook continua invisível.** Sem `transaction_nsu` e `slug`, não há o que consultar. Só a conferência de "Suas vendas" encontra esse pagamento.
- **Estorno não aparece no `payment_check`.** A Correção B trata disso.
- A lista de reservas do painel mostra esses casos como "Sem pagamento confirmado", como já acontece hoje com "aprovado sem vaga". A revisão de pagamentos e os alertas mostram o motivo certo.
- Um e-mail de confirmação de uma reserva confirmada **antes** do início pode sair depois do início, se estiver na fila de reenvio. A reserva era válida quando foi confirmada.

## Arquivos

- `supabase/migrations/202612050001_payment_after_session_start.sql`: duas funções novas e quatro redefinidas (`confirm_reservation_payment`, `reconcile_reservation_payment`, `payment_review_reason`, `payment_review_counters`). Sem tabela, coluna ou dado novo.
- `supabase/diagnostics/payment_after_session_start_{preflight,postcheck}.sql`
- `supabase/rollback/202612050001_payment_after_session_start.rollback.sql`: devolve as quatro funções exatas e remove as duas novas. Os eventos já gravados ficam.
- Código: resultado `SESSION_STARTED` na confirmação, na reconciliação (incidente), no retorno, na verificação manual e no painel.
- Testes: `tests/payment-after-session-start.test.ts` (PGlite, 14 testes; sem a migration, 10 falham) e `tests/payment-after-session-start-concurrency.test.ts` (Postgres real, no CI).

## Publicação (cada passo com autorização própria)

A ordem importa. O código novo só entende `SESSION_STARTED`, e o banco só o devolve depois da migration. Código novo com o banco antigo continua funcionando como hoje. Banco novo com o código antigo faria o retorno mostrar "estamos validando" e a fila tratar o caso como incerto: seguro, porque não confirma, mas confuso. Por isso: **primeiro o merge, depois a migration.**

1. Merge do PR, com CI verde. Production publica o código, que se comporta como hoje porque o banco ainda não devolve `SESSION_STARTED`.
2. Rodar `payment_after_session_start_preflight.sql` no SQL Editor e guardar o resultado. Tudo precisa dar OK. Anote `HISTORICO_CONFIRMADAS_APOS_INICIO`: é o retrato de quantas reservas já foram confirmadas automaticamente depois do início.
3. Aplicar a migration num horário de pouco movimento, dentro de `begin; set local lock_timeout = '5s'; … commit;`.
4. Rodar o postcheck. `PAYMENT_AFTER_START_POSTCHECK_OK` precisa dar OK, e assinatura e impressões precisam ser iguais às do preflight, salvo vendas no intervalo.
5. Acompanhar o painel. O contador "pago(s) após o início" deve ficar em 0 até um caso real.

**Rollback:** rodar o arquivo de rollback. É imediato, não muda dados, e a reconciliação volta ao comportamento anterior.
