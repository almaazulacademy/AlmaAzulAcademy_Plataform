# Homologação real da InfinitePay — links protegidos (fase 4B-2)

[Link protegido (4B-1)](infinitepay-link-protegido.md) · [Arquitetura e decisões](infinitepay-links-unicos.md)

> **Execução real (03/12/2026):** os T1–T7 foram feitos pelo navegador, numa página temporária do painel que usava a chave só no servidor. A página foi desligada no mesmo dia e o código foi removido depois. Os resultados estão na [seção 7](#7-resultados-da-homologação-03122026). Este roteiro e o script `pnpm homologation:infinitepay` ficam como referência dos critérios e para uma nova rodada.

**Estado (03/12/2026):**
- Homologação **concluída**: T1–T7 executados e aprovados conforme os critérios C1–C9; C10 registrado.
- `INFINITEPAY_LINK_OPTIONS` continua **ausente**: a proteção dos links não foi ligada.
- Os dois pagamentos de R$ 1,00 (T3 e T4) foram estornados pelo app da InfinitePay.

A InfinitePay não tem sandbox: o que este roteiro faz com dinheiro está marcado com **💰**. O resto não cobra nada.

## 1. API Key — configuração feita pelo dono da conta

A chave nunca passa pelo chat, por e-mail, por nota, pelo repositório ou pelo terminal visível. Ela aparece **uma vez só** na InfinitePay; por isso, faça os passos 1 e 2 na mesma sessão.

1. **Criar** (InfinitePay, Conta Web ou App):
   1. Abra Configurações do Checkout e confira que **Checkout Integrado** está ligado. Ele já está, porque o site já cria links.
   2. Escolha criar API Key e use o nome `alma-azul-site-producao`.
   3. Copie a chave (começa com `inchk_`). Deixe a tela aberta até terminar o passo 2.
   4. Se ela se perder, crie outra e exclua a perdida. Podem existir até 5 chaves ao mesmo tempo, mas excluir é irreversível.
2. **Cadastrar na Vercel:** projeto `imers-o-parano-land-page` → Settings → Environment Variables → Add Environment Variable.
   - Key: `INFINITEPAY_API_KEY`, exatamente assim e **sem** `NEXT_PUBLIC_`. Sem esse prefixo o Next nunca a envia ao navegador.
   - Value: cole a chave.
   - Environments: marque **só Production**. Desmarque Preview e Development, porque Preview usa o banco de produção.
   - Ligue **Sensitive**: depois de salvo, o valor não pode ser lido nem pela equipe.
   - Salve. **Não** crie `INFINITEPAY_LINK_OPTIONS`.
3. **Conferir sem revelar o valor:** na lista de variáveis, `INFINITEPAY_API_KEY` aparece só com o ambiente Production, como Sensitive e com o valor oculto. Eu confiro por esses dois dados, sem abrir o valor.
4. **Uso só no servidor:** já está garantido pelo código e por testes.
   - A chave só é lida em `lib/payments/infinitepay.ts`, e só quando a proteção está ligada.
   - Nenhum componente de navegador importa esse módulo.
   - A chave não vai para corpo de requisição, erro, log, banco ou resposta.
5. **Efeito no site:** nenhum. Com `INFINITEPAY_LINK_OPTIONS` ausente, a chave não é usada. O valor só vale para deploys feitos depois de cadastrado, e não é preciso fazer redeploy agora.
6. **Guardar para os testes:** o script dos testes pede a chave digitada, sem eco. Para isso, guarde-a num gerenciador de senhas ou crie a chave no próprio dia dos testes.

**Rotação:**
1. Crie a chave nova.
2. Troque o valor na Vercel.
3. Faça redeploy.
4. Confira um link novo.
5. Exclua a chave antiga.

**Revogação de emergência:** remova `INFINITEPAY_LINK_OPTIONS` e faça redeploy. Depois exclua a chave na InfinitePay.

## 2. Segurança dos testes

| Regra | Como |
| --- | --- |
| Sem reserva, vaga ou banco | O script (`scripts/homologation/infinitepay-real-links.ts`) só fala com a API da InfinitePay. Não importa nada da plataforma nem do Supabase |
| Sem webhook de produção | O pedido não leva `webhook_url` nem `webhook`. O retorno vai para a página inicial (`/?homologacao=4b`), que ignora os parâmetros. Nunca para `/pagamento/retorno` |
| Sem confundir com reserva | O pedido usa `order_nsu = homolog-4b-<teste>-<horário>-<aleatório>`, nunca um id de reserva. A descrição diz "Homologação 4B (tN) — teste, não é reserva" |
| Sem dado pessoal | O pedido não leva `customer`, e o checkout pede os dados de quem paga na hora |
| Valor | R$ 1,00 fixo no código, sem opção para mudar. A validade fica entre 3 e 120 min |
| Chave | É digitada sem eco, num terminal interativo. Não fica em argumento, variável, histórico, arquivo ou tela, e tudo o que for gravado ou mostrado é conferido contra ela antes |
| Confirmação | Criar ou reenviar pede que você digite `SIM`. Nenhum comando paga nada: o script só cria links e consulta. Todo pagamento é feito à mão, no navegador ou no app do banco |
| Histórico do terminal | A chave é digitada sem eco. A URL de retorno é colada quando pedida, e o script recusa recebê-la como argumento |
| O que é guardado | Do retorno, só `order_nsu`, `transaction_nsu`, `slug` e o meio de pagamento, o necessário para consultar e achar a venda para o estorno. O link do comprovante não é guardado. Do `payment_check`, só os campos documentados; outros campos aparecem só pelo nome |
| Resultados | Ficam em `~/alma-azul-homologacao-4b/`, fora do repositório, com permissão só do dono. Podem ser compartilhados: não têm a chave nem dado de cliente |
| Receita | Os pagamentos de teste entram na conta e são estornados. Na conciliação do mês, marque como **homologação 4B, estornada**, pelo `order_nsu` ou pela descrição, em Suas vendas. Não são receita de experiência |

`pnpm homologation:infinitepay simular t1` mostra o pedido exato sem rede e sem chave, para você conferir antes.

## 3. Roteiro T1–T7

**Pré-requisitos:**
- a chave já criada (seção 1);
- este repositório no computador;
- o app do banco para pagar Pix;
- o app InfinitePay para os estornos.

**Regras do dia:**
- Antes de começar, exporte a handle para não ter que digitá-la a cada comando. Ela não é segredo:

  ```bash
  export INFINITEPAY_HANDLE=<sua InfiniteTag, sem o $>
  ```

- Comece por `pnpm homologation:infinitepay simular t1` e confira o pedido.
- Faça os testes na ordem. Os dois pagamentos são os únicos passos com dinheiro (**💰**).
- **Nunca** pague mais de uma vez o mesmo link nem pague um link que não seja dos testes.
- Ao voltar ao site depois de um pagamento, **não feche a aba**: a URL dela é usada no `consultar`. Cole quando o script pedir; não passe como argumento.
- Qualquer comportamento inesperado: **pare**, rode `anotar` e me chame. Não tente "consertar" pagando de novo.
- Antes de começar, confirme que não há nenhum link anterior dos testes em aberto.

### T1 — criar link protegido
- **Objetivo:** provar que a InfinitePay aceita `single_payment` e `valid_until` com a chave.
- **Comando:**

  ```bash
  pnpm homologation:infinitepay criar t1 --minutos 60
  ```

  Digite `SIM` e depois cole a chave, que não aparece na tela.
- **Esperado:** `HTTP 200` e um link `https://…`.
- **Aprova (C1):** status 2xx com link.
- **Reprova:**
  - 401/403: chave de outra conta ou handle errada;
  - 400/422: opções recusadas;
  - sem link na resposta.
- **Se inesperado:** não repita. Mande o arquivo `t1.json`.
- **Registro:** `t1.json` (pedido, resposta, validade).
- **Dinheiro:** não.

### T2 / T2b — repetir o mesmo pedido
- **Objetivo:** saber se a InfinitePay devolve o mesmo link para um pedido idêntico (o site reenvia o mesmo pedido depois de um timeout).
- **Comandos:**

  ```bash
  pnpm homologation:infinitepay repetir t1
  ```

  ```bash
  pnpm homologation:infinitepay variar t1
  ```

- **Esperado:**
  - T2: `MESMO link` ou `link DIFERENTE`; os dois são aceitáveis;
  - T2b (validade 1 min maior): `link DIFERENTE`.
- **Aprova (C2):** nenhum erro HTTP. O resultado fica registrado e define o risco de dois links (já coberto pelo alerta de duplicidade).
- **Reprova:** erro HTTP na repetição de um pedido que acabou de dar certo.
- **Se inesperado:** anote e siga. Não pague os links do T2 nem do T2b.
- **Registro:** `t1-repeticao.json` e `t1-variacao.json`.
- **Dinheiro:** não.

### T3 — pagamento único
- **Objetivo:** provar que um link pago não aceita um segundo pagamento.
- **Ação 1 — 💰 R$ 1,00:**
  1. Abra o link do T1 e pague com Pix.
  2. Ao voltar ao site, deixe a aba aberta.
  3. Rode `pnpm homologation:infinitepay consultar t1` e cole a URL.
- **Ação 2 — sem dinheiro:**
  1. Abra de novo o link do T1 e tente pagar.
  2. **Se a tela permitir gerar um novo Pix ou digitar um cartão, PARE e não pague.** Isso já é reprovação.
  3. Rode `pnpm homologation:infinitepay anotar t3` com o que apareceu.
- **Esperado:**
  - pagamento aprovado;
  - consulta com `paid=true amount=100 paid_amount=100`;
  - na segunda tentativa, a tela informa que o link já foi pago ou não está disponível.
- **Aprova (C3 e C7):** segunda tentativa bloqueada e valor igual a 100.
- **Reprova:** a segunda tentativa permite pagar, ou o valor é diferente.
- **Registro:** o arquivo de `consultar` com os identificadores para o estorno, a anotação e um print da segunda tentativa.

### T4 — cenário especial: Pix gerado antes do vencimento e pago depois
- **Objetivo:** **descobrir**, sem presumir, o que acontece com um Pix gerado com o link válido e pago depois do `valid_until`.
- **Comando:**

  ```bash
  pnpm homologation:infinitepay criar t4 --minutos 5
  ```

  Anote o horário do `valid_until`.
- **Ação — 💰 até R$ 1,00:**
  1. Abra o link já e gere o Pix (QR ou copia e cola). Não pague ainda.
  2. Espere passar 1 minuto do `valid_until`.
  3. Pague o Pix no app do banco.
  4. Se voltar ao site, rode `pnpm homologation:infinitepay consultar t4` e cole a URL.
  5. Em qualquer caso, rode `pnpm homologation:infinitepay anotar t4` com o que aconteceu.
- **Resultados possíveis, todos aceitáveis se documentados:**
  - **(a)** o banco ou a InfinitePay recusa;
  - **(b)** o pagamento é aceito e a consulta mostra `paid=true`;
  - **(c)** o pagamento sai do banco, mas a InfinitePay não o reconhece.
- **Aprova (C5):** o caso **(a)**, ou o **(b)** com consulta coerente. No caso (b), pagamentos depois do prazo seguem as regras de pagamento tardio do site: a reconciliação enxerga e confirma se houver vaga, ou gera alerta.
- **Reprova:** o caso **(c)**, ou o (b) sem a consulta mostrar o pagamento. O dinheiro entraria sem o site conseguir ver.
- **Se o dinheiro saiu e nada aparece:** não pague de novo. Mande a anotação e o comprovante do banco, sem dados pessoais, e resolvemos pelo app InfinitePay.
- **Registro:** a anotação, a consulta (se houve retorno) e o horário exato do pagamento.

### T5 — link vencido
- **Objetivo:** provar que um link vencido não aceita pagamento.
- **Comando:**

  ```bash
  pnpm homologation:infinitepay criar t5 --minutos 3
  ```

  Espere 4 minutos e abra o link.
- **Esperado:** a tela informa que o link expirou ou não está disponível, e não deixa gerar Pix nem digitar cartão.
- **Aprova (C4):** nenhum meio de pagamento disponível.
- **Reprova:** dá para gerar Pix ou pagar. **Não pague.**
- **Registro:** `pnpm homologation:infinitepay anotar t5`, mais um print.
- **Dinheiro:** não.

### T6 — consultas coerentes
- **Objetivo:** provar que o `payment_check` responde de forma coerente com os identificadores do retorno.
- **Comandos** (cole a URL do T3 quando pedir):

  ```bash
  pnpm homologation:infinitepay controle t1
  ```

  ```bash
  pnpm homologation:infinitepay consultar t1 --com-chave
  ```

  A consulta normal (`consultar t1`) já foi feita no T3.
- **Esperado:**
  - controle (slug trocado de propósito): `paid=false`;
  - com a chave: a mesma resposta da consulta sem chave.
- **Aprova (C6):** as três respostas coerentes.
- **Reprova:**
  - o controle dá `paid=true`;
  - com e sem chave dão respostas diferentes;
  - 403 com a chave certa e a handle certa.
- **Registro:** os arquivos de `controle` e `consultar`.
- **Dinheiro:** não.

### T7 — estorno
- **Objetivo:** devolver os testes e registrar o efeito na consulta.
- **Ação:**
  1. No app InfinitePay, em Suas vendas, estorne o T3 e, se houve, o T4. Procure por R$ 1,00, pelo horário e pela descrição "Homologação 4B".
  2. Depois de 10 minutos, rode `pnpm homologation:infinitepay consultar t1` (e `t4`) colando a mesma URL.
  3. Rode `pnpm homologation:infinitepay anotar t7`.
- **Esperado:** o estorno é aceito. O que `paid` passa a dizer depois é **informativo (C10)** e mostra o que a reconciliação veria num estorno.
- **Registro:** a anotação e as consultas.
- **Dinheiro:** devolve R$ 1,00 a cada pagamento. A taxa do Pix pode não voltar.

**No fim:** rode `pnpm homologation:infinitepay resumo` e me mande a saída ou os arquivos de `~/alma-azul-homologacao-4b/`. Eles não têm a chave, dados pessoais nem o link do comprovante.

**Custo:**
- no máximo **R$ 2,00**, em dois Pix de R$ 1,00; se o T4 for recusado, R$ 1,00;
- mais a taxa do Pix do seu plano, que pode não voltar com o estorno;
- cartão não é usado.

**Duração:** cerca de 30 minutos.

## 4. Critérios para ligar a proteção

A proteção só é ligada se **todos** os obrigatórios passarem. Qualquer reprovação → diagnóstico e nenhuma ativação.

| # | Critério | Obrigatório | Prova |
| --- | --- | --- | --- |
| C1 | O pedido com `options` e chave é aceito (HTTP 2xx, link https) | sim | T1 |
| C2 | Repetir o mesmo pedido não dá erro. Mesmo link ou link novo: os dois são aceitáveis e ficam registrados (o site já trata dois links com o alerta de duplicidade) | sim | T2 |
| C3 | Um link pago **não** aceita um segundo pagamento | sim | T3 |
| C4 | Um link vencido **não** aceita pagamento | sim | T5 |
| C5 | Pix gerado antes do vencimento e pago depois: comportamento **documentado**. Se for aceito, precisa aparecer no `payment_check` como pago, para a reconciliação enxergar | sim | T4 e T6 |
| C6 | `payment_check` coerente: pago → `paid: true` com `amount = 100` e `paid_amount = 100`; slug errado → `paid: false`; com e sem chave iguais | sim | T6 |
| C7 | Nenhuma diferença entre o valor cobrado e R$ 1,00 | sim | T3, T4 e T6 |
| C8 | Idempotência do site intacta | sim | já provada no CI (1551 testes, Postgres real). T2 só confirma o lado da InfinitePay |
| C9 | Os registros não contêm a chave | sim | o script bloqueia; eu confiro os arquivos |
| C10 | Estorno pelo app funciona e o efeito no `payment_check` fica registrado | informativo | T7 |

## 5. Ativação e desativação

**Ativar** (só depois de C1–C9, com autorização):
1. Confirme que a chave cadastrada é a mesma dos testes: o T1 do mesmo dia prova isso.
2. Na Vercel, em Production, crie `INFINITEPAY_LINK_OPTIONS` = `true`. Não precisa ser Sensitive.
3. Faça o redeploy do deployment atual num horário de pouco movimento.
4. Na primeira reserva real:
   - `reservation_checkout_link_protection_report.sql` mostra a tentativa como `PROTEGIDA`;
   - o prazo da reserva é igual à validade do link;
   - não há `FALHA_DA_PROTECAO`.
5. Nos logs de Production, nenhum `checkout_link_protection_failed`.
6. Acompanhe os primeiros pagamentos: confirmados pelo webhook, como hoje.

**Risco da D2:** com a proteção ligada, uma chave errada ou revogada **impede novos links**. É erro controlado e sem cobrança, mas trava as vendas até corrigir. Por isso a primeira reserva depois da ativação precisa ser acompanhada.

**Desativar:**
1. Remova `INFINITEPAY_LINK_OPTIONS` em Production e faça redeploy, cerca de 2 min.
2. Os links protegidos já emitidos valem até o prazo. Nada no banco muda e nada é apagado.

## 6. Verificação de Production antes deste roteiro (02/12/2026, 14:38)

- Main `cde4294`, CI verde, Production `im5s940ld` Ready.
- `LINK_PROTECTION_POSTCHECK_OK`, `CHECKOUT_POSTCHECK_OK` e `PAYMENT_REFERENCES_POSTCHECK_OK`.
- Totais coerentes (0 inconsistências); 4 tentativas, todas sem proteção; nenhum alerta aberto; nenhum cupom.
- Vercel sem variável nova: nenhuma `INFINITEPAY_LINK_OPTIONS` ou `INFINITEPAY_API_KEY`, e nenhuma `COUPONS_CHECKOUT_ENABLED`.
- Nenhuma reserva depois do deploy das 13:26. `LINK_PROTECTION_OFF_OK` fica pendente da primeira venda.

## 7. Resultados da homologação (03/12/2026)

**Execução:** página temporária do painel, ligada em Production das 08:47 às ~19:28 de 03/12/2026, só para ADMIN. 16 chamadas à InfinitePay, dois Pix de R$ 1,00 pagos pelo dono da conta e estornados por ele no app. Nenhuma reserva, vaga, pagamento histórico ou webhook do site foi tocado: 0 webhooks órfãos, 0 aprovados sem vaga e 0 pré-reservas criadas durante os testes.

| Teste | Resultado | Critério |
| --- | --- | --- |
| T1 | HTTP 200 com link, com `single_payment` e `valid_until` aceitos pela chave de Production | C1 ✅ |
| T2 | Pedido idêntico repetido duas vezes → **o mesmo link** | C2 ✅ |
| T2b | Mesmo `order_nsu` com validade 1 min maior → **link diferente**. A InfinitePay compara o pedido inteiro, não só o `order_nsu` | C2 ✅ (registrado) |
| T3 | Pix de R$ 1,00 pago às 09:04; retorno ao site; `payment_check` → `paid=true`, `amount=100`, `paid_amount=100`. Link pago reaberto → tela genérica "Algo deu errado", sem Pix nem cartão | C3 ✅ C7 ✅ |
| T4 | Link com validade até 09:20; Pix gerado ~09:15 mostrava validade **própria** até 06/12/2026 00:00 (~2,5 dias); o link já dava "Algo deu errado" às 09:21; o Pix pago ~09:22 foi **aceito** e `payment_check` → `paid=true` 100/100 | C5 ✅, caso (b) |
| T5 | Link vencido → tela genérica "Algo deu errado", sem meio de pagamento. A mensagem não diz "expirado" | C4 ✅ |
| T6 | Consulta com e sem chave → respostas iguais; slug trocado de propósito → `paid=null`, que o site trata como não pago | C6 ✅ |
| T7 | Estornos do T3 e do T4 feitos no app (~09:27). `payment_check` continuou `paid=true` 100/100 logo depois e 10 min depois | C10 (informativo) |

C8 (idempotência do site) segue provado pelo CI. C9: os registros e os logs (`[homologacao-4b]`) não continham a chave.

### Achados que mudam a análise de risco

1. **`valid_until` impede gerar cobrança nova, não pagar uma já gerada.** Um Pix gerado com o link válido continua pagável pelo prazo próprio do Pix (dias) e é reconhecido como pago. Com a proteção ligada, pagamento depois do vencimento da reserva **continua possível**: ele segue as regras de pagamento tardio do site (reconciliação, alerta de aprovado sem vaga).
2. **`payment_check` não mostra estorno.** Depois de estornado, o pagamento continua `paid=true` com o mesmo valor. A consulta **não** prova que o dinheiro ficou: nenhuma automação pode tratar `paid=true` como "não estornado". Estornos precisam vir de outra fonte (evento `refunded` do webhook, se enviado, ou registro manual).
3. **A tela de link pago e de link vencido é a mesma** ("Algo deu errado"), sem explicação ao cliente. O site deve dizer, na própria reserva, o que aconteceu e o que fazer.

