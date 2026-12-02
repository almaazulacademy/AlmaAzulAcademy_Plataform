# Reconciliação de pagamentos

[Pagamentos](payments.md)

**Estado: migration `202612030001_payment_references.sql` aplicada em produção em 02/12/2026 às 10:47 (BRT), com `PAYMENT_REFERENCES_POSTCHECK_OK`; nenhuma reserva, pagamento ou função existente mudou.** Sem a migration, webhook e retorno confirmam como antes e a fila fica desligada.

## Causa

`payment_check` exige `handle`, `order_nsu`, `transaction_nsu` e `slug` ([documentação oficial](https://www.infinitepay.io/checkout-documentacao)). Só o `order_nsu` não basta, e quando algo não bate a resposta é 200 com `paid: false`. A criação do link não devolve `slug`, então a fila perguntava sem os dois e lia sempre "não pago". Leitura de produção em 01/12/2026: 857 aprovações, todas com os dois; 8.139 consultas sem eles, todas "não pago".

## Desenho

- **Par guardado primeiro** (`payment_references`): webhook e retorno gravam transação e slug antes de qualquer decisão, seja qual for o estado da reserva. No máximo 10 por reserva.
- **Consulta só com o par.** Sem ele: `MISSING_IDENTIFIERS`, sem chamar o gateway.
- **`paid: false` é `INCONCLUSIVE`**: não libera vaga, e o webhook recebe 503 para ser reenviado.
- **Fila**: vaga em jogo primeiro, depois quem foi menos consultado; intervalos de 1 min a 24 h; para em 12 tentativas com alerta. Consultar não grava evento, então não renova a própria consulta.
- **Retenção**: com par pendente, até o teto de 180 min já existente. Sem par, o prazo de hoje.
- **Alertas**: duplicado, pago em cancelada, pago e não confirmado, pago e confirmado à mão, valor menor, sem resposta. Registrar a conferência só anota; não mexe em reserva nem pagamento.

## Limites

- **Pagamento sem webhook e sem retorno continua invisível**: não há como consultar por `order_nsu`. Só o extrato mostra (`payment_statement_comparison.sql`).
- O cron da Vercel é diário; a fila anda de carona em webhooks e reservas. Cadência curta exige agendador próprio.
- Retorno e webhook são públicos: alguém com o id da reserva pode gravar um par falso. Ele não confirma nada; pode, no máximo, estender a retenção até o teto e gerar um alerta de "sem resposta".

## Aplicação (com autorização)

`payment_references_preflight.sql` → migration em `begin;` + `set local lock_timeout = '5s';` … `commit;` → `payment_references_postcheck.sql` → merge. A migration sozinha é inerte. Rollback remove as funções e guarda a tabela.

Em produção (02/12/2026): preflight OK às 10:47:15, migration às 10:47:51 (SHA-256 `0059b1cd…`, do commit `a399422`), postcheck OK. Entre um e outro, só uma venda real e a reconciliação antiga, sem mudança de estado.

## Integração com o PR de idempotência (#78)

O #78 foi mergeado em 02/12/2026 (`77f67b5`) e trazido para esta branch por merge; só o `CHANGELOG.md` conflitou.

| Área | #78 | Este | Conflito |
| --- | --- | --- | --- |
| Pré-reserva e link | `api/reservations/route.ts`, `checkout.ts`, formulário | não toca | nenhum |
| Webhook e retorno | não toca | webhook, confirmação | nenhum |
| Fila | só chama `drainReconciliationOpportunistically` | muda por dentro, mesma assinatura | nenhum |
| Banco | `202612020001`, `reservation_checkout_attempts` | `202612030001`, `payment_references` | nenhum objeto em comum |
| `CHANGELOG.md` | topo | topo | textual: manter as duas entradas |
| Travas | chave → reserva → tentativa | reserva → par | mesma ordem; nenhum ciclo |

As assinaturas "outras funções" dos preflights mudam quando o outro é aplicado: repetir o preflight na hora. A documentação do #78 diz que a InfinitePay não tem idempotência; a oficial diz que requisição idêntica *pode* devolver o mesmo link. Ajustar ao integrar.
