# Link protegido — pagamento único e validade (fase 4B-1)

[Idempotência do link](reservation-checkout-idempotency.md) · [Reconciliação](payment-reconciliation.md)

**Estado: migration `202612040001_reservation_checkout_link_protection.sql` aplicada em produção em 02/12/2026 às 13:02 (BRT), com `LINK_PROTECTION_POSTCHECK_OK`, `CHECKOUT_POSTCHECK_OK`, `PAYMENT_REFERENCES_POSTCHECK_OK` e `LINK_PROTECTION_OFF_OK`; nenhuma reserva, tentativa, evento, auditoria ou referência mudou. `INFINITEPAY_LINK_OPTIONS` e `INFINITEPAY_API_KEY` ausentes.** A arquitetura aprovada (decisões D1–D5) está em [infinitepay-links-unicos.md](infinitepay-links-unicos.md) (PR #80, na main desde 02/12/2026).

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

Em produção (02/12/2026): preflight OK às 13:02:19, migration às 13:02:49 (SHA-256 `74d7166c…`, do commit `ffd582a`), postcheck OK; as 4 tentativas existentes ficaram sem proteção, como esperado.

A migration sozinha é inerte. **Rollback** (`supabase/rollback/202612040001_…`): primeiro desligar a variável e fazer redeploy; depois remover a função. Colunas e restrição ficam como auditoria.

## Publicação com a variável desligada

Ordem: **#80 (documentação) → migration 202612040001 → #81**. O #81 só depende do #80 pelo link da documentação; a migration é inerte sem o código, e o código é inerte sem a variável (se a variável fosse ligada sem a migration, nenhum link sairia: `LINK_PROTECTION_UNAVAILABLE`, nunca um link sem proteção).

1. Preflight em produção: `LINK_PROTECTION_PREFLIGHT_OK`. Anotar `ASSINATURA_DAS_OUTRAS_FUNCOES`, `IMPRESSAO_DAS_RESERVAS` e `IMPRESSAO_DAS_TENTATIVAS`.
2. Momento de pouco movimento: nenhuma tentativa `STARTED`, sem transações longas nem bloqueios esperando.
3. Migration em `begin;` + `set local lock_timeout = '5s';` … `commit;`. O `add column` sem padrão só muda o catálogo; a restrição percorre a tabela de tentativas (4 linhas em 02/12/2026). O bloqueio exclusivo dessa tabela dura milissegundos; um envio de checkout no mesmo instante espera, não falha.
4. Postcheck: `LINK_PROTECTION_POSTCHECK_OK` e `CHECKOUT_POSTCHECK_OK`; assinaturas e impressões iguais às do preflight (vendas no intervalo mudam as impressões e são separadas pelo horário).
5. Merge do #81 por squash; CI da main; deploy de Production; agenda e formulário abrindo.
6. `reservation_checkout_link_protection_off_check.sql` (somente leitura, com `desde` = horário do deploy) a cada venda nova nas primeiras horas: `LINK_PROTECTION_OFF_OK`, `LINKS_PROTEGIDOS = 0`, `FALHAS_DA_PROTECAO = 0`, links com o mesmo valor e 2 h de prazo.

Recuperação: o código volta com o revert do merge (ou promovendo o deployment anterior na Vercel); a migration pode ficar, pois sem a variável nada a chama. Não apagar tentativas nem colunas.

## Revisão de 02/12/2026

| Ponto | Conclusão |
| --- | --- |
| Desligada | corpo e cabeçalhos idênticos (teste contra o corpo escrito à mão, inclusive com a chave cadastrada); nenhuma RPC nova |
| Ligada: caminho sem proteção | não existe. `linkOptions` sempre definido antes da chamada; toda resposta diferente de `OK` da proteção lança falha certa ou recusa; o fluxo anterior à 4A é bloqueado; a única rota que cria link é `POST /api/reservations` |
| Chave ausente, inválida ou revogada | `MISSING_API_KEY` sem rede; 401/403 → `PROVIDER_AUTH_REJECTED`. Ambas certas, com erro controlado |
| Certa × incerta | só respostas que provam que nada foi criado são certas (sem chave, 401/403, 400/404/422 com opções, proteção indisponível, janela curta). Timeout, conexão, 5xx, 408, 429 e 200 sem link continuam incertos |
| Link gerado e resposta perdida | incerta: a reserva fica até 15 min; o reenvio manda o mesmo pedido (cliente normalizado e conferido pela chave; descrição, valores e URLs vindos do banco e da configuração; validade recalculada do mesmo `created_at`). Se a InfinitePay criar outro link, os dois são de pagamento único e vencem juntos; dois pagamentos geram `DUPLICATE_PAYMENT` |
| Validade × retenção × prazo | link e reserva vencem em `created_at + 2 h` (diferença < 1 s). A retenção para conferência só começa com pagamento possivelmente em andamento e não depende do link. Depois de uma falha incerta, a reserva pode vencer antes do link (até 15 min de prazo): pagamento nesse intervalo é tratado como tardio |
| Link perto do vencimento | link novo só com mais de 10 min. Um link já gravado é devolvido ao reenviar enquanto a reserva vale, com o prazo exibido em contagem regressiva, que esconde o link ao zerar |
| Valor | `quantidade × unitário = total_cents` conferido antes da chamada; a conclusão recusa link de outro valor; `discounts` nunca é enviado. Fora do código: o desconto geral de Pix da conta precisa continuar desligado |
| #78 e #79 | nenhuma função da 4A ou do #79 muda (hashes conferidos no preflight); webhook, retorno, `payment_check` e fila iguais |
| Tardio ou duplicado | webhook repetido gera um evento; tardio é confirmado se houver vaga, senão alerta; duplicado vira `DUPLICATE_PAYMENT` |
| Ao ligar | reservas abertas com link criado antes (sem proteção) continuam recebendo o mesmo link ao reenviar, até vencerem (no máximo 2 h). Gerar outro link seria pior (dois links para o mesmo pedido) |
| Segredo | lido só em `lib/payments/infinitepay.ts`; nunca em corpo, erro, log, banco ou resposta (teste com a InfinitePay devolvendo a chave no corpo do erro); nenhum componente de navegador importa o provedor |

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
