# Homologação real da InfinitePay — links protegidos (fase 4B-2)

[Link protegido (4B-1)](infinitepay-link-protegido.md) · [Arquitetura e decisões](infinitepay-links-unicos.md)

**Estado (02/12/2026):**
- Procedimento pronto, **nada executado**.
- A chave não foi criada, `INFINITEPAY_LINK_OPTIONS` está ausente e nenhum pagamento de teste foi feito.
- Cada etapa abaixo precisa de autorização própria.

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
| Confirmação | Criar ou reenviar pede que você digite `SIM` |
| Resultados | Ficam em `~/alma-azul-homologacao-4b/`, fora do repositório, com permissão só do dono. Podem ser compartilhados: não têm a chave nem dado de cliente |
| Receita | Os pagamentos de teste entram na conta e são estornados. Na conciliação do mês, marque como **homologação 4B, estornada**, pelo `order_nsu` ou pela descrição, em Suas vendas. Não são receita de experiência |

`pnpm homologation:infinitepay simular t1` mostra o pedido exato sem rede e sem chave, para você conferir antes.

## 3. Roteiro T1–T7

Pré-requisitos:
- a chave já criada;
- o computador com este repositório;
- o celular com o app do banco para pagar Pix;
- o app InfinitePay para os estornos.

Antes de começar, exporte a handle para não ter que digitá-la a cada comando. Ela não é segredo:

```bash
export INFINITEPAY_HANDLE=<sua InfiniteTag, sem o $>
```

| Teste | Comando e ação | Dinheiro | O que registrar |
| --- | --- | --- | --- |
| **T1** criar | `pnpm homologation:infinitepay criar t1 --minutos 60` | não | status HTTP, link, resposta (o script grava) |
| **T2** repetir | `pnpm homologation:infinitepay repetir t1` | não | mesmo link ou outro (o script compara) |
| **T2b** variar | `pnpm homologation:infinitepay variar t1` | não | link diferente é o esperado |
| **T3** pagar uma vez | abrir o link do T1 e pagar com Pix | **💰 R$ 1,00** | copiar a URL inteira da barra do navegador ao voltar ao site |
| **T3** segunda tentativa | abrir de novo o link do T1 e tentar pagar | não, se bloquear | o que a tela mostra. **Se ela deixar gerar um novo Pix, PARE: não pague.** É reprovação |
| **T4** criar | `pnpm homologation:infinitepay criar t4 --minutos 5` | não | o horário do `valid_until` |
| **T4** Pix antes, pagar depois | abrir o link, gerar o Pix antes do vencimento, esperar passar 1 min do `valid_until` e tentar pagar | **💰 até R$ 1,00** | se o banco ou a InfinitePay aceitou ou recusou, e a URL de retorno se houver |
| **T5** link vencido | `pnpm homologation:infinitepay criar t5 --minutos 3`, esperar vencer e abrir | não | o que a tela mostra (print) |
| **T6** consultas | `pnpm homologation:infinitepay consultar t1 "<URL do T3>"` (e `t4` com a do T4) | não | `paid`, `amount`, `paid_amount` |
| **T6** controle | `pnpm homologation:infinitepay controle t1 "<URL do T3>"` | não | `paid: false` é o esperado (slug errado) |
| **T6** com a chave | `pnpm homologation:infinitepay consultar t1 "<URL do T3>" --com-chave` | não | mesma resposta que sem a chave |
| **T7** estorno | estornar T3 e T4 no app InfinitePay (Suas vendas) | devolve | horário; depois `consultar` de novo e anotar o que `paid` passa a dizer |

No fim, `pnpm homologation:infinitepay resumo` lista tudo. Basta me mandar a saída do resumo ou os arquivos da pasta.

**Custo:** no máximo **R$ 2,00**, em dois pagamentos Pix de R$ 1,00. Se o T4 for recusado, fica em R$ 1,00. Cada Pix paga a taxa do seu plano na InfinitePay (página de taxas). O estorno devolve R$ 1,00 a quem pagou, e a taxa pode não voltar. Cartão fica de fora: tem taxa maior e não muda nenhum critério.

**Duração:** cerca de 30 min, a maior parte esperando os 5 minutos do T4 e os 3 do T5.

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
