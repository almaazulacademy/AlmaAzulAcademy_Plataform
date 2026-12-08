# Cupons de desconto

[README](../README.md) · [Pagamentos](payments.md) · [Banco](database.md) · [Stand-by](reservation-standby.md) · [Eventos especiais](special-events.md)

**Estado (07/12/2026):** migration da fase 2 aplicada em produção em 13/11/2026; fase 3 (painel) na `main`, com `202612010001_coupon_update_guard.sql` aplicada e `COUPONS_ADMIN_ENABLED=true` só em Production desde 01/12/2026. **Etapa 1 (mínimo de participantes) em produção desde 04/12/2026**: `202612070001_coupon_min_quantity.sql` aplicada por volta das 14:23 (postcheck OK) e #88 mergeado (`cff81d4`). **Etapa 2 (checkout protegido com cupom) em produção desde 04/12/2026**: `202612080001_reservation_checkout_coupons.sql` aplicada por volta das 15:02 (postcheck OK) e #89 mergeado (`228b17f`). **Etapa 3 (campo no formulário público) e Etapa 3.1 (valor conferido) na `main` desde 05/12/2026 (#90).** A migration `202612090001_reservation_checkout_expected_total.sql` foi aplicada em produção em 05/12/2026, às 13:10 BRT (postcheck OK; só as 4 funções previstas mudaram, nenhuma linha de dados). **Limite de tentativas de cupom:** migration `202612100001_coupon_attempt_throttle.sql` aplicada em produção em 07/12/2026, às 19:16 BRT (postcheck OK); código no PR #91. `COUPONS_CHECKOUT_ENABLED` ausente (desligada), `coupon_settings.min_charge_cents` nulo e nenhum cupom criado em produção. Com a variável desligada, o formulário público continua sem campo de cupom.

