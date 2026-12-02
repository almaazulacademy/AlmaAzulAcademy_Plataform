# Fase 4B — links com pagamento único e validade (arquitetura para aprovação)

[Reconciliação](payment-reconciliation.md) · [Idempotência do link](reservation-checkout-idempotency.md) · [Cupons](discount-coupons.md)

**Estado (02/12/2026): arquitetura aprovada pelo Rudah, com a D2 alterada (seção 9). A implementação começa no PR 4B-1, desligada. Nenhuma chave criada, nenhuma variável, migration ou configuração da InfinitePay alterada.** Substitui a [proposta de 01/12](infinitepay-api-key-proposta.md).

## 1. O que a documentação oficial diz hoje

Fonte: [infinitepay.io/checkout-documentacao](https://www.infinitepay.io/checkout-documentacao), lida em 02/12/2026.

| Ponto | Oficial |
| --- | --- |
| Criar link | `POST https://api.checkout.infinitepay.io/links`. Sem chave basta `handle` no corpo |
| API Key | header `X-Api-Key`, começa com `inchk_`, aparece **uma vez**, até 5 ativas, excluir é irreversível. Só no servidor. Com chave, `handle` é opcional; se forem as duas, precisam ser da mesma conta (senão 403) |
| `options` | **exigem chave**: `single_payment`, `valid_until`, `assured_installments`, `require_delivery_address`, `payment_methods_enabled`, `discounts` |
| `single_payment: true` | "o link conclui apenas um pagamento"; novas tentativas no mesmo link são bloqueadas |
| `valid_until` | ISO 8601, no futuro e até 1 ano. Sem ele o link **nunca expira** |
| Mesmo `order_nsu` | não dá erro. Requisição **idêntica pode** devolver o mesmo link; conteúdo diferente cria link novo |
| Cancelar link | não existe. Estorno só pelo App ou Conta Web |
| Consulta de link | não existe consulta por `order_nsu` |
| Webhook | sem assinatura; `webhook_url` simples (aprovação) ou objeto `webhook` com eventos `created`, `paid`, `settled`, `canceled`, `refunded`, `payment_failed`. Fora de 2xx é reenviado |
| `payment_check` | exige `handle`, `order_nsu`, `transaction_nsu`, `slug`; se algo não bate responde 200 com `paid: false`. Com chave, `handle` da mesma conta |
| Valores | centavos; mínimo **R$ 1,00 por pagamento**; `paid_amount` pode ser maior que `amount` (juros do parcelamento repassados) |
| Sandbox | não existe: o teste é uma compra real (mínimo R$ 1,00) estornada depois |

**O que a documentação não responde** e só um teste real mostra: se a resposta com chave traz algo além da URL; se a requisição idêntica de fato devolve o mesmo link; se um Pix gerado antes de `valid_until` ainda pode ser pago depois; o que acontece com um pagamento de cartão em andamento quando o link vence; como o link pago/vencido aparece para o cliente.

**Produção, últimos 60 dias (leitura):** Pix confirmado sempre pelo valor exato (245), cartão sempre acima do total (108, juros repassados), nenhum pagamento abaixo do total. Não há desconto geral de Pix ligado na conta, e ele precisa continuar desligado (ver riscos).

## 2. Como funciona hoje

`app/api/reservations/route.ts` → `startReservationCheckout` (`lib/reservations/checkout.ts`) → `InfinitePayProvider.createCheckout` (`lib/payments/infinitepay.ts`):

- corpo: `handle`, `order_nsu` = id da reserva, um item `quantidade × unitário` (o total da reserva), `redirect_url`, `webhook_url`, `customer`. **Sem chave e sem `options`**: todo link emitido até hoje aceita vários pagamentos e nunca expira;
- o banco (`begin_reservation_checkout`) dá a um envio por vez a concessão de chamar a InfinitePay; `complete_…` grava o link e fixa o prazo em `created_at + 2 h`; uma falha incerta (`fail_…`) encurta a reserva para no máximo 15 min, e o reenvio da mesma chave pede um link de novo para o mesmo `order_nsu`;
- confirmação: webhook e retorno gravam o par (`transaction_nsu`, `slug`) em `payment_references` e confirmam pelo `payment_check`; a fila reconsulta só quem tem o par (PR #79).

## 3. Arquitetura recomendada

### Corpo do link (com a opção ligada)

```
X-Api-Key: <servidor, variável INFINITEPAY_API_KEY>
{ handle, order_nsu, items, redirect_url, webhook_url, customer,
  options: { single_payment: true, valid_until: "<created_at + 120 min, ISO com -03:00>" } }
```

| Requisito | Decisão |
| --- | --- |
| Um pagamento por link | `single_payment: true` |
| Validade = pré-reserva | `valid_until` = **`reservations.created_at + 120 min`**: horário absoluto calculado e gravado pelo banco na tentativa antes da chamada, e lido de lá. Não usa `expires_at`, que muda (a falha incerta encurta, a conclusão estende) |
| Corpo idêntico na repetição | tudo no corpo é derivado da reserva gravada (id, total, quantidade, título, cliente, `created_at`). Um reenvio da mesma chave manda byte a byte o mesmo corpo, o caso em que a InfinitePay "pode" devolver o mesmo link |
| Valor exato | item único `quantidade × unitário`, com `quantidade × unitário = total_cents` (invariante do banco, já conferido antes da chamada: `INCONSISTENT_AMOUNT`). `handle` continua no corpo: a InfinitePay recusa com 403 se a chave for de outra conta |
| Identificador | `order_nsu` = id da reserva, como hoje. A confirmação não muda: par do webhook/retorno + `payment_check` |
| Margem mínima | se faltarem menos de 10 min para `valid_until`, não cria link (falha certa `LINK_WINDOW_TOO_SHORT`, recusa como `CLOSED`, a chave acaba) |
| Opções proibidas | **não usar `discounts`**: cobraria menos que `total_cents` e a confirmação recusaria por valor. Desconto de cupom vai no total da reserva, nunca no gateway. `assured_installments` e `payment_methods_enabled` ficam de fora |
| Registro | colunas novas em `reservation_checkout_attempts`: `link_valid_until` e `link_single_payment` (migration aditiva), gravadas antes da chamada. Tentativa concluída com elas = link protegido; nulo = link sem proteção (todos os anteriores) |
| Ligar e desligar | `INFINITEPAY_LINK_OPTIONS=true` à parte da chave. Desligada, o corpo e o cabeçalho são **idênticos aos de hoje** e nada novo é chamado no banco. Ligada sem chave: falha certa, sem link |

### Falhas

| Situação | Tratamento |
| --- | --- |
| Timeout ou resposta ilegível | como hoje: incerta, reserva fica até 15 min, o reenvio repete o mesmo corpo. Com `single_payment` e `valid_until`, um link "fantasma" aceita no máximo um pagamento e morre no prazo |
| 401/403 (chave inválida, revogada ou de outra conta) | falha **certa** `PROVIDER_AUTH_REJECTED`: nada foi criado e **nunca se cria link sem proteção no lugar** (D2). O cliente vê erro controlado, sem cobrança; a tentativa fica `FAILED_DEFINITE` com o código; alerta técnico só com o código |
| 400, 404 ou 422 com `options` | certa, `LINK_OPTIONS_REJECTED`, mesmo tratamento |
| Proteção indisponível no banco (função ausente, erro) | certa, `LINK_PROTECTION_UNAVAILABLE`, sem chamar a InfinitePay |
| Outras respostas (5xx, 408, 429, corpo ilegível) | incertas, como hoje |
| Banco não grava o link depois de criado | como hoje (`complete_…` repetido com o mesmo token; senão incerta) |

### Pagamento duplicado e tardio

- **Mesmo link:** bloqueado por `single_payment` (a confirmar no teste T3).
- **Dois links para o mesmo pedido** (repetição depois de falha incerta, se a InfinitePay não devolver o mesmo link): cada um aceita um pagamento. Continua coberto pelo alerta `DUPLICATE_PAYMENT` do PR #79; estorno pelo App.
- **Depois do prazo:** o link novo morre em `created_at + 120 min`. O que já estiver em andamento (Pix gerado antes, a confirmar no teste T4) é tratado como hoje: o webhook confirma se houver vaga, senão vira `PAYMENT_APPROVED_WITHOUT_CAPACITY` e alerta.
- **Links já emitidos:** continuam sem prazo e aceitando vários pagamentos; não há como cancelar. O webhook atual e o `payment_check` seguem atendendo. O risco some aos poucos, conforme cada sessão passa.

### Webhook e reconciliação

Nada muda: o `order_nsu` continua sendo o id da reserva; o par chega no webhook e no retorno; a fila do #79 consulta só com o par. A coluna nova serve para triagem, não para a confirmação. Eventos `refunded`/`canceled` (objeto `webhook`) ficam para depois. Trocar `webhook_url` por `webhook` muda o corpo e merece teste próprio.

## 4. API Key — configuração segura (feita pelo dono da conta)

Ninguém além do dono vê a chave: nem o chat, nem o repositório, nem logs, nem o navegador.

1. **Criar:** App ou Conta Web → Configurações do Checkout → Checkout Integrado ligado → criar API Key com nome `alma-azul-site-producao`. Copiar direto para o passo 2. Não colar em chat, e-mail ou nota.
2. **Cadastrar na Vercel:** projeto `imers-o-parano-land-page` → Settings → Environment Variables → `INFINITEPAY_API_KEY`, marcada **Sensitive**, ambiente **só Production**. Sem prefixo `NEXT_PUBLIC_`, o que impede o Next de mandá-la ao navegador.
3. **Não ligar nada:** a chave sozinha não muda o comportamento. Ela só é usada com `INFINITEPAY_LINK_OPTIONS=true`, que entra depois dos testes, com autorização. A variável nova só vale para deploys feitos depois dela.
4. **Preview e local:** sem chave. Preview usa o banco de produção. O teste local usa gateway simulado.
5. **Rotação** (anual, ou se houver suspeita): criar a chave nova (até 5 ativas) → trocar o valor na Vercel → redeploy → conferir um link novo → excluir a antiga na InfinitePay.
6. **Revogação de emergência:** excluir a chave na InfinitePay (irreversível) e, em seguida, `INFINITEPAY_LINK_OPTIONS` desligada + redeploy. A criação de links volta ao corpo de hoje.
7. **Compatibilidade:** `INFINITEPAY_HANDLE` continua obrigatória (link sem opções e `payment_check`). `payment_check` continua sem chave.

O código vai garantir: a chave só é lida em `lib/payments/infinitepay.ts`, importado só por rotas de servidor (um teste recusa qualquer importação a partir de componente `"use client"`; o pacote `server-only` não está no projeto hoje); erros e logs registram só códigos (`causeCode`), nunca header nem corpo de requisição; um teste confere que o valor da chave não aparece em nenhum log, evento ou resposta.

## 5. Cupons no checkout (preparação, sem interface pública)

Regras já no banco (fase 2): percentual de 1 a 99; desconto por participante, arredondado meio centavo para cima; unitário final gravado em `unit_price_cents`; `total_cents = quantidade × unitário final`; preço de lista, percentual e valores congelados em `coupon_redemptions`.

| Ponto | Desenho |
| --- | --- |
| Valor enviado | sempre `total_cents` da reserva, que já tem o desconto. Nunca `options.discounts` |
| Mínimo | `coupon_settings.min_charge_cents = 100` (R$ 1,00 por pagamento), gravado só com autorização. Total abaixo disso: `COUPON_BELOW_MIN_CHARGE`, sem reserva. Um pagamento por reserva, então o mínimo vale para o total, não para cada participante |
| Prévia × checkout | a prévia (`preview_coupon`) é só leitura. No envio, o cliente manda o total que viu. Se o banco calcular outro (cupom esgotado, desativado, preço da turma mudou), recusa com 409 e a prévia nova, sem criar reserva nem link. Nunca cobra valor diferente do mostrado |
| Idempotência | o código do cupom e o total esperado entram na verificação da chave: mesma chave com outro cupom = `MISMATCH` (nova chave), como já acontece com quantidade e turma. Exige nova assinatura de `begin_reservation_checkout` |
| Limite de uso | o uso é reservado na pré-reserva e liberado se ela expira sem pagamento. Com `valid_until`, o link morre junto, o que reduz o "pago depois de liberado". O excesso por pagamento tardio continua sinalizado (`overLimit`), nunca recusado |
| Cancelamento e tardio | regras atuais; o cupom acompanha a reserva no Stand-by |
| Ordem | links únicos antes dos cupons: um cupom baixa o total para perto do mínimo, e um link reaproveitável com desconto é o pior caso |

## 6. Testes

**Isolados (CI, sem rede):** PGlite com todas as migrations, Postgres real para a concorrência, InfinitePay simulada.

| Cenário | O que prova |
| --- | --- |
| Corpo com opções | `single_payment`, `valid_until = created_at + 120 min` em -03:00, header só com a opção ligada, sem `discounts` |
| Corpo sem opções | idêntico byte a byte ao de hoje (flag desligada ou sem chave) |
| Repetição da mesma tentativa | depois de timeout, o reenvio manda o mesmo corpo e grava um único link |
| Margem mínima | menos de 10 min: nenhum link |
| Falha ao criar | 401/403 e opção recusada: definitivas, reserva cancelada, código certo, alerta |
| Timeout | incerta, 15 min, sem cancelar |
| Webhook duplicado | uma confirmação e um evento |
| Pagamento tardio | depois do prazo, com e sem vaga |
| Reconciliação | par gravado, fila, `DUPLICATE_PAYMENT` com dois links do mesmo pedido |
| Reservas existentes | links antigos (coluna nula) confirmam como hoje |
| Desconto | totais com cupom, mínimo de 100, prévia diferente do checkout, mesma chave com outro cupom, limite disputado em paralelo |
| Chave | nunca aparece em log, evento, resposta, `payment_events` ou HTML |

**Reais (exigem chave; planejados pela D3, executados só com nova aprovação de procedimento, valor e estorno):** valor de R$ 1,00 por pagamento, estornado depois pelo App. Não usam reserva: um script local que o próprio dono roda no Terminal dele, lendo a chave por entrada oculta (`read -s`), sem `webhook_url` (para não tocar o webhook de produção) e com `redirect_url` para a página inicial do site.

| Teste | Custo |
| --- | --- |
| T1 criar link com opções e guardar a resposta (sem a chave) | 0 |
| T2 mesma requisição de novo: mesmo link? | 0 |
| T3 pagar com Pix e tentar pagar de novo no mesmo link | R$ 1,00 |
| T4 link com validade de 5 min: gerar o Pix antes e pagar depois | até R$ 1,00 |
| T5 link vencido aberto: o que o cliente vê | 0 |
| T6 `payment_check` dos pagamentos com o par do retorno | 0 |
| T7 estornar T3 e T4 pelo App | — |

Total: até **R$ 2,00** mais as taxas, devolvidos pelo estorno.

## 7. Riscos financeiros

| Risco | Mitigação |
| --- | --- |
| `single_payment`/`valid_until` não funcionam como documentado | testes T2–T5 antes de ligar; alertas do #79 continuam valendo |
| Desconto geral de Pix ligado na conta | cobraria menos que o total e toda confirmação Pix falharia por valor. Manter desligado nas Configurações do Checkout; o monitoramento já mostra "Pix sempre igual ao total" |
| Chave revogada ou de outra conta | 403 é definitiva; política em D2 |
| Links antigos sem proteção | sem cancelamento possível; somem com as sessões; webhook e fila continuam |
| Pix pago depois do prazo | confirmado se houver vaga; sem vaga, alerta e estorno manual |
| Repetição gerar outro link | corpo idêntico; se mesmo assim vier outro link, `DUPLICATE_PAYMENT` |
| Cupom abaixo do mínimo | recusa antes do link |
| Vazamento da chave | Sensitive, só Production, sem `NEXT_PUBLIC_`, rotação e exclusão documentadas |

## 8. Desligar e voltar ao fluxo anterior

1. Na Vercel, remover `INFINITEPAY_LINK_OPTIONS` (ou deixar diferente de `true`) em Production e fazer redeploy do deployment atual. Em ~2 min a criação volta ao corpo de hoje.
2. Nada no banco precisa mudar: as colunas novas ficam nulas para os links seguintes e as funções novas deixam de ser chamadas.
3. Reservas e links criados com proteção continuam valendo até o prazo. Webhook, retorno e fila não dependem da variável.
4. A chave pode continuar cadastrada; se o problema for a chave, ver a revogação na seção 4.
5. Nunca: apagar tentativas, mudar reservas à mão ou remover a migration com links protegidos em circulação.

## 9. PRs

1. **4B-1: link com opções, desligado.** Provider com chave e `options`, `valid_until` vindo do banco, margem mínima, códigos de falha, migration aditiva das duas colunas (preflight, postcheck, rollback), testes isolados. Merge e migration não mudam nada sem a variável.
2. **4B-2: roteiro do teste real e painel.** Script local de teste (sem webhook), runbook, coluna "link protegido" no detalhe da reserva e alerta de falha de opções.
3. **Ativação** (sem PR): chave na Vercel, testes T1–T7, então `INFINITEPAY_LINK_OPTIONS=true` e acompanhamento.
4. **5A: cupom no `POST /api/reservations`**, sem interface: nova assinatura de `begin_reservation_checkout` com código e total esperado, prévia por API, `COUPONS_CHECKOUT_ENABLED` desligada.
5. **5B: campo de cupom no formulário**, homologação isolada, `min_charge_cents = 100` e ativação, cada passo com autorização.

## 10. Decisões (aprovadas em 02/12/2026)

- **D1 — validade:** 120 min contados da criação da reserva, em horário absoluto calculado e gravado pelo servidor.
- **D2 — chave recusada (401/403) com a opção ligada:** não criar link sem proteção. Erro controlado ao cliente, sem cobrança; reserva e trilha preservadas pelas regras de idempotência (falha certa: a vaga volta, nada é apagado; se uma tentativa anterior ficou incerta, a reserva fica até 15 min como hoje); alerta técnico só com o código. Desligada, fluxo de hoje sem nenhuma mudança. Para voltar, seção 8.
- **D3 — testes reais:** autorizados só como planejamento. Executar exige aprovação separada com procedimento, valor e estorno.
- **D4 — API Key:** não cadastrar ainda; instruções na seção 4.
- **D5 — mínimo:** R$ 1,00 por pedido (`min_charge_cents = 100` quando os cupons forem ativados), valendo também para pedidos com cupom.

## 11. Cupons: mínimo de participantes por reserva (planejado, não implementado)

Regra aprovada: o cupom pode exigir um número mínimo de participantes **no mesmo pedido** (padrão 1). Exemplo: `REMADAEMDOBRO`, 10%, mínimo 2.

| Área | Impacto |
| --- | --- |
| Banco | `coupons.min_quantity integer not null default 1 check (min_quantity between 1 and 20)` (20 é o máximo por reserva no banco e no formulário; um mínimo acima das vagas da turma simplesmente não se aplica)`; cupons existentes ficam com 1 e não mudam. Nova recusa `COUPON_MIN_QUANTITY` em `coupon_rejection`, usada pela prévia e de novo dentro da criação da pré-reserva (com a turma travada). `coupon_redemptions` passa a congelar o mínimo vigente. Depois do primeiro uso, o mínimo fica travado como o percentual |
| Desconto | igual para todos os participantes do pedido (unitário com desconto × quantidade). Compras separadas não somam |
| Mínimo de cobrança | o total final continua ≥ R$ 1,00; abaixo disso, `COUPON_BELOW_MIN_CHARGE` |
| Painel | campo "Mínimo de participantes por reserva" no formulário (padrão 1, inteiro ≥ 1), coluna na lista e no detalhe; edição concorrente pela mesma trava de versão |
| API e prévia | a prévia devolve o mínimo; se a quantidade cair abaixo dele, o desconto some e a resposta traz o novo total para o cliente confirmar. O `POST /api/reservations` recebe o total que o cliente viu e recusa (409, com a prévia nova) se não bater |
| Checkout | quantidade e cupom já fazem parte da verificação da chave de idempotência; mudar a quantidade depois de iniciar continua `MISMATCH` |
| Testes | mínimo 1 (sem mudança), 2 com 1 e 2 participantes, quantidade reduzida entre prévia e envio, limite de usos disputado, total abaixo de R$ 1,00, edição travada depois do uso |

Fica para a fase de cupons (5A/5B), com migration própria.
