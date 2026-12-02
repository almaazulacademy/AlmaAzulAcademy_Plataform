# Homologação InfinitePay pelo painel (fase 4B-2, TEMPORÁRIA)

[Roteiro T1–T7](infinitepay-homologacao-real.md) · [Link protegido (4B-1)](infinitepay-link-protegido.md)

**Estado (02/12/2026):**
- PR draft. Nada foi publicado.
- `INFINITEPAY_HOMOLOGATION_ENABLED` está ausente.
- A página existe para o dono da conta fazer T1–T7 só pelo navegador e pelo celular, sem Terminal e sem ver a API Key.

Ela substitui, para esse uso, o script de Terminal (`pnpm homologation:infinitepay`). O script continua no repositório.

## Por que no servidor de Production

A `INFINITEPAY_API_KEY` foi cadastrada como **Sensitive e só em Production**. A Vercel não deixa ninguém ler o valor de volta; ele só existe no servidor em execução. Para usá-la sem revelá-la, a chamada à InfinitePay precisa partir de lá.

A chave só chega a um deployment feito **depois** do cadastro. Por isso a publicação desta página também é o que torna a chave disponível no servidor.

## Arquitetura

| Peça | Papel |
| --- | --- |
| `lib/admin/infinitepay-homologation.ts` | Núcleo sem Next: régua de acesso, validação, limites, pedido à InfinitePay, retorno e estado cifrado |
| `lib/admin/infinitepay-homologation-server.ts` | Liga o núcleo ao servidor: chave, handle, cookies |
| `lib/admin/http.ts` → `authorizeHomologationApi()` | Régua das rotas: variável desligada → 404; sem sessão → 401; não ADMIN → 403 |
| `POST /api/admin/homologacao-infinitepay` | Ações: `criar` (t1, t3, t4, t5), `repetir` (T2), `variar` (T2b), `consultar` e `anotar` |
| `GET /api/admin/homologacao-infinitepay/retorno` | Volta da InfinitePay depois de um pagamento |
| `/admin/homologacao-infinitepay` | Página: um cartão por teste. Fora do menu e `noindex` |

### Estado sem banco e sem migration

Links, identificadores da transação, consultas e anotações ficam em **cookies HttpOnly cifrados**: AES-256-GCM, um cookie por teste, validade de 24 h.

- **Chave de cifra:** derivada da API Key (HKDF), que já é o segredo do servidor. Trocar a chave apaga o estado, e o cookie não revela a chave.
- **Presos ao usuário e ao teste:** o dado autenticado da cifra inclui o nome do cookie e o id do administrador. Um cookie copiado de outra pessoa, de outro teste ou adulterado vira estado vazio.
- **Invisível ao navegador:** ele não lê nada (HttpOnly). A URL não carrega identificador de transação: a volta da InfinitePay guarda os identificadores no cookie e redireciona para a página sem eles.
- **Comprovante:** o link do comprovante (`receipt_url`) é descartado.

**Desvantagem:** limpar os cookies, ou trocar de navegador, perde o histórico daquela sessão. A venda continua em Suas vendas, e o relatório final registra os resultados.

### Pedido à InfinitePay

- R$ 1,00 fixo, um item, `single_payment: true` e `valid_until` com fuso.
- Validade fixa no servidor: T1 e T3 60 min, T4 5 min, T5 3 min.
- `order_nsu` = `homolog-4b-<teste>-<horário>-<aleatório>`.
- `redirect_url` = a rota de retorno. **Sem** `webhook_url`/`webhook`, `customer` ou `discounts`.
- T2 reenvia o pedido do T1 byte a byte (o hash é conferido). T2b muda só a validade, +1 min.
- A consulta `payment_check` vai sem chave, como o site faz, ou com chave/controle no T6. Só os campos documentados são guardados; outros campos aparecem só pelo nome.

## Controles de segurança

