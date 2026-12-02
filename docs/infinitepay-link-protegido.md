# Link protegido — pagamento único e validade (fase 4B-1)

[Idempotência do link](reservation-checkout-idempotency.md) · [Reconciliação](payment-reconciliation.md)

**Estado (02/12/2026): PR draft. Migration `202612040001_reservation_checkout_link_protection.sql` não aplicada. `INFINITEPAY_LINK_OPTIONS` e `INFINITEPAY_API_KEY` ausentes.** A arquitetura aprovada (decisões D1–D5) está em `docs/infinitepay-links-unicos.md`, no PR #80.

## O que muda

| | Desligada (hoje) | Ligada (`INFINITEPAY_LINK_OPTIONS=true`) |
| --- | --- | --- |
| Pedido à InfinitePay | idêntico ao de antes, byte a byte, sem `X-Api-Key` | o mesmo corpo + `options: { single_payment: true, valid_until }` e `X-Api-Key` |
| Banco | nada novo é chamado | `protect_reservation_checkout` grava a proteção na tentativa antes da chamada |
| Validade | o link nunca expira | `created_at` da reserva + 120 min, em segundos inteiros, com fuso (`-03:00`) |
| Falha da proteção | — | nunca vira link sem proteção (D2) |

Webhook, retorno, `payment_check`, confirmação e fila de reconciliação: sem mudança. O `order_nsu` continua sendo o id da reserva e o valor continua `quantidade × unitário = total_cents`.

## Fluxo com a proteção ligada

1. `begin_reservation_checkout` (4A) dá a concessão a um envio.
2. `protect_reservation_checkout(reserva, concessão)`: confere a concessão e o estado da reserva, calcula `created_at + 120 min` e grava `link_single_payment = true` e `link_valid_until` na tentativa. Devolve o horário em texto ISO com fuso.
3. O provedor envia o pedido com a chave no cabeçalho e as opções no corpo.
4. `complete_reservation_checkout` (4A) grava o link e fixa o prazo da reserva em `created_at + 2 h`, o mesmo horário do link (diferença < 1 s).

Um reenvio da mesma chave (depois de timeout) recalcula o mesmo horário a partir do mesmo `created_at`: o pedido sai idêntico, o caso em que a InfinitePay pode devolver o mesmo link.

## Falhas

| Causa | Código na tentativa | Tipo | Cliente |
| --- | --- | --- | --- |
| Chave ausente ou malformada | `MISSING_API_KEY` | certa, sem chamar a InfinitePay | `CHECKOUT_PROTECTION_FAILED` |
| 401/403 (chave inválida, revogada ou de outra conta) | `PROVIDER_AUTH_REJECTED` | certa | `CHECKOUT_PROTECTION_FAILED`: "Nenhuma cobrança foi feita e nenhuma vaga ficou bloqueada" |
| 400/404/422 com `options` | `LINK_OPTIONS_REJECTED` | certa | idem |
| Função ausente ou erro do banco na proteção | `LINK_PROTECTION_UNAVAILABLE` | certa, sem chamar a InfinitePay | idem |
| Opção malformada (nunca sai do servidor) | `INVALID_LINK_OPTIONS` | certa | idem |
| 10 min ou menos até a validade | `LINK_WINDOW_TOO_SHORT` | certa, sem chamar | `CHECKOUT_CLOSED` (nova chave) |
| Timeout, conexão, 5xx, 408, 429, resposta sem link | como hoje | incerta | `CHECKOUT_UNCERTAIN`, a reserva fica até 15 min |
| Ligada sem a migration da 4A | — | nada criado | `CHECKOUT_PROTECTION_FAILED` (503), sem cair no fluxo anterior |

Falha certa segue a regra da 4A: sem tentativa incerta antes, a reserva é cancelada (a vaga volta; nada é apagado). Com tentativa incerta antes, a reserva fica até 15 min, porque um link pode existir. Em toda falha da proteção, o log de Production recebe `[payments] checkout_link_protection_failed <CÓDIGO>`, sem chave, corpo ou dado do cliente.

## Registro e relatório

