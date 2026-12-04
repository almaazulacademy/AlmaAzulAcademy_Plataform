# Link protegido — pagamento único e validade (fase 4B-1)

[Idempotência do link](reservation-checkout-idempotency.md) · [Reconciliação](payment-reconciliation.md)

**Estado: LIGADA em Production desde 04/12/2026 às 10:22:45 (BRT)**: `INFINITEPAY_LINK_OPTIONS=true` só em Production, deployment `3frsaokwy` (mesmo código `d1133f4`). Registro, contingência e acompanhamento das primeiras vendas em [Ativação em Production](#ativação-em-production-04122026). Migration `202612040001` aplicada em 02/12/2026 às 13:02 (BRT). A arquitetura aprovada (decisões D1–D5) está em [infinitepay-links-unicos.md](infinitepay-links-unicos.md) (PR #80, na main desde 02/12/2026).

## O que muda

| | Desligada (até 04/12/2026) | Ligada (`INFINITEPAY_LINK_OPTIONS=true`, desde 04/12/2026) |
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

## Ativação em Production (04/12/2026)

### Preflight (somente leitura, 10:15–10:20 BRT)

| Item | Resultado |
| --- | --- |
| Código | `main` = `d1133f4`, CI verde (run 47340401639); domínio servindo `nv2b602qj` (`d1133f4`) |
| `LINK_PROTECTION_POSTCHECK_OK` | 0 falhas; 5 funções com o hash publicado; 0 de 11 tentativas protegidas |
| `REFUNDS_POSTCHECK_OK` (B) | 0 falhas; reservas 1698 `ac2ec3bc…`, eventos 19337 `4c484688…`, referências 9 `5f14c386…`, outras funções 226 `0701159d…`, 0 estornos |
| Postcheck A | as 2 funções próprias da A OK; as 4 que a B substituiu mostram os hashes finais da B (esperado: o postcheck da A é anterior à B) |
| `INFINITEPAY_API_KEY` | existe, Sensitive, só Production, sem alteração desde 02/12 15:46. O `nv2b602qj` foi gerado depois (04/12 10:05), então a chave estava no ambiente de execução; é a mesma chave dos T1–T7 de 03/12. Valor nunca lido |
| `INFINITEPAY_LINK_OPTIONS`, `COUPONS_CHECKOUT_ENABLED` | ausentes (28 variáveis) |
| Operação | 0 tentativas em curso, 0 pré-reservas segurando vaga, 0 alertas de pagamento abertos, 0 transações longas, 0 locks em espera, nenhuma turma nas 6 h seguintes; `needsReview` = 54 (linha de base); 0 cupons |

### Ativação

1. 10:20: `INFINITEPAY_LINK_OPTIONS` = `true` criada pelo painel da Vercel, tipo Config, **só Production** (29 variáveis; valor conferido `'true'` pela API). Nenhuma outra variável mudou.
2. 10:21: Redeploy do `nv2b602qj` (mesmo código, sem commit). Novo deployment **`3frsaokwy`** (`dpl_HPjk7VwjF5ZgpUYzLUXtBAhGE8nA`), Ready às **10:22:45**; `www.almaazulacademy.com.br`, `almaazulacademy.com.br` e `imers-o-parano-land-page.vercel.app` apontam para ele.

### Postcheck da ativação (10:23–10:30)

- Agenda (91 turmas), formulário de reserva (sem campo de cupom) e `/admin` (Caixa: bruto R$ 153.683, estornos R$ 0, sem destino R$ 7.710 / 59; 54 para revisar; 1.141 confirmadas) iguais a antes.
- Logs do `3frsaokwy`: nenhum erro; 133 requisições, só 404 em `/favicon.ico`; nenhum `checkout_link_protection_failed`.
- `LINK_PROTECTION_POSTCHECK_OK` e `REFUNDS_POSTCHECK_OK` com **as mesmas impressões** do preflight: nenhuma reserva, valor, vaga, evento, referência ou tentativa mudou. Nenhuma reserva fictícia nem pagamento de teste.

### Primeiras vendas reais

`supabase/diagnostics/reservation_checkout_link_protection_first_sales.sql` (somente leitura, `desde` = 10:22:45) separa **link criado** (tentativa `COMPLETED`) de **pagamento confirmado** (evento de pagamento) e confere, por reserva: link protegido, validade = `created_at` + 120 min, valor do link = total do banco = quantidade × unitário, um link por reserva, confirmação única, nenhuma confirmação depois do início, referência da transação, alertas e concessões presas. Testado em produção: com `desde` em 03/12 ele acusa as 6 vendas de 03/12 como "sem proteção" (correto, anteriores à ativação); com `desde` = ativação, 0 reservas e 0 falhas.

Conferência de 04/12/2026 às 12:58 (somente leitura): **3 vendas conferidas, 3 de 5**. A validação das primeiras vendas fica aberta até a 5ª.

| Venda | Reserva | Link protegido | Pagamento |
| --- | --- | --- | --- |
| 1 | `9BB6AC832A`, criada 12:00:51, 1 × R$ 70 | 1 link, pagamento único, vence 14:00:51 (120 min; diferença 0,0 s); link = banco = R$ 70 | webhook 12:31:47 → `PAYMENT_CONFIRMED` R$ 70 às 12:31:48; referência `APPROVED`, sem alerta |
| 2 | `7E7E851923`, criada 12:05:15, 1 × R$ 70 | 1 link, vence 14:05:15 (diferença 0,6 s, truncada ao segundo); R$ 70 | webhook 12:07:22 → confirmado R$ 70 às 12:07:23; `APPROVED`, sem alerta |
| 3 | `57B533C44E`, criada 12:05:27, 2 × R$ 70 | 1 link, vence 14:05:27 (diferença 0,6 s); R$ 140 | webhook 12:07:41 → confirmado R$ 140 às 12:07:42; `APPROVED`, sem alerta |
| 4–5 | pendentes | — | — |

**Conferências da janela:**
- 0 falhas de proteção ou autenticação nas tentativas das últimas 24 h e 0 links duplicados.
- 0 confirmações duplicadas ou depois do início da turma, que é 05/12 às 15:00.
- 0 alertas de pagamento abertos e 0 webhooks órfãos ou com falha.
- Requisições: `POST /api/reservations` 201 ×3, webhook 200 ×3 e nenhum 5xx.
- Cada venda gerou 1 alerta interno de última hora `PRIORITARIO`, enviado. É esperado: a turma começa em menos de 48 h.
- Nenhuma ação no painel e nenhuma reserva antiga alterada.

**Observações sem efeito financeiro:**
- "Pagamentos para revisar" foi de 54 para 53 porque `628DCDF457` (04/11) saiu da janela móvel de 30 dias do contador. Não houve resolução.
- `charged_cents` fica vazio nas referências criadas pelo webhook, como nas 9 anteriores: só a consulta `payment_check` o preenche.
- A sincronização com a planilha da venda 1 recebeu HTTP 503 do Google (tentativa 1 de 5). O job fica pendente e é retomado na próxima confirmação bem-sucedida; a venda está correta no banco.

Rodar a consulta depois da 4ª e da 5ª reserva e completar a tabela. Os logs de execução do plano Hobby guardam só cerca de 30 min: conferir logo depois da venda.

### Contingência

Gatilhos para desligar: qualquer `FALHOU` na consulta acima, `checkout_link_protection_failed` nos logs, cliente sem link, `PROVIDER_AUTH_REJECTED`/`MISSING_API_KEY` (a D2 trava novas vendas até corrigir).

1. **Interromper e diagnosticar**: rodar a consulta das primeiras vendas e o relatório (`reservation_checkout_link_protection_report.sql`); guardar a saída.
2. **Desligar** (≈2 min): na Vercel, remover `INFINITEPAY_LINK_OPTIONS` de Production (ou trocar o valor para `false`) e fazer Redeploy do deployment atual. Alternativa imediata: **Instant Rollback para o `nv2b602qj`** (mesmo código, gerado antes da variável, portanto sem a proteção); depois remover a variável para que o próximo deploy não a religue.
3. **Preservar o histórico**: não apagar tentativas, eventos, referências, estornos, colunas ou migrations. A migration `202612040001` fica: sem a variável, nada a chama.
4. **Links já emitidos não mudam**: um link protegido emitido continua de pagamento único e vence no prazo gravado, mesmo depois de desligar. Desligar só afeta links novos.
5. Conferir: `LINK_PROTECTION_OFF_OK` (`reservation_checkout_link_protection_off_check.sql`, `desde` = horário do novo deploy) na venda seguinte.

### Riscos residuais

- **Pix gerado antes do vencimento e pago depois** (T4): o Pix tem prazo próprio (dias) e é aceito. Segue a regra de pagamento tardio: confirma se ainda houver vaga e a turma não começou; sem vaga vira alerta "aprovado sem vaga"; depois do início vira "Pago depois do início da turma" (Correção A), sem confirmar nem enviar e-mail.
- **Estorno invisível** no `payment_check` (T7): só conta o que for registrado no painel (Correção B).
- **Chave revogada ou trocada** trava novas vendas (erro controlado, sem cobrança) até corrigir ou desligar.
- **Tela "Algo deu errado"** da InfinitePay para link pago ou vencido, sem explicação ao cliente.
- **Desconto geral de Pix** na conta InfinitePay precisa continuar desligado (mudaria o valor cobrado).
- Links sem proteção criados antes de 10:22:45 continuam válidos até o prazo da reserva (no máximo 2 h): nenhum estava aberto na ativação.