| Exigência | Como |
| --- | --- |
| Desligada por padrão | Sem `INFINITEPAY_HOMOLOGATION_ENABLED=true`, a página dá "não encontrada" e as rotas respondem 404 antes de qualquer outra checagem |
| Só o ADMIN principal | O papel ADMIN (o mesmo do `is_active_owner_admin` do banco) é conferido na rota **e** de novo no núcleo, em toda operação. OPERATOR e instrutor recebem 403; quem não tem sessão, 401 (o retorno manda para o login) |
| CSRF | `POST` só da mesma origem (`isSameOriginRequest`); cookies `SameSite=Lax`. O retorno é `GET` e só aceita identificadores do `order_nsu` aleatório criado nesta sessão |
| Limites | 5 s entre chamadas à InfinitePay e 40 por dia, contados no estado cifrado **e** na memória da instância (apagar o cookie não zera). 2 tentativas de link por teste, 3 repetições do T2 e do T2b, 6 consultas guardadas por teste |
| Repetição indevida | Cada clique leva um identificador único; o mesmo identificador não é processado duas vezes. Cada teste tem um link só |
| Validação | Corpo da ação com campos exatos (qualquer campo a mais recusa), testes e modos de uma lista fechada, identificadores `[A-Za-z0-9._:-]{1,128}`, anotação de até 280 caracteres sem caracteres de controle |
| Dinheiro | Nenhum botão paga. T3 e T4 só criam o link com autorização explícita (caixa marcada e `AUTORIZO` digitado, conferido no servidor) |
| Chave | Lida só no servidor; vai só no cabeçalho `X-Api-Key`. Nunca no corpo, na resposta, nos logs (só códigos `[homologacao-4b] …`) nem no estado. O estado é conferido contra ela antes de ser gravado |
| Banco e reservas | O núcleo não importa Supabase: nenhuma reserva, vaga, pagamento, evento ou webhook é criado ou alterado |
| Checkout atual | Nenhum arquivo do checkout, do webhook ou do provedor muda (teste confere). `INFINITEPAY_LINK_OPTIONS` e `COUPONS_CHECKOUT_ENABLED` seguem desligadas |
| Referer | Respostas com `Referrer-Policy: no-referrer`; links abertos com `noopener noreferrer` |

## Testes

- `tests/infinitepay-homologation-admin.test.ts`: 12 testes, sem rede e sem banco. Cobrem:
  - variável desligada;
  - cada perfil (ADMIN, OPERATOR, instrutor e sem sessão);
  - outra origem e configuração ausente;
  - pedido do T1 e validade fixa por teste;
  - campos extras e valores livres recusados;
  - autorização dos testes com dinheiro;
  - ação repetida e limites de intervalo, por dia e por teste;
  - T2 byte a byte e T2b;
  - retorno: identificadores cifrados, URL limpa, comprovante descartado e alarme de segunda transação;
  - T6 com campos permitidos;
  - falha de rede;
  - cifra presa ao usuário e ao teste;
  - fronteiras do código.
- `tests/instructor-app.test.ts`: a regra "toda rota `/api/admin` tem régua" inclui `authorizeHomologationApi`.
- A suíte completa e os testes de concorrência em Postgres real do checkout continuam passando.
- Visual (ambiente isolado `homologation:coupons`, Postgres em memória, contas fictícias):
  - a página com os oito cartões;
  - a anotação gravada e relida;
  - o cookie não aparece no `document.cookie`;
  - sem rolagem horizontal no celular e console sem erros.

## Procedimento (cada passo com autorização própria)

1. **Revisar e aprovar** o PR (CI verde, incluindo Postgres real).
2. **Publicar desligada:** fazer o merge e esperar o deploy. Sem a variável, a página não existe.
3. **Confirmar a chave no deployment**, sem revelar o valor: com a variável ainda desligada, a página dá "não encontrada". Ao ligar no passo 4, o aviso "Homologação sem configuração no servidor" indica chave ausente. Se aparecer, refazer o deploy.
4. **Ligar:** na Vercel, só em Production, criar `INFINITEPAY_HOMOLOGATION_ENABLED` = `true` e fazer redeploy.
5. **Testes sem dinheiro**, feitos por mim pelo navegador: T1, T2, T2b, T5 e T6 (o T6 depende do T3), seguidos do relatório.
6. **T3 e T4:** cada um com a sua autorização específica. Você paga o Pix; eu leio as consultas.
7. **Estornos** no app InfinitePay, feitos por você pelas minhas instruções. T7 consulta de novo. Na conciliação, marcar "homologação 4B, estornada".
8. **Desligar imediatamente:** remover a variável e fazer redeploy. A página volta a não existir.
9. **Remover o código** num PR posterior: a página, as rotas, o núcleo, a régua, os testes e esta documentação.

## Riscos que continuam

- Código novo em Production durante a homologação. Mitigação: desligado por padrão, só ADMIN, sem banco, removido no passo 9.
- Links de teste são reais. Quem tiver o link pode pagar R$ 1,00 enquanto ele valer. Mitigação: validade curta, pagamento único e o link só aparece na página.
- O estado vive no navegador do administrador. Limpar os cookies perde o histórico, mas não o dinheiro: a venda fica em Suas vendas.
- O limite em memória vale por instância do servidor. Com várias instâncias, o teto efetivo pode ser maior, o que é aceitável para um único usuário ADMIN e uso de minutos.