- Link protegido = tentativa `COMPLETED` com `link_single_payment = true`. Nulo = sem proteção (todos os anteriores).
- Restrição `reservation_checkout_attempts_link_protection`: as duas colunas juntas, ou nenhuma.
- `supabase/diagnostics/reservation_checkout_link_protection_report.sql` (somente leitura): tentativas das últimas 24 h por situação, falhas da proteção por código, links cujo prazo da reserva difere da validade e reservas com mais de um link protegido.
- O painel ainda não mostra isso: fica para o 4B-2.

## Aplicação (cada passo com autorização)

1. `reservation_checkout_link_protection_preflight.sql` → `LINK_PROTECTION_PREFLIGHT_OK` (confere as quatro funções da 4A pelo hash publicado).
2. Migration em `begin;` + `set local lock_timeout = '5s';` … `commit;`.
3. `reservation_checkout_link_protection_postcheck.sql` → `LINK_PROTECTION_POSTCHECK_OK`; assinaturas e impressões iguais às do preflight (vendas no intervalo mudam as impressões); `CHECKOUT_POSTCHECK_OK` continua OK.
4. Merge do PR. Sem a variável, nada muda.
5. Ativação só depois da chave e dos testes reais (aprovação separada).

A migration sozinha é inerte. **Rollback** (`supabase/rollback/202612040001_…`): primeiro desligar a variável e fazer redeploy; depois remover a função. Colunas e restrição ficam como auditoria.

## Desligar

Remover `INFINITEPAY_LINK_OPTIONS` em Production (ou deixar diferente de `true`) e fazer redeploy. Links protegidos já emitidos continuam valendo até o prazo; nada no banco precisa mudar.

## Testes

- `tests/reservation-checkout-link-protection.test.ts` (PGlite com todas as migrations, InfinitePay simulada):
  - **Pedido à InfinitePay:**
    - corpo idêntico ao anterior, escrito à mão, mesmo com a chave cadastrada;
    - cabeçalho e opções com a variável ligada;
    - chave ausente ou malformada e opção inválida, sem rede;
    - classificação de cada status HTTP;
    - interruptor só com `true`.
  - **Fluxo da reserva:**
    - validade gravada antes da chamada e igual ao prazo;
    - repetição depois de timeout com o mesmo pedido;
    - chave recusada com e sem tentativa incerta antes;
    - opção recusada;
    - banco sem a função;
    - ligada sem a 4A;
    - janela curta;
    - conexão caída e resposta inválida;
    - reserva alterada entre o início e a proteção.
  - **Pagamento:**
    - pagamento único e validade na InfinitePay simulada;
    - webhook repetido e `DUPLICATE_PAYMENT` com dois links do mesmo pedido;
    - webhook tardio;
    - fila de reconciliação com resultado inconclusivo.
  - **Valores e compatibilidade:**
    - valores com desconto e arredondamento, incluindo o mínimo de R$ 1,00;
    - link antigo devolvido sem chamada nova.
  - **Segurança:**
    - chave fora de banco, log e erros;
    - permissões e restrição;
    - preflight, postcheck, relatório, migration repetida e rollback.
- `tests/reservation-checkout-link-protection-concurrency.test.ts` (Postgres real, obrigatório no CI):
  - 12 envios simultâneos;
  - falhas misturadas, em que todo pedido sai protegido;
  - disputa pela última vaga.
- `tests/reservation-checkout.test.ts` (4A) continua passando com a variável desligada.

## Homologação antes de ligar

1. **Isolada:**
   - suíte acima no CI;
   - preflight e postcheck numa cópia sem dados.
2. **Produção, só leitura, depois da migration:**
   - postcheck;
   - relatório (tudo "sem proteção");
   - checkout real continua criando links como antes.
3. **Chave** (D4, feita pelo dono da conta): Sensitive, só Production.
4. **Testes reais T1–T7** (D3, com aprovação separada, até R$ 2,00 estornados):
   - feitos fora de reservas;
   - confirmam `single_payment`, `valid_until` e a repetição idêntica.
5. **Ligar** `INFINITEPAY_LINK_OPTIONS=true` + redeploy em horário de pouco movimento, e acompanhar:
   - relatório;
   - logs `checkout_link_protection_failed`;
   - primeiros pagamentos e webhooks.
