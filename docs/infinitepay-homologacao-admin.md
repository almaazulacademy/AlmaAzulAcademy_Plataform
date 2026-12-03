# Homologação InfinitePay pelo painel (fase 4B-2, TEMPORÁRIA)

[Roteiro T1–T7](infinitepay-homologacao-real.md) · [Link protegido (4B-1)](infinitepay-link-protegido.md)

**Estado (02/12/2026):**
- PR draft #83, rodada final, com as correções da revisão técnica e dos três pontos restantes. Nada foi publicado.
- `INFINITEPAY_HOMOLOGATION_ENABLED` está ausente.
- A página existe para o dono da conta fazer T1–T7 só pelo navegador e pelo celular, sem Terminal e sem ver a API Key.

## Por que no servidor de Production

A `INFINITEPAY_API_KEY` foi cadastrada como Sensitive e só em Production. A Vercel não deixa ninguém ler o valor de volta: ele só existe no servidor em execução, e só num deployment feito **depois** do cadastro. Por isso a chamada à InfinitePay parte de lá.

## Arquitetura

| Peça | Papel |
| --- | --- |
| `lib/admin/infinitepay-homologation.ts` | Núcleo sem Next e sem Supabase: listas fechadas, estado, limites, pedidos à InfinitePay, retorno |
| `lib/admin/infinitepay-homologation-http.ts` | Request → Response: régua de acesso, cookies e redirecionamentos (testado de verdade) |
| `lib/admin/infinitepay-homologation-server.ts` | Liga à chave, à handle, à sessão e à origem. Sessão e origem são carregadas só quando a variável está ligada |
| `/admin/homologacao-infinitepay` | Página: um cartão por teste. Fora do menu e `noindex` |
| `POST /admin/homologacao-infinitepay/acao` | `preparar`, `armar`, `enviar`, `descartar`, `repetir` (T2), `variar` (T2b), `consultar`, `anotar`, `reiniciar` |
| `lib/admin/infinitepay-homologation-tabs.ts` | Navegador: um canal por página entre abas (BroadcastChannel) e trava de uma operação por vez (Web Locks), com alternativa sem suporte |
| `GET /admin/homologacao-infinitepay/retorno` | Volta da InfinitePay depois de um pagamento |

As duas rotas ficam **sob o caminho da página**, não em `/api/admin`. Assim, o cookie da homologação nunca acompanha outras requisições: o site público, o checkout e o resto do painel não o recebem. O middleware do painel exige sessão em `/admin/*` antes da rota.

### Régua de acesso (em toda rota, nesta ordem)

1. Middleware: sem sessão, redireciona para o login.
2. Variável desligada: 404, antes de consultar a sessão.
3. Sem sessão: 401 na ação; no retorno, redireciona para o login sem parâmetros.
4. Papel diferente de ADMIN: 403.
5. `POST` de outra origem ou sem `Origin`: 403.
6. Corpo acima de 4 KB: 413. O limite vale para os **bytes efetivamente recebidos**, lidos em partes, e a leitura para assim que passa do teto. O `Content-Length` declarado só serve para recusar mais cedo: ausente ou mentiroso, não muda nada.
7. O núcleo confere tudo de novo.

### Envio em três passos (nunca automático; resultado desconhecido nunca vira identificador novo)

1. **`preparar`** grava no estado o pedido, sem rede:
   - `order_nsu` = `homolog-4b-<teste>-<sessão>-<sequência>`, determinístico;
   - validade arredondada ao minuto seguinte, para que duas preparações quase simultâneas resultem no mesmo pedido.
2. **`armar`** grava no estado, **antes** de qualquer chamada, que um envio vai começar, com um token de uso único. Não usa a rede.
3. **`enviar`** só aceita o token do envio armado e manda **exatamente** os bytes preparados:
   - o hash é conferido, e o token tem de ser o atual;
   - o token só vale uma vez (barrado se já registrado no estado ou já usado nesta instância) e expira em 2 min;
   - o limite de frequência vem só depois dessas validações.