| Fase | Conteúdo | Estado |
| --- | --- | --- |
| 1 | Diagnóstico e arquitetura | Aprovada em 02/11/2026 |
| 2 | Banco, regras, concorrência, auditoria, diagnósticos e rollback | Na `main` desde 12/11/2026 (PR #63); migration aplicada em produção em 13/11/2026 |
| 3 | Painel: Marketing → Cupons de desconto | Na `main`; guarda de edição aplicada e `COUPONS_ADMIN_ENABLED=true` em Production (01/12/2026) |
| Etapa 1 | Mínimo de participantes por reserva (`202612070001`) | Em produção desde 04/12/2026 (#88, `cff81d4`) |
| Etapa 2 | Checkout protegido com cupom (`202612080001`): servidor e banco, sem campo público | Em produção desde 04/12/2026 (#89, `228b17f`); `COUPONS_CHECKOUT_ENABLED` desligada |
| Etapa 3 | Campo público no formulário (prévia, aplicação, remoção), sem migration | Na `main` (#90, 05/12/2026); `COUPONS_CHECKOUT_ENABLED` desligada |
| Etapa 3.1 | Valor conferido no checkout (`202612090001`, A3) | PR #90; migration aplicada em produção em 05/12/2026 |
| Limite | Limite de tentativas de cupom (`202612100001`) | PR #91; migration aplicada em produção em 07/12/2026 |
| 5b | Relatórios (detalhe da reserva, lista, métricas) | Pendente |
| 6 | Homologação e ativação | Pendente |

## Regras da primeira versão (decisões de 02/11/2026)

- Desconto só percentual, **de 1% a 99%**. Cortesia (100%) segue pela confirmação manual que já existe.
- Um cupom por reserva; nenhum cupom criado nem aplicado automaticamente.
- Arredondamento **por participante**, meio centavo para cima: `unitário final = unitário − floor((unitário × % + 50) / 100)`. O total é sempre `quantidade × unitário final` — o mesmo valor mostrado, cobrado e comparado na confirmação.
- **1 uso = 1 reserva**, qualquer que seja o número de participantes.
- **Mínimo de participantes por reserva** (decisão de 04/12/2026): de 1 a 20, padrão 1 (sem mínimo). Conta os participantes da mesma reserva, nunca compras somadas. Abaixo do mínimo o cupom não se aplica (`COUPON_MIN_QUANTITY`, com o número exigido); a partir dele o desconto vale para todos. Ex.: 10% a partir de 2 → 2 × R$ 70,00 = R$ 126,00. O banco confere na prévia e de novo na pré-reserva, sob a trava do cupom; o navegador não decide.
- Validade pela **data da compra no horário de Brasília**, com início e término inclusivos e opcionais.
- Código com 3 a 32 caracteres (A–Z, 0–9 e hífen), guardado em maiúsculas; o cliente pode digitar em minúsculas. Duplicado é recusado sem diferença de caixa.
- Aplicabilidade: todas as experiências regulares, ou experiências selecionadas. **Evento especial só aceita cupom quando é selecionado.**
- O uso fica **reservado** enquanto a pré-reserva vale (inclusive na janela de segurança do pagamento) e **contado para sempre** depois de pago, mesmo se a reserva for cancelada. Só o ADMIN libera, com justificativa, o uso de uma reserva paga e depois cancelada.
- **ADMIN** cria, edita, ativa, desativa e libera; **OPERATOR** só consulta.
- Depois do primeiro uso (qualquer um, mesmo expirado), código, percentual, mínimo de participantes e aplicabilidade ficam travados. O limite nunca é reduzido abaixo dos usos que já contam; manter ou subir um limite que um pagamento tardio já ultrapassou é permitido, para o cupom continuar editável.
- Campo no checkout: sempre nas experiências regulares; em evento especial, só quando algum cupom ativo e não vencido o seleciona.

## Onde o desconto mora

`reservations.total_cents` é `quantity × unit_price_cents` por invariante do banco (coluna gerada no repositório; CHECK + gatilho `set_reservation_total_cents` no schema legado de produção). Todo o resto lê `total_cents` como "valor pago": confirmação, reconciliação, painel, receita, Stand-by e a coluna "Valor total pago" da planilha.

Por isso a reserva com cupom nasce com `unit_price_cents` **já descontado**, e o preço de lista, o percentual e os valores ficam congelados em `coupon_redemptions`. Consequências:

- Nenhum caminho de pagamento muda. `POST /api/reservations` já envia à InfinitePay `quantidade × total/quantidade`, que passa a ser o unitário com desconto, sem sobra de centavo.
- Receita do painel, ticket médio e planilha passam a contar o valor líquido, sem mudança nelas.
- Reserva sem cupom não passa por nada novo: continua em `create_pre_reservation`, que a migration não toca.

## Banco

| Objeto | Papel |
| --- | --- |
| `coupons` | Código, percentual, validade (`date`), limite, aplicabilidade, status, descrição, autoria |
| `coupon_experiences` | Experiências de um cupom `SELECTED` |
| `coupon_redemptions` | Um uso por reserva, com código, percentual, quantidade, preço de lista, unitário final, total original, desconto e total cobrado; liberação manual |
| `coupon_settings` | `min_charge_cents`: mínimo de cobrança. **Nulo = nenhum cupom é aplicado** |

As quatro tabelas têm RLS ligada, nenhuma política e nenhum privilégio para `anon`, `authenticated` ou `service_role`: tudo passa pelas RPCs. O gatilho `coupon_redemptions_history_guard` impede alterar os valores de um uso ou apagá-lo; só a liberação pode ser gravada, uma vez.

### RPCs do servidor (só `service_role`)

| Função | Uso |
| --- | --- |
| `preview_coupon(session, quantidade, código)` | Prévia do checkout. Só leitura; devolve os valores ou `{ ok: false, reason }` |
| `coupon_field_visible(session)` | O checkout mostra o campo? |
| `create_pre_reservation_with_coupon(…, código)` | Pré-reserva com cupom (ver abaixo) |
| `admin_list_coupons(ator)` / `admin_get_coupon(ator, cupom)` | Consulta: ADMIN e OPERATOR |
| `admin_create_coupon`, `admin_update_coupon`, `admin_set_coupon_status` | Gestão: só ADMIN, com registro em `admin_audit_log` |
| `admin_release_coupon_redemption(ator, uso, motivo)` | Liberação manual: só ADMIN, só de reserva paga e cancelada |

### Pré-reserva com cupom

Uma transação só:

1. Repetição da mesma chave de idempotência → a reserva como foi gravada, com o cupom que ela tiver (ou nenhum). Nunca aplica desconto de novo.
2. `coupon_settings.min_charge_cents` nulo → `COUPON_UNAVAILABLE`.
3. Trava a linha do cupom (`FOR UPDATE`) e confere de novo a chave.
4. Status, validade, aplicabilidade e limite → recusa com o símbolo. Quantidade abaixo do mínimo de participantes → `COUPON_MIN_QUANTITY` (o `detail` traz `{"minQuantity": N}`), conferida de novo depois da pré-reserva com a quantidade gravada.
5. `create_pre_reservation` de sempre (trava a sessão, confere vagas).
6. Valor com desconto abaixo do mínimo → recusa.
7. Grava o unitário com desconto e o uso.

Qualquer recusa desfaz a pré-reserva inteira: nenhuma vaga nem uso fica preso, e a chave continua livre para o cliente seguir sem cupom. Ordem de travas: cupom → sessão; nenhum caminho trava sessão e depois cupom.

Recusas: `COUPON_NOT_FOUND`, `COUPON_INACTIVE`, `COUPON_EXPIRED`, `COUPON_NOT_STARTED`, `COUPON_NOT_ELIGIBLE`, `COUPON_EXHAUSTED`, `COUPON_MIN_QUANTITY`, `COUPON_BELOW_MIN_CHARGE`, `COUPON_UNAVAILABLE`. Mensagens em `lib/coupons/rules.ts`.

### Estados de um uso

Deduzidos da reserva, sem gatilho nos caminhos de pagamento:

| Estado | Quando | Conta no limite |
| --- | --- | --- |
| `RESERVED` | Pré-reserva ainda válida (inclui a janela de segurança) | Sim |
| `CONFIRMED` | `confirmed_at` preenchido (confirmada ou em Stand-by) | Sim |
| `CANCELLED_AFTER_PAYMENT` | Paga e depois cancelada | Sim, até a liberação |
| `RELEASED` | Liberada pelo ADMIN | Não |
| `LAPSED` | Expirou ou foi cancelada sem pagamento | Não |

Webhook repetido não muda nada. Pagamento tardio reconciliado volta a contar porque ganha `confirmed_at`.

### Pagamento tardio acima do limite

Uma pré-reserva que expira (e esgota a janela de segurança) libera o uso; se outro cliente o ocupar e o primeiro pagamento for reconciliado depois, os usos pagos passam do limite. **O pagamento não é recusado** — o dinheiro já entrou pelo valor com desconto, e recusar significaria estorno ou vaga sem dono. O caso nunca é silencioso:

- o cupom traz `overLimit = true` e `excessCount` (usos pagos além do limite) em `admin_list_coupons` / `admin_get_coupon`;
- cada uso pago além do limite, na ordem de confirmação, sai com `overLimit = true` no detalhe;
- novos usos continuam recusados pelo motivo de sempre (`COUPON_EXHAUSTED`, ou inativo, expirado, ainda não válido);
- `supabase/diagnostics/discount_coupons_report.sql` mostra `limite_excedido` e `excedentes`.

### Situação operacional e alerta de excesso

São dois dados separados, para nenhum excesso ficar escondido atrás da situação do cupom (correção da revisão de 02/11/2026):

| Campo | O que diz | Valores |
| --- | --- | --- |
| `state` | Situação operacional | `INACTIVE`, `EXPIRED`, `SCHEDULED`, `EXHAUSTED` (sem uso livre), `ACTIVE` — nessa precedência |
| `overLimit` | Há uso pago além do limite? | `true` / `false`, com qualquer `state` |
| `excessCount` | Quantos | Usos confirmados ou pagos e depois cancelados, menos `maxUses`; 0 sem limite |

`excessCount` é sempre o número de usos com `overLimit` no detalhe e a coluna `excedentes` do relatório. Uso só reservado (não pago) ocupa o limite mas não é excesso; uso liberado ou expirado sem pagamento não conta. O painel pode mostrar "EXPIRED — Limite excedido: 2 utilizações" com `couponOverLimitLabel` (`lib/coupons/rules.ts`), sem interpretar `state`. O alerta não muda a elegibilidade: quem decide novos usos continua sendo `coupon_rejection`.

### Stand-by

A régua de preço do Stand-by (modo `CUSTOMER`, usada pelo cliente e pelo painel) comparava o preço da turma com `unit_price_cents`. Numa reserva com cupom esse é o valor com desconto, e nenhuma turma de mesmo preço de lista seria aceita. `reservation_standby_target_rejection` passa a comparar com o preço de lista guardado em `coupon_redemptions` — e, sem cupom, exatamente como antes. O reagendamento não escreve em `unit_price_cents`: o desconto fica, nada é cobrado de novo, e o uso continua o mesmo.

Depois desta migration, os postchecks antigos do Stand-by (`reservation_standby_postcheck`, `reservation_standby_admin_panel_postcheck`, `reservation_standby_self_service_postcheck`) passam a apontar `reservation_standby_target_rejection` como diferente — esperado, e só ela. Os testes dessas etapas conferem o banco anterior aos cupons; o rollback desta migration devolve o corpo antigo e eles voltam a aprovar.

Pendência para a fase 5b: o diálogo de Stand-by do painel mostra `unitPriceCents` ("R$ X por participante"), que numa reserva com cupom é o valor com desconto.

## Checkout protegido com cupom (Etapa 2)

`POST /api/reservations` aceita `couponCode` **só com `COUPONS_CHECKOUT_ENABLED=true`**. Desligada, um código enviado é recusado (`COUPONS_DISABLED`, 409): nunca cobra o preço cheio em silêncio no lugar de um desconto pedido. Sem código, ou com código em branco, o pedido é exatamente o de antes. Só o código vem do navegador; percentual, desconto e total são do banco.

- **Banco.** `begin_reservation_checkout` mantém a assinatura e passa a chamar `reservation_checkout_begin` (interna, sem permissão para ninguém) sem cupom. `begin_reservation_checkout_with_coupon` (nova, só `service_role`) chama a mesma interna com o código. Chave nova com cupom → `create_pre_reservation_with_coupon` dentro da trava da chave (ordem: chave → cupom → sessão), que confere status, validade, experiência, limite, mínimo de participantes e mínimo de cobrança, e grava o unitário com desconto e o uso. Qualquer recusa desfaz tudo: nenhuma reserva, vaga ou uso.
- **Idempotência.** Chave que já tem reserva: o cupom pedido precisa ser o da reserva (`coupon_redemptions.code`), ou nenhum dos dois. Outro cupom, sem cupom depois de com, com cupom depois de sem, ou quantidade e contato diferentes → `MISMATCH` (409, `NEW_KEY`). O reenvio idêntico devolve a mesma reserva e o mesmo link, sem validar o cupom de novo nem gravar outro uso — mesmo que o cupom tenha sido desativado ou esgotado no meio-tempo.
- **Valor.** O link protegido sai com `reservations.total_cents` (quantidade × unitário com desconto), com pagamento único e validade de 120 min. A confirmação exige esse valor exato; o preço cheio não confirma. Reconciliação, alertas, corte no início da turma, estornos e Caixa não mudam.
- **Usos nas falhas e no pagamento** (estados de sempre, derivados da reserva — nenhum estado novo):
  - falha certa ao criar o link (configuração ausente, proteção indisponível) → reserva cancelada → uso `LAPSED`, o limite volta na hora;
  - falha incerta (timeout, erro do provedor) → a reserva fica por até 15 min porque o link pode existir → uso `RESERVED`; o reenvio da mesma chave conclui sem outro uso;
  - expirada com link → janela de segurança do pagamento (uso continua `RESERVED`) → depois `EXPIRED` e o uso `LAPSED`;
  - pago pelo valor exato → `CONFIRMED`, conta para sempre; Pix tardio reconciliado volta a contar, mesmo acima do limite (regra da fase 2);
  - pago depois do início da turma → não confirma, o uso não vira `CONFIRMED`;
  - cancelada depois de paga → `CANCELLED_AFTER_PAYMENT`, continua contando até a liberação manual;
  - Stand-by e troca de turma do mesmo preço preservam o valor e o uso; estorno não muda o uso e não pode passar do valor cobrado.
- **Respostas.** Recusa do cupom → `COUPON_REJECTED` (422) com `couponReason`, `minQuantity` (quando houver) e a mensagem de `lib/coupons/rules.ts`. Cupons desligados no banco (`min_charge_cents` nulo) ou função ausente → `COUPON_CHECKOUT_UNAVAILABLE` (503, `SAME_KEY`), nunca o fluxo sem cupom. A reserva com cupom devolve também `coupon` (resumo do desconto); sem cupom, a resposta não ganha campo nenhum.

## Painel (fase 3): Marketing → Cupons de desconto

Só existe com `COUPONS_ADMIN_ENABLED=true` (variável de servidor, valor exato `true`). Desligada: o grupo "Marketing" some do menu, as páginas mostram "não encontrada" sem nenhum dado de cupom (o painel transmite a página em partes, então o status HTTP é 200, como no Stand-by) e as rotas respondem 404 a quem tem sessão (sem sessão, o middleware responde 401 antes). A fase 3 usa as RPCs da fase 2, que conferem o papel de novo em cada chamada, e cria uma só: a edição com versão (abaixo).

| Tela | O que faz |
| --- | --- |
| `/admin/marketing/cupons` | Tabela com código, desconto, utilizações, limite, validade, situação e o alerta "Limite excedido" (ao lado de qualquer situação). Filtro por situação — inclusive "Com limite excedido" — e busca por código |
| `/admin/marketing/cupons/novo` | Código (maiúsculas automáticas), 1–99%, mínimo de participantes por reserva (1–20, padrão 1), início e término opcionais, ilimitado ou quantidade máxima, todas as regulares ou experiências específicas (eventos especiais só quando marcados), status inicial e descrição interna. Só ADMIN |
| `/admin/marketing/cupons/[id]` | Dados, utilizações por estado, receita confirmada, descontos concedidos, valor aguardando pagamento (à parte, nunca como receita), histórico de utilizações em páginas de 20, com filtro por estado (os indicadores usam sempre todos os usos), e liberação manual com justificativa |
| `/admin/marketing/cupons/[id]/editar` | Edição. Depois do 1º uso, código, percentual, mínimo de participantes e experiências aparecem bloqueados com a explicação; datas, limite e descrição seguem editáveis. Só ADMIN |

**Rotas** (todas `no-store`; ordem: origem → variável → sessão → papel ADMIN → id → corpo; o ator vem sempre da sessão):

| Rota | RPC |
| --- | --- |
| `POST /api/admin/coupons` | `admin_create_coupon` |
| `PATCH /api/admin/coupons/[couponId]` | `admin_get_coupon` → `admin_update_coupon_if_unchanged` |
| `POST /api/admin/coupons/[couponId]/status` | `admin_set_coupon_status` (motivo opcional, vai para a auditoria) |
| `POST /api/admin/coupons/redemptions/[redemptionId]/release` | `admin_release_coupon_redemption` (justificativa de 3 a 500 caracteres e `confirmed: true`) |

As leituras (lista, detalhe, experiências) são feitas pelas páginas, no servidor, com `admin_list_coupons`, `admin_get_coupon` e `admin_list_experiences` (+ `experiences.kind`).

**Permissões.** ADMIN cria, edita, ativa, desativa e libera; OPERATOR consulta lista, detalhe e utilizações. O OPERATOR não vê os botões, é mandado de volta pelas páginas de criação e edição, recebe 403 nas rotas antes de qualquer RPC e, se a rota fosse contornada, o banco recusa (`COUPON_ADMIN_FORBIDDEN`). Instrutor não entra no painel.

**Edição concorrente.** O formulário envia a versão que abriu (`expectedUpdatedAt`). `admin_update_coupon_if_unchanged` trava o cupom, compara a versão e só então chama `admin_update_coupon`, na mesma transação: se outra pessoa salvou ou mudou o status, responde `COUPON_STALE` (409), nada é gravado e o formulário oferece "Carregar versão atual". Conferir só no servidor não bastava: na homologação, duas edições com 0,5 s de diferença apagaram em silêncio um limite recém-gravado. O erro não usa `40001`, porque o PostgREST repete sozinho as falhas de serialização.

**Espera por lock e tempo de consulta.** `55P03`, `57014` e `40P01` são cancelamentos do Postgres, que desfaz a transação: a mensagem diz que nada foi alterado. Queda de rede continua pedindo para conferir o cupom, porque ali o resultado é desconhecido.

**Experiências de mesmo nome.** "Remada Sunset" existe em mais de uma base; o formulário agrupa por base e o detalhe mostra a base ao lado do título. No histórico, a base se vê na própria reserva.

**Homologação.** Roteiro passo a passo em [discount-coupons-homologacao.md](discount-coupons-homologacao.md).

**Valores do detalhe.** Mesma definição de `discount_coupons_report.sql`: receita e desconto só de usos `CONFIRMED`. Pré-reserva aguardando pagamento aparece em "Aguardando pagamento", fora da receita; uso pago e cancelado, liberado ou expirado não soma.

## Campo de cupom no formulário (Etapa 3)

"Tem um cupom de desconto?" aparece recolhido no formulário de reserva, abaixo das observações. Sem migration: usa `preview_coupon` e `coupon_field_visible`, que já existem.

- **Quando aparece.** A página decide no servidor: `COUPONS_CHECKOUT_ENABLED=true` **e** `coupon_field_visible(sessão)` (experiência regular sempre; evento especial só com cupom ativo e não vencido que o seleciona). Desligada, a página nem consulta o banco e o formulário é exatamente o de antes. Falha na leitura esconde o campo; a reserva sem cupom segue.
- **Prévia.** "Aplicar" (ou Enter no campo, que nunca envia a reserva) chama `POST /api/coupons/preview` com sessão, quantidade e código. A rota responde 404 com a variável desligada, 400 para pedido malformado, 422 com o motivo e a mensagem (`couponRejectionMessage`, incluindo "pelo menos N participantes"), 503 em falha do banco ou resposta fora do formato, e 200 com original, percentual, desconto e total. `no-store`. A prévia não reserva vaga nem conta uso; o desconto **nunca** é calculado no navegador — a tela só mostra os valores que o banco devolveu, e só se as contas fecharem.
- **Quantidade.** A prévia vale para a quantidade conferida. Mudou a quantidade, ela some da tela e é conferida de novo (também quando um mínimo de participantes recusado pode passar a valer). Só a resposta mais recente vale. Enquanto confere, ou se a nova conferência recusar ou falhar, o envio fica bloqueado: o cliente confirma o novo total, corrige o código ou remove o cupom.
- **Envio.** Só `couponCode`, e só quando há prévia válida para a quantidade atual. Código digitado e não aplicado, recusado ou com falha bloqueia o envio com "Revise o cupom de desconto antes de reservar" e foco no campo — ninguém paga o preço cheio achando que tinha desconto. O checkout (Etapa 2) confere tudo de novo e o link sai com o valor gravado.
- **Mensagens.** Inexistente e inativo aparecem iguais ao cliente: "Cupom inválido ou indisponível." (também o motivo devolvido pela API vira `COUPON_NOT_FOUND`), para não confirmar a existência de um cupom pausado ou de teste. O motivo exato fica no banco, no painel e no log (`[coupons] preview_rejected` / `checkout_rejected`, só o motivo — nunca o código, IP, CPF ou sessão). Vencido, ainda não válido, esgotado, de outra experiência e mínimo de participantes seguem específicos, porque só valem para cupons já divulgados.
- **Recusa no checkout** (cupom esgotou, venceu ou foi desativado entre a prévia e o envio, ou serviço de cupons indisponível): o campo passa a mostrar a recusa, o resumo volta ao preço cheio e a mensagem diz que nenhuma vaga foi bloqueada e que dá para remover o cupom.
- **Tentativas** (`classifyAttempt`, para qualquer reserva, com ou sem cupom):
  - **reserva criada** → tela de pagamento;
  - **recusa definitiva ou falha antes de criar** (recusas que vêm do checkout sob a trava da chave: cupom recusado, serviço de cupons indisponível, sem vagas, turma fechada, chave de outro CPF; ou recusas antes do checkout num primeiro envio) → chave nova para o próximo envio; cupom e quantidade podem mudar;
  - **chave encerrada pelo servidor** (`retry: NEW_KEY`: prazo acabou, dados mudaram, falha certa ao gerar o link) → chave nova;
  - **resultado incerto** (rede caiu, 70 s sem resposta, link sendo gerado, `retry: SAME_KEY`, erro 5xx) → a mesma chave e **exatamente o mesmo pedido**: campos, cupom e quantidade travados, botão "Tentar novamente" e link para Acompanhar reserva. Depois de um incerto, uma recusa de antes do checkout (validação, cupons desligados, venda do evento fechada) não prova que a reserva anterior não existe, e o estado continua incerto;
  - **já paga ou em conferência** → formulário travado, sem nova tentativa.
- **Recarregar e outras abas.** A tentativa em andamento fica no navegador (`localStorage`, só chave, cupom e quantidade — nada de nome, CPF, telefone ou e-mail), por 2 h 15 min ou até o fim da pré-reserva. Recarregar ou abrir outra aba retoma a mesma chave, com aviso: os mesmos dados retomam a mesma reserva; dados diferentes recebem `MISMATCH` do servidor, que só então libera outra tentativa. Duplo clique: um pedido por vez.
- **Cupons desligados no meio de uma tentativa.** `POST /api/reservations` com código e a variável desligada continua recusando (`COUPONS_DISABLED`), **exceto** quando a chave já tem reserva: aí retoma a reserva como foi gravada (o checkout nunca reaplica cupom numa chave existente nem muda o valor). Sem conseguir ler a chave, 503 `SAME_KEY`.
- **Durante o envio**, código do cupom e quantidade ficam bloqueados.
- **Valor conferido (Etapa 3.1, A3).** O formulário manda, junto com o código, o total que a prévia mostrou (`expectedTotalCents`). Ver a seção abaixo.
- **Resumo lateral.** Com prévia válida: valor original riscado, "Cupom de N%", desconto e total. Sem ela, o total cheio de sempre.
- **Acessibilidade.** Botão expansível com `aria-expanded`/`aria-controls`; rótulo "Código do cupom"; erro em `role="alert"` ligado ao campo (`aria-invalid`, `aria-describedby`); conferência e desconto anunciados em região `aria-live`; todos os botões do cupom são `type="button"`. Celular: campo e botão empilhados, alvos de 48 px; a partir de `sm`, lado a lado.
- **Homologação local.** `pnpm homologation:coupons --formulario-cupom` (configuração `cupons-homologacao-formulario`) liga a variável só nesse processo, com banco em memória e cupons fictícios `ALMA10` (10%), `DUPLA20` (20%, mínimo 2) e `PAUSADO` (inativo), e imprime o endereço de um formulário. Sem InfinitePay configurada, o envio termina em "Não foi possível iniciar o pagamento. Nenhuma vaga ficou bloqueada."

**Publicação.** A Etapa 3 em si não tem migration, mas o PR #90 inclui a Etapa 3.1, que depende de `202612090001` (abaixo). O merge não muda nada para o cliente enquanto `COUPONS_CHECKOUT_ENABLED` estiver desligada. Antes de ligar: gravar `min_charge_cents` confirmado, criar o primeiro cupom real, homologar em Preview com a variável ligada só lá (Preview usa o banco de produção: cupom de teste inativo ou restrito) e só então ligar em Production e publicar. Contingência: desligar a variável e republicar (o campo some e a API volta a recusar códigos); reservas já criadas mantêm valor e uso.

## Valor conferido no checkout (Etapa 3.1, A3)

Nenhum link de pagamento sai com valor diferente do que o cliente viu e aceitou. Migration `202612090001_reservation_checkout_expected_total.sql` (só funções).

- **O que o navegador manda.** Com cupom aplicado, `expectedTotalCents`: o total que a prévia devolveu para aquela quantidade e aquele código. É **só uma condição**: o banco nunca o usa para calcular desconto ou cobrança. A rota aceita inteiro de 1 a `EXPECTED_TOTAL_MAX_CENTS` (R$ 100.000,00); fora disso, 400 `INVALID_EXPECTED_TOTAL` sem tocar no banco. Sem cupom, o campo é ignorado e não chega ao banco.
- **Onde compara.** `reservation_checkout_begin_checked`, na mesma transação, depois da trava da chave: `create_pre_reservation_with_coupon` trava o cupom e a sessão, lê o preço e grava a reserva; em seguida o `total_cents` gravado é comparado com o esperado. Diferente → `raise CHECKOUT_PRICE_CHANGED` e o Postgres desfaz tudo: nenhuma reserva, vaga, uso de cupom, tentativa de checkout ou link. Quem edita o preço ou o cupom depois espera a transação terminar; a reserva já criada fica com o valor que o cliente aceitou.
- **Ordem de travas.** A mesma de antes: chave (advisory) → cupom → sessão. Nenhuma trava nova; a edição do cupom pelo painel trava o cupom e a de preço trava a sessão, nas mesmas ordens já testadas.
- **Chave nova sem valor esperado** (com cupom): recusada antes de criar qualquer coisa (`CHECKOUT_PRICE_CHANGED`, causa `EXPECTED_TOTAL_MISSING`). A assinatura antiga `begin_reservation_checkout_with_coupon` (9 argumentos, a que o código publicado chama) deixa de criar reservas novas e responde `COUPON_UNAVAILABLE`; só retoma chave que já tem reserva. E `create_pre_reservation_with_coupon` perde o `execute` de `service_role` (nenhum código a chama direto; continua rodando dentro do checkout). Assim, omitir o valor ou pular o checkout nunca contorna a conferência.
- **Sem cupom, nada muda.** `begin_reservation_checkout` e `reservation_checkout_begin` não são tocadas (corpo e permissões idênticos, conferidos por hash no postcheck e nos testes); o servidor chama a mesma função com os mesmos 8 argumentos e nunca exige o valor.
- **Chave que já tem reserva.** O valor gravado é imutável. Esperado igual, ou ausente (tentativas anteriores a esta migration) → a reserva de sempre, o mesmo link, sem novo uso nem recálculo. Esperado diferente → `PRICE_CHANGED` com o valor gravado e a reserva intocada (as proteções A4 seguem: `MISMATCH`, CPF, `IN_PROGRESS`, `PAYMENT_CHECK`, `CLOSED`).
- **Resposta do servidor.** `409 CHECKOUT_PRICE_CHANGED` com "O valor da sua reserva foi atualizado. Confira o novo total antes de continuar.", `retry: SAME_KEY`, `existing` (`false`: nada foi criado; `true`: a chave já tem reserva) e `preview` (o total atual, recalculado pelo banco com `preview_coupon`, ou o gravado). Se a prévia nova recusar o cupom (inativo, esgotado, mínimo), vale a recusa com o motivo.
- **No formulário.** `existing: false` → resumo e campo de cupom passam a mostrar o novo total, chave nova, e o envio só sai com novo clique. `existing: true` → formulário travado como num resultado incerto, o resumo mostra o valor gravado e o botão vira "Confirmar novo valor", que reenvia a mesma chave com esse valor. Nunca cobra sozinho e nunca abre outra tentativa enquanto uma é incerta. Cupom recusado mostra o motivo e permite remover ou trocar.
- **Versões durante a publicação.** Migration antes do merge é segura: com `COUPONS_CHECKOUT_ENABLED` desligada (Production hoje) o código publicado nunca chama funções de cupom; com ela ligada e o código antigo, chave nova com cupom é recusada sem criar nada (nunca cobra o preço cheio). Código novo com banco antigo: a v2 não existe, o servidor recusa com `COUPON_CHECKOUT_UNAVAILABLE` e nada é criado.

## Limite de tentativas de cupom

Contra enumeração de códigos, excesso de pedidos e consumo do Supabase e da Vercel. Migration `202612100001_coupon_attempt_throttle.sql` (duas tabelas e quatro funções novas; nada existente muda).

- **O que é protegido.** `POST /api/coupons/preview` e `POST /api/reservations` **com cupom e chave nova**. O mesmo balde vale para as duas rotas: alternar entre elas não zera nada. Reserva sem cupom nunca passa por aqui.
- **Identificador.** O IP que a borda da Vercel grava (`x-vercel-forwarded-for`, depois `x-real-ip`; `trustedClientAddress`), IPv6 agrupado no /64. Cabeçalhos que o cliente escreve não são lidos. Fora da Vercel, só em desenvolvimento ou na homologação local (`COUPON_RATE_LIMIT_LOCAL_BUCKET=1`, ligada só no processo do script) usa um balde local fixo; um servidor de produção fora da Vercel fica com o limite indisponível. Na Vercel sem endereço confiável: limite indisponível (503), nunca um balde comum a todos.
- **O que fica gravado.** `coupon_attempt_throttle`: `bucket` = `client:` + HMAC-SHA256 do identificador com um segredo de 32 bytes que só existe em `coupon_attempt_throttle_secret` (gerado no banco pela migration); início da janela; dois contadores. Nenhum IP bruto, código, CPF ou sessão. Finalidade: só o limite. Retenção: a linha é reaproveitada a cada janela e apagada quando a janela tem mais de 24 horas (até 50 por chamada, `for update skip locked`, índice em `window_started_at`). Tabelas com RLS e sem permissão para ninguém.
- **Política (janela fixa de 15 minutos por origem).**
  - **60 pedidos** (prévia + checkout novo com cupom), inclusive com código válido. Um cliente normal faz 1 a 5 prévias (aplicar e algumas mudanças de quantidade, que reconferem o cupom) e 1 a 2 envios; 60 deixam folga de mais de 10 vezes e ainda cortam varreduras.
  - **10 códigos recusados**: inexistente, inativo, vencido, ainda não válido, esgotado, não elegível. Não contam: cupom válido, revalidação, mínimo de participantes, mínimo de cobrança, turma fechada, formato impossível (recusado antes do banco), preço mudado (A3), falha do sistema ou do gateway. 10 erros cobrem digitação; enumerar códigos de 3 a 32 caracteres a 10 por 15 minutos por origem é inviável.
  - Atingido qualquer um: **429** com `Retry-After` e "Muitas tentativas de cupom. Aguarde alguns minutos ou continue sua reserva sem desconto. Tente de novo em cerca de N minutos."
- **Atomicidade.**
  - Prévia (`preview_coupon_limited`): conta o pedido, confere o cupom e registra a recusa na mesma transação, com a linha da origem travada. Pedidos simultâneos da mesma origem esperam um pelo outro: nenhum passa do limite por ter começado antes. Só leituras de cupom e turma acontecem com a trava; nenhuma chamada externa.
  - Checkout: o resultado só sai depois do link da InfinitePay, então nenhuma trava é mantida. `coupon_attempt_begin` conta o pedido e já reserva uma **recusa presumida**; no fim (`finally` da rota), `coupon_attempt_settle` a devolve se o código não foi recusado. Pedidos simultâneos nunca somam mais de 10 recusas. Efeito colateral aceito: enquanto um checkout válido está em curso, ele ocupa uma das 10 vagas de recusa daquela origem por alguns segundos. Falhou a devolução, ou a função da Vercel foi encerrada pelo tempo máximo antes do `finally`: a recusa fica contada até o fim da janela (a favor da proteção) e o log registra só a causa.
  - Ordem de travas: o limite roda em transações próprias, antes e depois do checkout; nunca dentro dele. A ordem do checkout (chave → cupom → sessão) não muda e não há ciclo possível com a linha do limite.
- **Retomada nunca é bloqueada.** Se a chave já tem reserva, a rota não passa pelo limite (nem conta): reenvio, link disponível, reserva paga ou em conferência, vencida, cancelada, recarregar, várias abas e cupons desligados depois de criar a reserva seguem exatamente como antes. A retomada não avalia código: outro código na mesma chave dá `MISMATCH`, sem dizer nada sobre ele. Sem conseguir ler a chave: 503 `SAME_KEY`, nada decidido às cegas. Tentativa incerta cuja reserva não chegou a existir passa pelo limite como um envio novo; depois do 429 o formulário continua travado na mesma chave (A4) até uma resposta segura.
- **No formulário.** 429 na prévia: o campo mostra a espera e não reconfere sozinho; o cliente espera ou remove o cupom e reserva sem desconto. 429 ou 503 do limite no envio: nada foi criado; sem tentativa incerta pendente, o cliente pode remover o cupom e seguir; com tentativa incerta, a mesma chave continua valendo.
- **Indisponível** (banco fora, função ausente, origem desconhecida na Vercel): prévia e checkout novo com cupom respondem 503 `COUPON_RATE_LIMIT_UNAVAILABLE`, "Não foi possível conferir o cupom agora. Tente de novo em instantes ou continue sua reserva sem desconto." Nada é criado; reserva sem cupom, retomadas, pagamentos, webhooks e reconciliação não dependem do limite. Logs: `[coupons] rate_limited` (rota e qual limite), `rate_limit_unavailable` e `rate_limit_settle_failed` (causa técnica), nunca IP, código ou balde.
- **`Retry-After` e pedidos simultâneos (correção de 08/12/2026, sem migration).** O banco calcula a espera como `ceil(início da janela + 15 min − now())`, com o `now()` do início da **própria** transação. Quando pedidos simultâneos da mesma origem disputam a linha do balde, a janela pode ser aberta (ou reiniciada) por uma transação que começou alguns milissegundos **depois** de outra que estava esperando; para essa outra, a conta dá 900 s mais uma fração, arredondada para 901. A aplicação aceitava só até 900 e tratava 901 como resposta malformada: **503 em vez de 429**, de forma intermitente (depende da ordem de chegada; visto como `17 !== 20` no teste de 30 prévias simultâneas durante a validação do PR #92, e reproduzido igual na `main`). Nada passava sem proteção — 503 é a falha segura —, mas o cliente via "indisponível" em vez do tempo de espera.
  - **Correção na aplicação** (`retryAfterFrom`, `lib/coupons/rate-limit.ts`): 1 a 900 seguem como vieram; **901 vira 900** (é a mesma janela); todo o resto continua inválido → 503: zero, negativo, fração, NaN, Infinity, texto ou outro tipo, e **902 ou mais**. A prévia e o checkout passam a responder 429 com `Retry-After: 900`, igual ao `retryAfterSeconds` do corpo e à mensagem ("cerca de 15 minutos").
  - **Limite da tolerância (1 s).** Cobre diferença de até 1 s entre o início das duas transações — o que a corrida real produz, porque cada pedido é um comando só e chega ao balde logo depois de começar. 902 exigiria um pedido parado mais de 1 s antes de chegar ao balde (sobrecarga extrema, trava de DDL na tabela do segredo) ou o relógio do servidor voltando; nesses casos o pedido recebe 503, como antes. Testado em `tests/coupon-rate-limit-retry-after.test.ts`, que reproduz a corrida no banco (901 com até 1 s, 902 com mais) e exercita a prévia e o checkout reais.
  - **Por que na aplicação, e não no banco.** Não exige migration nem nova aplicação em produção; a função `coupon_attempt_take`, as RPCs, a contagem, os limites (60 pedidos, 10 recusas, 15 minutos), o HMAC e a identificação da origem ficam exatamente como estão. O banco continua sendo quem decide bloquear; a aplicação só deixou de descartar um tempo de espera legítimo.
- **Limites conhecidos.** Janela fixa: perto da virada, até cerca de 20 recusas em poucos segundos. IPv6 por /64: quem controla um /48 tem muitos baldes. Ambos aceitos; o WAF pode cortar volume antes.
- **Sem bloqueio global.** Cada origem tem a própria linha; uma origem bloqueada não afeta as outras. Redes compartilhadas (CGNAT de operadora, Wi-Fi de evento) dividem o mesmo balde: o pior caso é alguém ali precisar esperar ou reservar sem desconto.

### WAF da Vercel (complementar, não aplicado)

Avaliação para uma camada antes da função (docs da Vercel: rate limiting e preços do WAF). Nada foi alterado no painel.

- **Benefícios.** Bloqueia na borda, antes de a função rodar e de o banco ser consultado; tráfego mitigado pelo WAF não conta como requisição da CDN nem transferência.
- **Limitações.** No Hobby: 1 regra de rate limit (dentro de 3 regras personalizadas), janela fixa de 10 s a 10 min, chave por IP ou JA4. Os contadores são por região: o limite não é exato. Não sabe se o código foi recusado (conta pedidos, não erros) e não conhece a regra de retomada da mesma chave.
- **Custo.** Disponível em todos os planos; no Hobby, 1 milhão de requisições permitidas incluídas; no Pro, cobrança por uso (o preço regional não está na página). Regras personalizadas comuns são grátis.
- **Impacto em clientes legítimos.** Com teto folgado, nenhum. O risco é o mesmo das redes compartilhadas, com contagem por IP sem /64.
- **Configuração sugerida (quando autorizado).** Uma regra: caminho igual a `/api/coupons/preview`, método POST se o painel oferecer, chave IP, janela de 10 min, 100 pedidos, ação 429. Fica como teto grosso de volume; a política fina continua no banco. Não aplicar em `/api/reservations` (atingiria reservas sem cupom e retomadas).
- **Compatível com o limite do banco:** o banco funciona sozinho; o WAF só corta excesso antes.

## Valor mínimo da InfinitePay

**Mínimo por pagamento: R$ 1,00 = 100 centavos.** Ainda **não gravado** em `coupon_settings.min_charge_cents` (nulo em produção): enquanto for nulo, a prévia responde "Cupons indisponíveis no momento" e o checkout com cupom recusa (`COUPON_CHECKOUT_UNAVAILABLE`, 503) sem criar reserva, vaga ou uso.

Evidências:

- **Documentação oficial** — <https://www.infinitepay.io/checkout-documentacao>, FAQ "Qual é o valor mínimo de um pagamento?": "R$ 1,00. O mínimo vale pra qualquer pagamento, inclusive links criados pela API e Pix." Valores em centavos ("R$ 10,00 = 1000 centavos"). Consultada em 01/12/2026 e de novo em 05/12/2026, com o mesmo texto. A página não traz máximo nem regra de arredondamento.
- **Homologação real (T3/T4, 03/12/2026)** — links de 100 centavos criados com pagamento único e validade; dois Pix reais de R$ 1,00 aceitos e conferidos pela consulta (`paid=true`, `amount=100`, `paid_amount=100`), depois estornados. Resultados em [infinitepay-homologacao-real.md](infinitepay-homologacao-real.md).

Como a regra se aplica (`coupon_price_rejection`, chamada pela prévia e pela pré-reserva com o cupom travado):

- o unitário com desconto precisa ser de pelo menos 1 centavo, e o **total do pedido** (quantidade × unitário com desconto) maior ou igual ao mínimo — o mínimo da InfinitePay é por pagamento, e um pedido é um pagamento;
- abaixo disso, `COUPON_BELOW_MIN_CHARGE`: o cupom não se aplica e nada é criado; o cliente vê "Com este cupom, o valor fica abaixo do mínimo aceito para pagamento.";
- arredondamento: desconto por participante, meio centavo para cima, em aritmética inteira, igual no banco e no TypeScript; o link sai com `quantidade × unitário`, que é exatamente o total gravado (o checkout recusa se a divisão não for exata). Ex.: R$ 70,00 com 99% → R$ 0,70 por pessoa; 1 pessoa = R$ 0,70 (recusado), 2 pessoas = R$ 1,40 (aceito).

Configuração futura (só com autorização, com `COUPONS_CHECKOUT_ENABLED` ainda desligada — sem efeito para clientes):

1. Conferir antes: `select min_charge_cents from public.coupon_settings where singleton;` → nulo.
2. `begin; set local lock_timeout = '5s'; update public.coupon_settings set min_charge_cents = 100, updated_at = now() where singleton; commit;`
3. Conferir depois: o mesmo `select` → 100.

Contingência: `update public.coupon_settings set min_charge_cents = null, updated_at = now() where singleton;` desliga a aplicação de cupons na hora, sem deploy — a prévia e o checkout passam a recusar códigos, reservas sem cupom seguem normais, e reservas já criadas mantêm valor e uso.

## Aplicação em produção

**Fase 2: aplicada em 13/11/2026.** O roteiro abaixo fica como registro.

**Limite de tentativas de cupom (`202612100001_coupon_attempt_throttle.sql`): aplicada em produção em 07/12/2026, 19:16 BRT** (preflight e postcheck OK; só os objetos novos foram criados, nenhuma linha existente mudou). Aditiva: duas tabelas e quatro funções novas; nada existente muda.

1. `supabase/diagnostics/coupon_attempt_throttle_preflight.sql` → `COUPON_ATTEMPT_THROTTLE_PREFLIGHT_OK` OK (`preview_coupon` igual ao repositório, pgcrypto presente, nada do limite ainda; `A3_APLICADA_ANTES` deve dar OK). Guardar `ASSINATURA_DAS_OUTRAS_FUNCOES`.
2. A migration em `begin;` + `set local lock_timeout = '5s';` … `commit;`. Só cria objetos: nenhuma trava em tabela existente.
3. `supabase/diagnostics/coupon_attempt_throttle_postcheck.sql` → `COUPON_ATTEMPT_THROTTLE_POSTCHECK_OK` OK (hashes, `security definer`, permissões, tabelas fechadas, segredo presente sem mostrá-lo, baldes só HMAC) e `ASSINATURA_DAS_OUTRAS_FUNCOES` igual. Se o PostgREST não enxergar as funções, `notify pgrst, 'reload schema';`.
4. Merge do PR do limite. Código do limite com o banco sem a migration: prévia e checkout novo com cupom respondem 503 (nunca sem proteção); sem cupom, igual.
5. Rollback: `supabase/rollback/202612100001_coupon_attempt_throttle.rollback.sql` remove as quatro funções e as duas tabelas (contadores descartáveis). Com o código do limite publicado, cupom fica indisponível (503), nunca sem limite.

**Valor conferido no checkout (`202612090001_reservation_checkout_expected_total.sql`): aplicada em produção em 05/12/2026, 13:10 BRT** (preflight e postcheck OK). Só funções: cria `reservation_checkout_begin_checked` (interna, sem permissão) e `begin_reservation_checkout_with_coupon_v2` (só `service_role`) troca o corpo de `begin_reservation_checkout_with_coupon` (mesma assinatura e permissões; passa a só retomar) e revoga de `service_role` o `execute` de `create_pre_reservation_with_coupon`. Nenhuma tabela, coluna ou linha muda; as funções sem cupom não são tocadas.

1. `supabase/diagnostics/reservation_checkout_expected_total_preflight.sql` → `RESERVATION_CHECKOUT_EXPECTED_TOTAL_PREFLIGHT_OK` OK (hash das 8 funções iguais ao repositório; as duas novas ausentes). Guardar impressões e `ASSINATURA_DAS_OUTRAS_FUNCOES`.
2. A migration em `begin;` + `set local lock_timeout = '5s';` … `commit;`. Só precisa da trava das três funções; não trava tabelas.
3. `supabase/diagnostics/reservation_checkout_expected_total_postcheck.sql` → `RESERVATION_CHECKOUT_EXPECTED_TOTAL_POSTCHECK_OK` OK (hashes, `security definer`, permissões, uma assinatura por nome), com assinatura igual à do preflight (as impressões de reservas, tentativas e usos só são iguais se não houver venda entre os dois; com venda, diferem legitimamente). Se o PostgREST não enxergar a v2, `notify pgrst, 'reload schema';`.
4. Merge do PR #90. Antes do merge, nada muda para o cliente (variável desligada).
5. Rollback: `supabase/rollback/202612090001_reservation_checkout_expected_total.rollback.sql` devolve `begin_reservation_checkout_with_coupon` à versão da Etapa 2 e remove as duas novas e devolve o `execute` de `create_pre_reservation_with_coupon` a `service_role`; reservas, usos, tentativas e links ficam. Com o código do #90 publicado, o rollback faz o checkout com cupom ser recusado (nunca pelo preço cheio); para vender com cupom sem a conferência é preciso também voltar o código. Rodar antes do rollback da Etapa 2.

**Checkout protegido com cupom (`202612080001_reservation_checkout_coupons.sql`): aplicada em 04/12/2026 (~15:02, postcheck OK).** Só funções: muda o corpo de `begin_reservation_checkout` (mesma assinatura) e cria `reservation_checkout_begin` e `begin_reservation_checkout_with_coupon`. Nenhuma tabela, coluna ou linha muda.

1. `supabase/diagnostics/reservation_checkout_coupons_preflight.sql` → `RESERVATION_CHECKOUT_COUPONS_PREFLIGHT_OK` OK (hash atual de `begin_reservation_checkout` e das dependências). Guardar impressões e `ASSINATURA_DAS_OUTRAS_FUNCOES`.
2. A migration em `begin;` + `set local lock_timeout = '5s';` … `commit;`.
3. `supabase/diagnostics/reservation_checkout_coupons_postcheck.sql` → `RESERVATION_CHECKOUT_COUPONS_POSTCHECK_OK` OK, com impressões e assinatura iguais às do preflight.
4. Merge do PR. A ordem é indiferente para quem não usa cupom: o código publicado chama `begin_reservation_checkout` com os mesmos 8 argumentos, que continua existindo; o código novo só chama `…_with_coupon` com `COUPONS_CHECKOUT_ENABLED=true`, e sem a função recusa em vez de cobrar o preço cheio. Recomendado: migration, postcheck e merge em seguida.
5. Rollback: `supabase/rollback/202612080001_reservation_checkout_coupons.rollback.sql` devolve `begin_reservation_checkout` à versão da fase 4A e remove as duas funções novas; reservas e usos ficam. Rodar antes do rollback da Etapa 1.

**Mínimo de participantes (`202612070001_coupon_min_quantity.sql`): aplicada em 04/12/2026 (~14:23, postcheck OK, linha de base idêntica), seguida do merge do #88.** Acrescenta `coupons.min_quantity` (padrão 1, restrição 1–20) e troca 7 funções: `preview_coupon`, `create_pre_reservation_with_coupon` e `admin_coupon_json` mantêm a assinatura; `coupon_admin_input_error`, `admin_create_coupon`, `admin_update_coupon` e `admin_update_coupon_if_unchanged` ganham `p_min_quantity` logo depois do percentual (as antigas são removidas, para nenhum caminho gravar cupom sem o mínimo). Não toca cupons, usos, reservas, pagamentos nem `begin_reservation_checkout`.

1. `supabase/diagnostics/coupon_min_quantity_preflight.sql` → `COUPON_MIN_QUANTITY_PREFLIGHT_OK` OK. Guardar as impressões de cupons, usos e reservas e `ASSINATURA_DAS_OUTRAS_FUNCOES`.
2. A migration em `begin;` + `set local lock_timeout = '5s';` … `commit;`.
3. `supabase/diagnostics/coupon_min_quantity_postcheck.sql` → `COUPON_MIN_QUANTITY_POSTCHECK_OK` OK, com impressões e assinatura iguais às do preflight. Se o PostgREST não enxergar as funções novas, `notify pgrst, 'reload schema';`.
4. **Merge logo em seguida.** Entre a migration e a publicação, o painel publicado chama as assinaturas antigas e só criar/editar cupom responde "Aplique a migration de cupons" (o mesmo vale ao contrário, código novo com banco antigo). Leitura, checkout e pagamentos não usam essas funções.
5. Rollback: `supabase/rollback/202612070001_coupon_min_quantity.rollback.sql` devolve as 7 funções originais e mantém a coluna. **Recusa** se houver cupom ativo com mínimo maior que 1 (desativar antes). Ordem: este, depois o da guarda, depois o da fase 2.

**Função de edição da fase 3 (`202612010001_coupon_update_guard.sql`): aplicada em 01/12/2026.** Precisa estar no banco antes de ligar `COUPONS_ADMIN_ENABLED`; sem ela, só a edição responde "Aplique a migration de cupons". Só cria uma função. `coupon_update_guard_preflight.sql` → migration em `begin;` + `set local lock_timeout = '5s';` … `commit;` → `coupon_update_guard_postcheck.sql`, com a mesma `ASSINATURA_DAS_OUTRAS_FUNCOES`. O PostgREST pode levar alguns segundos para enxergar a função; se não enxergar, `notify pgrst, 'reload schema';`. Rollback em `supabase/rollback/202612010001_coupon_update_guard.rollback.sql`, antes do da fase 2.

Roteiro da fase 2:

1. `supabase/diagnostics/discount_coupons_preflight.sql` → `CUPONS_PREFLIGHT_OK` precisa estar OK. Guardar `ASSINATURA_DAS_OUTRAS_FUNCOES` e `RESERVAS_POR_STATUS`.
2. `202611020001_discount_coupons.sql` envolta em `begin;` + `set local lock_timeout = '5s';` … `commit;`.
3. `supabase/diagnostics/discount_coupons_postcheck.sql` → `CUPONS_POSTCHECK_OK` OK, mesma assinatura do preflight.
4. Nada muda no site: as variáveis continuam desligadas e o mínimo continua nulo.

**Rollback.** O operacional é desligar as variáveis ou desativar o cupom. O do banco é `supabase/rollback/202611020001_discount_coupons.rollback.sql`: remove tudo o que a migration criou e devolve a régua do Stand-by byte a byte. **Recusa, sem alterar nada, se existir qualquer uso registrado, confirmado ou não** — apagar `coupon_redemptions` apagaria o preço de lista e o desconto dessas reservas. Cupons nunca usados são removidos junto.

### Rollback seguro com compras em curso

Correção da revisão de 02/11/2026. Contar os usos sem trava não bastava: o uso gravado por uma compra ainda aberta é invisível, e os `DROP` apagariam esse histórico assim que ela confirmasse. Agora a verificação e a remoção acontecem na mesma transação, depois de travar em `ACCESS EXCLUSIVE`, numa única instrução:

`reservations → experiences → coupon_settings → coupons → coupon_experiences → coupon_redemptions`

- **Por que `reservations` e `experiences`.** Apagar uma tabela com chave estrangeira trava a tabela referenciada em `ACCESS EXCLUSIVE` (medido no Postgres 17). Se o rollback as travasse só na hora do `DROP`, já segurando as de cupom, fecharia ciclo com uma compra, que lê `reservations` primeiro e os cupons depois — a ordem da lista. Por isso as chaves de autoria para `auth.users` foram retiradas das tabelas de cupom (o ator já é conferido e fica em `admin_audit_log`): o rollback não precisa travar a tabela de login.
- **Tudo ou nada, sem esperar segurando trava.** `LOCK … NOWAIT` numa subtransação, repetido a cada 50 ms por até 10 s. Uma tentativa que falha devolve o que tinha pegado; o rollback nunca espera segurando trava e não entra em ciclo de deadlock com ninguém. Esgotado o prazo: `ROLLBACK_SEM_TRAVA`, nada alterado — rodar de novo.
- **Transações já iniciadas.** `ACCESS EXCLUSIVE` só é concedido quando todas as transações que tocaram essas tabelas terminaram. A contagem vem depois, com leitura nova: vê o uso que uma compra confirmou, ou não vê o que ela desfez.
- **Compra que chega depois.** Espera as travas; quando o rollback confirma, tabelas e funções já não existem e ela falha inteira, sem pré-reserva nem uso. Reserva sem cupom segue normalmente.
- **Efeito no site.** Durante o rollback (milissegundos), leituras e escritas em `reservations` e `experiences` esperam. Rodar fora do horário de vendas.

`supabase/diagnostics/discount_coupons_report.sql` (somente leitura, sem dado pessoal) mostra, por cupom, situação, usos por estado, excedentes, receita e desconto confirmados.

## Testes

- `tests/discount-coupons-admin.test.ts` (fase 3, PGlite com todas as migrations): variável e acesso (404/401/403), OPERATOR consulta e é recusado na rota e no banco, criação, código duplicado, percentual fora de 1–99, datas inválidas, sem validade, ilimitado, aplicabilidade com evento especial, edição antes e depois do uso, edição concorrente, ativação e desativação preservando reservas e valores, histórico de utilizações, liberação manual, alerta de limite excedido em todas as situações, consistência com o relatório, rotas, páginas, menu e ausência de migration ou mudança no checkout.

- `tests/discount-coupons.test.ts` (PGlite, todas as migrations): cálculo e arredondamento (banco e TypeScript iguais), cupom válido, vários participantes, cada recusa sem deixar reserva, validade em Brasília, reserva sem cupom, 100% recusado, mínimo nulo e abaixo do mínimo, código sem diferença de caixa, evento não elegível e selecionado, confirmação e webhook repetido, manipulação de valor, expiração e cancelamento sem pagamento, janela de segurança, pagamento tardio acima do limite, idempotência, troca de turma, Stand-by com e sem cupom, cancelamento depois do pagamento e liberação, permissões, travas de edição, limite abaixo do uso, valores preservados depois de alterar ou desativar, auditoria, migration aditiva e idempotente, preflight, postcheck, relatório e rollback.
- `tests/discount-coupons.test.ts` também cobre o alerta de excesso: ativo (`EXHAUSTED`), inativo, expirado e agendado acima do limite; ausência de falso alerta no limite exato, com uso reservado, sem limite, com uso liberado e com pré-reserva expirada; e a mesma contagem no cupom, nos usos marcados e no relatório.
- `tests/discount-coupons-concurrency.test.ts` (Postgres real, obrigatório no CI): 16 compras para 5 usos, último uso disputado (com confirmação e com desistência), a mesma tentativa em paralelo, cupom e vagas disputados juntos sem deadlock, e edição do limite durante uma compra.
- `tests/discount-coupons-min-quantity.test.ts` (PGlite, todas as migrations): mínimo 1, 2 e 20; valores inválidos (0, 21, nulo, fração, texto) no TypeScript, na função e na restrição da coluna; quantidade abaixo, igual e acima do mínimo na prévia e na pré-reserva (recusa sem reserva nem uso); cálculo (2 × R$ 70,00 com 10% = R$ 126,00); idempotência; edição antes e depois do primeiro uso com auditoria antes/depois; formulário antigo sem o campo recusado; mínimo de cobrança e confirmação por valor exato preservados; migration duas vezes sem mudar cupons, usos e reservas; preflight, postcheck e rollback (recusa e volta às funções originais); permissões.
- `tests/discount-coupons-concurrency.test.ts` também cobre o mínimo: subir o mínimo durante uma compra espera e é recusado (`COUPON_LOCKED_FIELDS`); compra que chega durante a edição espera e decide com o mínimo novo; 16 compras simultâneas, metade abaixo do mínimo.
- `tests/reservation-checkout-coupons.test.ts` (Etapa 2, PGlite, proteção do link ligada): sem cupom igual a antes; cupom válido (link de R$ 126,00 com pagamento único e 120 min); arredondamento; inválido, inativo, mínimo de participantes, esgotado, abaixo do mínimo de cobrança e cupons desligados no banco (sem reserva nem chamada ao gateway); reenvio idêntico; outro cupom, sem cupom e quantidade diferente (`MISMATCH`); envios simultâneos; falha certa e incerta ao criar o link; pagamento exato e divergente; expiração com janela de segurança e Pix tardio; cancelamento antes e depois do pagamento; pagamento depois do início da turma; remarcação; estorno; pedido HTTP com variável desligada e ligada; função ausente; permissões; preflight, postcheck, migration repetida e rollback.
- `tests/reservation-checkout-coupons-concurrency.test.ts` (Postgres real, obrigatório no CI): 12 pessoas para 3 usos e para o último uso; 12 envios da mesma tentativa; mesma chave com cupons diferentes e sem cupom ao mesmo tempo; cupom e vagas disputados juntos sem deadlock; edição do mínimo durante um checkout.
- `tests/coupon-public-field.test.ts` (Etapa 3, PGlite): prévia válida (2 × R$ 70,00 com 10%), cada recusa (inexistente, formato, inativo, expirado, esgotado, evento não elegível), mínimo de 2, turma fechada, mínimo de cobrança nulo, falhas e respostas fora do formato (503), pedido malformado sem tocar no banco; variável desligada (404, campo escondido, código recusado); visibilidade em regular e evento; estado do campo (sem cupom, válido, inválido, não aplicado, em conferência, quantidade alterada, resposta antiga, falha de conexão, remoção, troca, chave nova); prévia → checkout com o mesmo total no link protegido (pagamento único, 120 min); esgotado entre a prévia e o checkout; reenvio idêntico e `MISMATCH`; acessibilidade e layout.
- `tests/reservation-checkout-expected-total.test.ts` (Etapa 3.1, PGlite): preço inalterado; preço e percentual mudando antes do checkout; cupom inativo, esgotado ou inelegível; abaixo do mínimo de cobrança; manipulação para menos e para mais; valor ausente (também pela assinatura antiga); formato na rota; arredondamento; reenvio, reenvio depois de mudar preço e percentual, mesma chave com outro valor, tempo esgotado, envios simultâneos; tentativa anterior à migration; sem cupom com os mesmos argumentos e funções idênticas; permissões; v2 ausente; evento especial; pagamento, reconciliação, expiração e cancelamento pelo valor gravado; formulário; preflight, postcheck, migration repetida e rollback.
- `tests/reservation-checkout-expected-total-concurrency.test.ts` (Postgres real, obrigatório no CI): edição de preço e de cupom antes do checkout (espera e recusa), checkout antes da edição (a edição espera; a reserva fica com o valor visto), 12 envios com metade manipulada, mesma chave com valores diferentes ao mesmo tempo, disputa com edições sem deadlock e cada link igual ao valor visto.
- `tests/coupon-rate-limit.test.ts` (PGlite): contagem de válido e inválido, quais recusas contam, 10 recusas e 60 pedidos com 429 e `Retry-After`, janela, remover o cupom, limite indisponível (banco, função ausente, sem origem), alternância entre rotas, recusa presumida devolvida (válido, preço mudado, gateway), cabeçalhos de IP, IPv6 /64, nenhum IP bruto, permissões, redes compartilhadas, retomada depois do limite (mesmo link, incerta, paga, vencida, cancelada, cupons desligados), sondagem pela chave existente, nada em pagamentos e webhook, formulário, faxina, preflight/postcheck/rollback e ordem das migrations.
- `tests/coupon-rate-limit-concurrency.test.ts` (Postgres real, obrigatório no CI): 30 prévias erradas simultâneas (exatamente 10 avaliadas), 80 prévias válidas (exatamente 60), 24 checkouts errados (no máximo 10 avaliados, contagem exata, nada criado), mistura de checkout, prévia e edição do cupom sem deadlock, origens independentes e faxina sem espera.
- `tests/discount-coupons-rollback-concurrency.test.ts` (Postgres real, obrigatório no CI, um banco por cenário): A) compra aberta com uso gravado → o rollback espera e recusa depois do commit; B) compra que desiste → o rollback segue; C) rollback com as travas → a compra espera e falha sem pré-reserva; D) uso confirmado → recusa com tudo preservado; E) transação que leu reservas e depois compra com cupom → sem deadlock.
