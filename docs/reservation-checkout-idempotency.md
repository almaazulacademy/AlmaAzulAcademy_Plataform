# Idempotência da reserva ao link de pagamento (fase 4A)

[Pagamentos](payments.md) · [Cupons](discount-coupons.md)

**Estado: em produção desde 02/12/2026** (migration aplicada em 01/12, 19h55, com `CHECKOUT_POSTCHECK_OK`; PR #78 mergeado em `77f67b5`, deploy às 10h26).

## Diagnóstico

Os cinco defeitos estão reproduzidos em `tests/reservation-checkout-legacy.test.ts`, contra o código que estava na rota (`lib/reservations/checkout-legacy.ts`) e as RPCs reais.

| # | Causa | Consequência |
| --- | --- | --- |
| 1 | `cancel_pre_reservation` sem dono, chamada por qualquer envio que falhe | Reserva de outro envio cancelada; pagamento em `CANCELLED` não confirma nem reconcilia |
| 2 | Entre criar a reserva e gravar o link nada é reservado a um envio; `attach_payment_checkout` sobrescreve | Dois links entregues para o mesmo pedido |
| 3 | A chave devolve a reserva já cancelada | Erro até recarregar, com um link órfão por tentativa |
| 4 | A repetição só confere o CPF | Reserva antiga devolvida sem aviso |
| 5 | A repetição não confere estado nem prazo | Link vencido devolvido |

Também corrigido: dois primeiros envios simultâneos batiam na chave única e um recebia erro 500.

## Desenho

`begin` (transação curta) → InfinitePay (sem transação aberta) → `complete` ou `fail` (transação curta).

| Estado | Resposta | Chave |
| --- | --- | --- |
| `START` | este envio pede o link | — |
| `READY` | link vigente | mantém |
| `IN_PROGRESS` | espera até 3,5 s; depois 409 | mantém |
| `MISMATCH` | 409, dados diferentes | nova |
| `CLOSED` | 409: cancelada, vencida sem link, turma cancelada, arquivada ou iniciada | nova |
| `PAYMENT_CHECK` | 409: em retenção, vencida com link ou valor alterado depois do link. Não convida a pagar de novo | mantém; pedido novo só recarregando |
| `PAID` | 409, já paga | mantém |

A concessão dura 45 s: 20 s do gateway no teto + duas gravações de até 8 s (`statement_timeout` da API) = 36 s. A rota tem `maxDuration` de 60 s. O valor pedido fica na tentativa, e o link só é gravado se a reserva ainda custar isso. Se a função travar, outro envio assume, e o link atrasado é descartado, nunca entregue. `reservation_checkout_attempts` guarda cada tentativa, sem link e sem dado pessoal.

**Falha certa** (nada foi pedido ao gateway): cancela na hora, só se toda tentativa anterior também foi certa. **Falha incerta** (timeout, rede, resposta ilegível): o link pode existir, então a reserva fica por até 15 minutos; reenviar retoma o mesmo `order_nsu` e devolve as 2 horas.

## Limites

- A InfinitePay não cancela link. Pela documentação oficial, uma requisição idêntica *pode* devolver o mesmo link, sem garantia. Depois de um timeout, o link da primeira chamada pode existir lá: não é gravado nem entregue, aponta para a mesma reserva e, se fosse pago, confirmaria essa reserva.
- `MISMATCH` não cancela a reserva anterior: ela pode ter um link entregue em outra aba. A vaga volta no vencimento.
- Recarregar a página cria outra chave: um pedido novo é uma reserva nova, como antes.
- `CANCELLED` por um administrador continua fora da reconciliação, como antes.
- Fase 4 (cupom): o código do cupom precisa entrar na comparação de `MISMATCH`.

## Aplicação (com autorização)

**Migration primeiro, código depois.** Sozinha, a migration é inerte: o código publicado não a chama. Assim o fluxo anterior nunca roda junto com o novo por cache desatualizado da API. Se o código sair antes, ele segue no fluxo anterior, sem a correção. `reservation_checkout_preflight.sql` → migration em `begin;` + `set local lock_timeout = '5s';` … `commit;` → `reservation_checkout_postcheck.sql`. Confirmar que a API enxerga a função, depois merge, fora de horário de venda: por alguns segundos os dois deploys atendem juntos. Formulário antigo aberto ignora `retry` e só precisa recarregar. A chave estrangeira trava `reservations` contra escrita por instantes. Rollback remove as funções e mantém a trilha.