4. **Situação do envio**, calculada só a partir do estado gravado:

   | Situação | Quando | O que se pode fazer |
   | --- | --- | --- |
   | `NUNCA_ENVIADO` | preparado e nunca armado | armar e enviar, sem confirmação |
   | `ENVIO_SEM_RESULTADO` | armado e sem resultado registrado | **só com confirmação explícita** |
   | `INCONCLUSIVO` | timeout, rede, 5xx, 408, 429, 2xx sem link, resposta ilegível | **só com confirmação explícita** |
   | `RECUSADO` | 400, 401, 403, 404 ou 422: a InfinitePay disse que não criou | enviar o mesmo pedido de novo |
   | `COM_LINK` | 2xx com link https válido | usar o link |

   `ENVIO_SEM_RESULTADO` cobre, sem depender de tempo:
   - resposta perdida no caminho até o navegador;
   - página recarregada;
   - aba fechada;
   - falha de rede;
   - função interrompida.

   O armado só é gravado antes do envio, então "nunca enviado" quer dizer que o envio de fato não saiu: se a resposta do próprio armar se perdeu, o navegador nem recebeu o token.
5. **Reenvio:** sempre o mesmo pedido, armado de novo com `resend: true` e registrado como "reenvio confirmado".
6. **Descarte:** digitando `DESCARTAR`. Não é possível descartar um pedido que já tem link ou retorno de pagamento.
7. **Limites:** até 3 envios e 6 armações por pedido. Não envia se faltam menos de 2 min de validade.

**Bytes idênticos não garantem idempotência.** Reenviar o mesmo pedido pode devolver o mesmo link ou criar outro; é o que o T2 mede.

**Limitação, sem armazenamento compartilhado:** o uso de um token fica registrado no cookie, mas só quando a resposta chega, e na memória da instância que o recebeu. Repetir o **mesmo** token numa **outra** instância, com a resposta original perdida, passaria (há teste que documenta isso). O painel nunca reaproveita um token: depois de recarregar, mostra "envio sem resultado" e exige confirmação, que gera um token novo. Só uma requisição montada à mão, por um ADMIN, chegaria a esse caso.

### Estado: cookies cifrados, restritos e pequenos

- **Um cookie por teste mais um principal.** Conteúdo em JSON comprimido e cifrado com AES-256-GCM. A chave de cifra é derivada da API Key (HKDF). O dado autenticado inclui o nome do cookie e o id do administrador: cookie de outra pessoa, de outro teste ou adulterado não decifra.
- **Atributos:** `HttpOnly`, `SameSite=Lax` (a volta da InfinitePay é navegação de outro site) e `Secure` em produção. `Path=/admin/homologacao-infinitepay`.
- **Vencimento único:** todos os cookies vencem juntos, 24 h depois do início da sessão. Escrever de novo não renova.
- **Teto preventivo:** 7.000 bytes para todos os cookies da homologação juntos, conferido **antes** de gravar. Se passar, encurta primeiro o histórico do teste alterado (consultas, repetições, anotação); se ainda passar, recusa e avisa.

| Tamanho dos cookies da homologação | Antes | Depois |
| --- | --- | --- |
| Pior caso T1–T7 completo | ≈ 21.518 bytes | **4.500 bytes** |
| Onde vão | todas as requisições do domínio (`Path=/`) | só página, ação e retorno da homologação |
| Com os cookies de login (≈ 1–3 KB) | > 16 KB, com risco de erro 431 em todo o site | ≈ 7,5 KB, só nas rotas da homologação |

- **Classificação do estado:**
  - **INICIAL:** sem cookies.
  - **VÁLIDO:** tudo decifra e é da mesma sessão.
  - **INCONSISTENTE:**
    - algum cookie ilegível ou adulterado;
    - de outra sessão;
    - sessão vencida;
    - um teste que a sessão registra e cujo cookie sumiu.

  Inconsistente bloqueia **tudo**, inclusive anotar, até um **reinício explícito**: marcar "Conferi Suas vendas" e digitar `REINICIAR`. O reinício apaga os cookies, inclusive resíduos do mesmo nome em `Path=/`.
- **Limitação:** apagar todos os cookies é indistinguível do começo, porque não há estado no servidor. A página sempre avisa para conferir Suas vendas antes de recomeçar.

### Retorno da InfinitePay

