# Estornos auditáveis no painel (Correção B)

[Correção A](pagamento-apos-inicio-da-turma.md) · [Homologação real (T5/T6)](infinitepay-homologacao-real.md#7-resultados-da-homologação-03122026)

## Problema

A InfinitePay **não tem API de estorno nem de consulta de estorno**. Na homologação de 03/12/2026, o `payment_check` continuou devolvendo `paid=true` depois de um estorno feito pelo app. Por isso, o site não tinha como saber que um dinheiro tinha voltado ao cliente. O risco era duplo:

- o faturamento do painel ficava inflado;
- um aviso atrasado (webhook, retorno ou fila) de um pagamento já estornado podia **confirmar a reserva automaticamente**.

**`paid=true` não significa "sem estorno".**

## O que a Correção B faz

| O quê | Como fica |
| --- | --- |
| Registro | Tabela `payment_refunds`, **só de acréscimo**: não aceita update, delete nem truncate, porque triggers recusam. Guarda valor, data e hora do estorno, motivo, comprovante (linha do extrato ou do comprovante), transação, quem registrou e quando |
| Correção de engano | Uma linha `VOID` aponta para o registro errado. O original continua no histórico, marcado como anulado. Nada é apagado |
| Estorno parcial | Permitido. A soma dos estornos ativos nunca passa do valor que entrou naquela transação |
| Pagamento original | Intocado. `payment_events` e `payment_references` não são alterados. O estado do estorno é calculado: nenhum, parcial ou total |
| Quem registra | Só o admin principal (owner), conferido no banco e na rota |
| Confirmação humana | O formulário exige digitar o valor duas vezes, informar data e hora (Brasília), comprovante e motivo, e marcar "conferi no extrato ou no comprovante da InfinitePay". Recusa e-mail, CPF ou telefone no texto |
| Duplicidade | Cada envio leva uma chave de idempotência. Reenvio devolve o mesmo registro, e a mesma chave com outros dados é recusada. Sob concorrência, a reserva é travada e a soma é refeita (teste em Postgres real) |
| Auditoria | `PAYMENT_REFUND_RECORDED` e `PAYMENT_REFUND_VOIDED` no `admin_audit_logs` |
| Bloqueio da confirmação automática | `confirm_reservation_payment` recusa uma transação com estorno registrado. A reconciliação devolve `REFUNDED`, registra `PAYMENT_REFUNDED_NOT_CONFIRMED` (sem duplicar), não ocupa vaga e não manda e-mail. O cliente no retorno vê "Pagamento estornado" |
| Revisão | Reserva com tudo estornado sai de "Pagamentos para revisar" e dos contadores. Os alertas abertos da transação são resolvidos com a nota "Estorno registrado (id)" |
| Painel da reserva | "Pagamentos e estornos": cada transação que trouxe dinheiro (confirmado, tardio, aprovado sem vaga, após o início, divergente, ou referência ainda não conferida), o estornado de cada uma e o histórico completo |
| Confirmação manual | Não é dinheiro: o evento `manual-<uuid>` do painel fica fora do bruto. Na remarcação de um pagamento tardio, a transação real sustenta a reserva e conta uma vez. Confirmações pelo painel sem pagamento online (cortesia, pagamento por fora) aparecem só como contagem |
| Painel inicial | "Caixa": bruto, estornos e líquido (total e do mês). Inclui **dinheiro sem destino**: pagamento que não sustenta reserva confirmada e não foi estornado por inteiro |

A confirmação manual pelo painel **não é bloqueada**. Ela é decisão humana, e o painel mostra o estorno antes.

## Estornos que não foram registrados

O site não tem como descobrir sozinho um estorno feito no app e não registrado. O que ajuda a achar:

1. **"Dinheiro sem destino" no Caixa.** Lista pagamentos que entraram e não sustentam reserva confirmada. Cada um é um estorno a fazer, um estorno feito e não registrado, ou uma remarcação pendente.
2. **Conferência periódica em "Suas vendas" (app InfinitePay).** Para cada estorno no app, a reserva precisa mostrar o mesmo valor em "Pagamentos e estornos". É a única fonte que cobre todos os casos.
3. O preflight mostra `PAGAS_E_CANCELADAS_OU_EXPIRADAS`: reservas com pagamento registrado que não ficaram confirmadas. É o retrato inicial do que conferir.

**Limites:**

- Um estorno de uma reserva **confirmada** (cliente desistiu, devolução feita no app) só aparece se for registrado. A reserva continua confirmada até alguém cancelar.
- Um pagamento sem retorno e sem webhook continua invisível, como na Correção A.
- O Caixa soma o que o site sabe. Ele não substitui o extrato.
- Anular um registro de estorno total devolve a reserva à revisão (o motivo é recalculado), mas não reabre o alerta da fila de identificadores que o registro tinha resolvido.
- Qualquer estorno registrado numa transação (mesmo parcial) bloqueia a confirmação automática dela. Se a equipe decidir manter a reserva, confirma pelo painel.

## Webhook `refunded`: não habilitado

A documentação da InfinitePay lista um evento `refunded`, mas:

- não documenta o corpo dele;
- não assina os webhooks;
- o `webhook_url` que o site usa só dispara para pagamentos aprovados.

Também não há como confirmar o estorno por consulta, porque o `payment_check` continua com `paid=true`. Aceitar esse evento permitiria que qualquer pessoa marcasse pagamentos como estornados. **Fica desligado** até existir uma forma verificável: assinatura, segredo por link ou uma API de consulta de estorno.

## Arquivos

- `supabase/migrations/202612060001_payment_refunds.sql`:
  - a tabela, dois triggers e um índice em `payment_events(reservation_id)`;
  - oito funções novas;
  - cinco redefinidas: `confirm_reservation_payment`, `reconcile_reservation_payment`, `payment_review_reason`, `payment_review_counters`, `settle_payment_reference`.
  - Nenhum dado existente é alterado.
- `supabase/diagnostics/payment_refunds_{preflight,postcheck}.sql`
- `supabase/rollback/202612060001_payment_refunds.rollback.sql`: devolve as cinco funções exatas (as da Correção A) e remove as novas. **A tabela, os triggers e o índice ficam**, para não perder registros.
- Código:
  - `lib/admin/refunds.ts`;
  - as rotas `POST /api/admin/reservations/[id]/refunds` e `…/refunds/[refundId]/void`;
  - `components/admin/reservation-payments-panel.tsx` e `components/admin/cash-summary-panel.tsx`;
  - o resultado `REFUNDED` na confirmação, na reconciliação, no retorno e na verificação manual.
  - Sem a migration, os painéis simplesmente não aparecem.
- Testes:
  - `tests/payment-refunds.test.ts` (PGlite: regras, idempotência, anulação, caixa, bloqueio de `paid=true`, diagnósticos e rollback);
  - `tests/payment-refunds-concurrency.test.ts` (Postgres real, no CI).

## Dependência e publicação (cada passo com autorização própria)

**Depende da Correção A.** A migration B redefine as versões de A. O preflight de B confere as assinaturas de A e recusa rodar sem elas.

Ordem: merge de A → migration de A → merge de B → migration de B.

1. Merge do PR de B, com CI verde. Sem a migration, o código novo esconde os painéis e se comporta como hoje.
2. Rodar `payment_refunds_preflight.sql` no SQL Editor e guardar o resultado. `REFUNDS_PREFLIGHT_OK` precisa dar OK. Anote `PAGAS_E_CANCELADAS_OU_EXPIRADAS`.
3. Aplicar a migration num horário de pouco movimento, dentro de `begin; set local lock_timeout = '5s'; … commit;`.
4. Rodar o postcheck. `REFUNDS_POSTCHECK_OK` precisa dar OK, e as impressões precisam ser iguais às do preflight.
5. Conferir o Caixa contra "Suas vendas". Os testes da homologação não criaram reservas, então não há estorno deles a registrar.

**Rollback:** rodar o arquivo de rollback. A confirmação volta a ignorar estornos registrados, e os registros feitos continuam na tabela.
