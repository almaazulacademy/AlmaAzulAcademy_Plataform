# Proposta: links com pagamento único e validade (não implementada)

[Reconciliação](payment-reconciliation.md)

> **Substituída** pela arquitetura de 02/12/2026: [infinitepay-links-unicos.md](infinitepay-links-unicos.md).

Pela [documentação oficial](https://www.infinitepay.io/checkout-documentacao) (01/12/2026), um link sem opções **nunca expira e aceita mais de um pagamento**. `options.single_payment` e `options.valid_until` resolvem, e exigem API Key no header `X-Api-Key`. Não há sandbox, cancelamento de link nem estorno por API.

| Item | Proposta |
| --- | --- |
| Pagamento único | `options.single_payment: true` |
| Validade | `options.valid_until` = `expires_at` gravado na reserva (2 h), em ISO 8601 com fuso |
| Identificador | `order_nsu` = id da reserva, como hoje. `provider_reference` não identifica: a criação não devolve slug |
| Valor | mínimo de R$ 1,00 por pagamento (100 centavos). `coupon_settings.min_charge_cents` recebe 100 só com autorização; total abaixo disso é recusado antes do link |
| Duplicado ou tardio | `single_payment` e `valid_until` reduzem; os alertas do `payment_references` continuam, porque Pix gerado antes do prazo e links antigos seguem possíveis. Estorno só pelo app |
| Links antigos | criados sem opções: nunca expiram nem recusam segundo pagamento. A proteção vale só para os novos |
| Confirmação | sem mudança: webhook, retorno e `payment_check` iguais. A `handle` continua no corpo e precisa ser da conta da chave (senão 403) |
| Credencial | `INFINITEPAY_API_KEY`, Secret, só Production. Criada e colada pelo dono da conta; nunca em chat, log, repositório ou Preview |
| Ativação | variável `INFINITEPAY_LINK_OPTIONS=true` à parte. Desligada, o corpo enviado é idêntico ao atual |
| Falha | 401/403 ou opção recusada: não gera link sem proteção em silêncio; recusa e alerta |

## A comprovar antes de propor implantação

Não verificado: exige chave real e cria links reais na conta. Roteiro, com autorização e valor de R$ 1,00: (1) a resposta de `POST /links` com chave; (2) segunda tentativa num link pago; (3) pagamento depois de `valid_until`, inclusive Pix gerado antes e pago depois; (4) webhook e `payment_check` iguais; (5) mesma requisição repetida, com `valid_until` igual e diferente (o #78 precisa reenviar o corpo idêntico); (6) estorno pelo app. Desligar a variável volta ao corpo atual.
