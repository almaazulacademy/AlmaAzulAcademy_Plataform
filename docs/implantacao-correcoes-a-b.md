# Implantação das Correções A e B

[Correção A](pagamento-apos-inicio-da-turma.md) · [Correção B](estornos-auditaveis.md)

Cada linha da tabela de sequência é uma autorização separada. Nada aqui liga `INFINITEPAY_LINK_OPTIONS` nem `COUPONS_CHECKOUT_ENABLED`.

## Por que o código vai antes da migration

| Combinação | O que acontece |
| --- | --- |
| Código novo + banco antigo | **Igual a hoje.** Os resultados novos (`SESSION_STARTED`, `REFUNDED`) nunca chegam. Os painéis de estorno e caixa ficam ocultos, porque a função ausente vira "não mostrar" |
| Banco novo + código antigo | **Seguro, mas confuso.** Nada confirma depois do início. Só que o código antigo não conhece `SESSION_STARTED`: trata como incerteza, o retorno mostra "estamos validando" e o webhook responde erro, o que faz a InfinitePay reenviar |

A ordem proposta, migration A → código A → migration B → código B, cairia na segunda linha. Por isso a ordem é **sempre merge (código) e depois migration**. A B também depende da A no banco: o preflight da B recusa rodar sem as funções da A.

## Sequência

| # | Passo | Production muda? | Volta atrás com |
| --- | --- | --- | --- |
| 1 | ✅ 04/12/2026: merge do #85 (squash `dfa5bb4`), CI verde, deploy `mafll8qxt` | Código publicado. Comportamento igual ao de hoje | Instant Rollback na Vercel |
| 2 | ✅ 04/12/2026 ~09:41: preflight A → migration A → postcheck A (0 falhas, impressões idênticas) | Nada confirma depois do início | `202612050001_payment_after_session_start.rollback.sql` |
| 3 | ✅ 04/12/2026: #86 mergeado (squash `d1133f4`), CI verde, deploy `nv2b602qj` | Código publicado. Painéis ainda ocultos | Instant Rollback |
| 4 | ✅ 04/12/2026: preflight B → migration B → postcheck B (0 falhas, impressões idênticas) | Painéis de estorno e caixa aparecem; estorno registrado bloqueia confirmação | `202612060001_payment_refunds.rollback.sql` |

Entre os passos, confira o painel (alertas, "Pagamentos para revisar", reservas) e os logs da Vercel. Não é preciso esperar dias. O passo 3 só depende de o 2 ter dado OK.

## Cada migration

Rode tudo no SQL Editor, num horário de pouco movimento. Guarde a saída do preflight e a do postcheck.

| Item | A (`202612050001`) | B (`202612060001`) |
| --- | --- | --- |
| Preflight | `payment_after_session_start_preflight.sql`. Confere o hash exato das 4 funções que serão trocadas e que as 2 novas não existem | `payment_refunds_preflight.sql`. Confere o hash exato das 5 funções (as da A) e que tabela, índice e funções novas não existem |
| Permissões | Postcheck: cada função nova ou trocada **não** executa para `anon` nem para `authenticated`, e executa para `service_role` | Igual, mais a tabela `payment_refunds`: RLS ligado, sem nenhum privilégio para `anon`, `authenticated` e `public`, e dois gatilhos de só acréscimo |
| Funções existentes | `ASSINATURA_DAS_OUTRAS_FUNCOES` (todas as outras funções do schema) igual antes e depois | Igual |
| Integridade | `IMPRESSAO_DAS_RESERVAS`, `_DOS_EVENTOS` e `_DAS_REFERENCIAS` iguais antes e depois. A migration não altera nenhum dado | Igual. `ESTORNOS_REGISTRADOS` = 0 |
| Retrato informativo | `HISTORICO_CONFIRMADAS_APOS_INICIO` | `PAGAS_E_CANCELADAS_OU_EXPIRADAS` |
| Bloqueios | Só `create or replace function`: troca atômica, sem trava de tabela. Transações em curso terminam com a versão antiga | Igual para as funções. A tabela é nova. `create index` em `payment_events` bloqueia **escritas** nessa tabela enquanto o índice é construído (milissegundos no volume atual). Leituras seguem |
| Envelope | `begin; set local lock_timeout = '5s'; <migration>; commit;`. Se der timeout, nada é aplicado: espere e repita | Igual |
| Repetição | A migration pode rodar duas vezes sem efeito (testado) | Igual |

### Recuperação sem perda de histórico

- **A:** o rollback devolve as 4 funções exatas de antes e remove as 2 novas. Os eventos `PAYMENT_AFTER_SESSION_START` já gravados ficam. Sem a A, uma reserva que pagou depois do início poderia ser reconciliada de novo, e com vaga seria confirmada, como hoje. Antes de reaplicar a A, confira esses casos no painel.
- **B:** o rollback devolve as 5 funções da A e remove as funções novas. **A tabela `payment_refunds`, os gatilhos e o índice ficam**, com todos os registros. Ao reaplicar a B, os registros voltam a valer, porque a migration não recria a tabela.
- **Código:** o Instant Rollback da Vercel volta ao deploy anterior. O banco novo com o código anterior é seguro (veja a tabela no início).
- **Nunca** apague linhas de `payment_events`, `payment_references` ou `payment_refunds` para "desfazer".

## Notificações: regra adotada e o que falta

| Regra | Situação |
| --- | --- |
| Confirmação legítima de última hora (antes do início) mantém o alerta interno | **Atendida pela A sem mudança.** O gatilho de confirmação continua igual, e o teste em Postgres real prova a ordem com a troca de horário |
| Pagamento depois do início gera alerta administrativo distinto, sem tratar como confirmada | **Parcial.** Hoje ele aparece em "Pagamentos para revisar" (crítico) e no contador do painel, **sem e-mail** |
| Sem e-mail de confirmação de participação para pagamento aguardando conferência | **Atendida.** O e-mail ao cliente só sai com reserva confirmada. `SESSION_STARTED` e `REFUNDED` não contam (coberto nos testes) |

### Proposta separada (PR C): e-mail interno "Pagamento após o início — não confirmado"

A fila de alertas de última hora foi feita só para reservas confirmadas, em quatro pontos:

- `enqueue_last_minute_alert` sai cedo se a reserva não está `CONFIRMED`;
- a validação antes do envio pula com `RESERVATION_NOT_CONFIRMED`;
- a coluna `origin` aceita só três valores;
- o modelo do e-mail fala em confirmação.

Estender a fila exige:

1. Uma migration com a origem nova `PAID_AFTER_START`, chave `paid-after-start/<transação>`, gravada pela própria reconciliação no mesmo instante do evento.
2. Validação própria antes do envio: pula se a reserva foi confirmada pelo painel, cancelada, ou se a transação teve estorno registrado. Assim, nada sai quando a equipe já resolveu.
3. Um modelo de e-mail distinto, com assunto que deixe claro que **não** é confirmação, e com prazo curto, porque só tem valor enquanto a equipe está no píer.
4. Os testes de duplicidade: webhook, retorno e fila repetidos geram um único alerta. Uma confirmação manual posterior gera o alerta de confirmação tardia de hoje, e são **dois e-mails de natureza diferente, de propósito**.

Isso mexe na fila que está ligada em Production. Por isso fica num PR próprio, depois de A e B estarem aplicadas e observadas.