- **Validação:** teste de lista fechada; `order_nsu` igual ao do pedido preparado nesta sessão; identificadores no formato `[A-Za-z0-9._:-]{1,128}`; meio de pagamento `[a-z_]{0,32}`.
- **O que guarda:** só `transaction_nsu`, `slug` e o meio de pagamento, cifrados. O link do comprovante (`receipt_url`) é descartado.
- **O retorno não prova pagamento.** Ele consulta o `payment_check` sem chave, como o site faz, e a página diz isso explicitamente. Um retorno também prova que o link existiu, mesmo se a resposta do envio se perdeu.
- **Segunda transação no mesmo link:** vira alarme e não substitui a primeira.
- **Redirecionamento:** para a página, já sem parâmetros (`303`), com `Cache-Control: no-store` e `Referrer-Policy: no-referrer`. O destino é sempre interno e fixo, sem redirecionamento aberto.

**O que continua aparecendo fora da aplicação:**
- a URL de retorno completa, com `order_nsu`, `transaction_nsu`, `slug` e `receipt_url`, fica no histórico do navegador;
- ela **pode** aparecer nos registros de requisições da Vercel; não temos controle sobre isso.

A aplicação não grava nem registra esses valores: os logs só têm códigos `[homologacao-4b] …`, e o middleware registra só o caminho. A exposição foi **reduzida, não eliminada**.

### Concorrência

| Cenário | O que acontece |
| --- | --- |
| Duplo clique na mesma aba | O botão fica travado e cada clique leva um identificador único, processado uma vez |
| Duas abas no mesmo navegador | A trava entre abas (Web Locks) permite uma operação por vez; as outras abas se atualizam por **um único** canal por página (BroadcastChannel), com o ouvinte removido e o canal fechado ao sair. A página pede "use uma aba só" |
| Duas requisições na mesma instância do servidor | O intervalo de 5 s em memória barra a segunda (testado) |
| Duas instâncias ao mesmo tempo, a partir do mesmo estado | Ambas preparam o **mesmo** pedido (mesmos bytes) e **podem enviar os dois**. Se a InfinitePay não devolver o mesmo link, existirão dois links pagáveis do mesmo teste |
| Navegador sem Web Locks | Só a trava da aba e o intervalo do servidor |

**Limitação:** os limites (5 s entre chamadas, 40 por sessão) valem **por navegador e por instância**, não globalmente. Uma garantia global exigiria armazenamento compartilhado (banco ou KV), que não foi criado por decisão. Para um único ADMIN, com a trava entre abas, o risco residual é baixo e fica restrito a links de R$ 1,00 que só aparecem na página.

## Controles de dinheiro

- R$ 1,00 fixo e um item só. O pedido tem exatamente `handle`, `order_nsu`, `items`, `redirect_url` e `options`, com `options` = `single_payment` e `valid_until`. Sem `webhook_url`, `customer` ou `discounts`.
- Validade fixa por teste (T1 e T3 60 min, T4 5 min, T5 3 min), arredondada ao minuto.
- Nenhum botão paga. T3 e T4 só liberam a preparação com a caixa marcada e `AUTORIZO` digitado, conferido no servidor.
  - **Finalidade:** registrar a sua decisão explícita e evitar engano. Não é uma credencial: quem chega até aqui já é ADMIN.
- O retorno nunca é tratado como pagamento; a prova é a consulta.

## Testes

- `tests/infinitepay-homologation-admin.test.ts`: 24 testes, sem rede e sem banco. A rodada final acrescentou: envio armado sem resultado exigindo confirmação imediata; token obrigatório, de uso único e com prazo; corpo limitado pelos bytes reais (com e sem `Content-Length`, `Content-Length` mentiroso, em partes); e o ciclo de vida do canal e da trava entre abas.
  - **Regressão de cada achado:**
    - **A1:** nomes herdados e valores inesperados recusados antes de qualquer efeito, com o protótipo intacto.
    - **A2:** atributos dos cookies e pior caso dentro do teto.
    - **A3:** `maxDuration` 30 nas rotas reais.
    - **M1:** a InfinitePay processa e a resposta não chega; a resposta se perde a caminho do navegador; recusa certa x inconclusiva; validade acabando; descarte; limite de envios.
    - **M2:** duas instâncias e mesma instância.
    - **M3:** estado adulterado, de outra sessão, perdido ou vencido, e reinício.
    - **M4/M5:** retorno sem parâmetros na URL, sem identificadores nos logs, e inconsistente.
    - **B3:** régua executada de ponta a ponta.
    - **B4:** respostas sanitizadas.
  - **Rotas reais:** importadas e executadas com a variável ausente (404).
- `tests/instructor-app.test.ts` volta a ser o da `main`: as rotas não estão mais em `/api/admin`.
- **Visual** (ambiente isolado `homologation:coupons`, chave e handle fictícias, sem nenhum envio à InfinitePay):
  - estado inconsistente e reinício pela tela;
  - pedido preparado;
  - resultado desconhecido com reenvio e descarte travados até confirmar (rodada anterior; o critério de 1 min foi substituído pelo envio armado);
  - envio sem confirmação recusado pelo servidor;
  - descarte;
  - sem sessão (o middleware redireciona e a página mostra "sessão expirada");
  - celular sem rolagem horizontal.

## Ativação e emergência (cada passo com autorização própria)

1. Revisão técnica aprovada.
2. Merge autorizado separadamente (squash).
3. Deploy com a homologação **desligada**. Esse deploy também leva a chave ao servidor.
4. Verificar a operação atual:
   - CI da `main`;
   - site, agenda e formulário;
   - logs sem erros;
   - a página `/admin/homologacao-infinitepay` dá "não encontrada".
5. Ativação temporária, com autorização específica: criar `INFINITEPAY_HOMOLOGATION_ENABLED=true` **só em Production** e fazer **Redeploy do mesmo deployment** (mesmo commit; a variável só vale para deploys feitos depois dela).
6. Verificar a configuração sem expor a chave: a página abre **sem** o aviso "Homologação sem configuração no servidor". Isso prova que chave e handle existem, não que a chave é válida.
7. **T1:** prova de fato a comunicação e a chave. 401/403 = chave ou handle errada.
8. Demais testes, cada um com a sua autorização: T2, T2b, T5, depois T3 e T6, depois T4 e por fim T7.
9. Desativar: remover a variável e fazer Redeploy.
10. Verificar que desligou: a página e as rotas voltam a responder "não encontrada".
11. Remover o código num PR posterior.

**Emergência (parar antes do fim):**
1. **Mais rápido: Instant Rollback** na Vercel (Deployments → deployment anterior → Instant Rollback) para o deployment de **antes** da ativação. As variáveis ficam congeladas em cada deployment, então o anterior volta com a homologação desligada, em segundos.
   - No plano Hobby, o Instant Rollback só volta ao deployment de Production imediatamente anterior. Por isso a ativação deve ser um Redeploy logo depois do deployment desligado.
2. Alternativa: remover a variável e fazer Redeploy (cerca de 1–2 min).
3. **Revogar a API Key não é ação automática de emergência.** Só com autorização separada e depois de confirmar que nada mais depende da chave (hoje o checkout não a usa, porque `INFINITEPAY_LINK_OPTIONS` está desligada).

**Desligar a página não invalida links já emitidos.** Cada link de teste continua pagável até a validade (T1 e T3 até 60 min). Um pagamento que chegue depois disso aparece em Suas vendas e é estornado pelo app.

## Riscos residuais aceitos para esta ferramenta temporária

1. **Concorrência entre instâncias da Vercel:** duas instâncias ao mesmo tempo podem enviar o mesmo pedido (mesmos bytes) duas vezes. O mesmo vale para repetir um token já usado em outra instância, se a resposta original se perdeu. Sem armazenamento compartilhado, não há garantia global.
2. **Idempotência depende da InfinitePay:** bytes idênticos não garantem o mesmo link; o T2 mede isso.
3. **Identificadores na URL de retorno:** a URL completa, com o comprovante, aparece uma vez no histórico do navegador e talvez nos registros da Vercel. A aplicação não a grava nem a registra.
4. **Exclusão completa dos cookies não é detectável:** sem estado no servidor, é indistinguível do começo. A página manda conferir Suas vendas.
5. **Limites de chamadas não são globais:** valem por navegador e por instância.
6. **Links já emitidos continuam válidos depois de desligar a página:** até 60 min; pagamentos tardios aparecem em Suas vendas e são estornados pelo app.
7. **Código temporário em Production** enquanto a homologação durar: desligado por padrão, só ADMIN, sem banco, com remoção prevista.
