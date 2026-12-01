# Cupons — homologação do painel (fase 3)

[Cupons de desconto](discount-coupons.md)

## Ambiente: isolado, na máquina de quem testa

```bash
pnpm homologation:coupons
```

`scripts/homologation/coupons-local.ts` sobe um Postgres em memória (PGlite) com **todas as migrations do repositório**, um emulador mínimo da API do Supabase em `127.0.0.1:54399` e o site em `http://localhost:3217/login`, com `COUPONS_ADMIN_ENABLED=true` só naquele processo. Nada fala com produção: chaves fictícias, integrações sem configuração, dados que somem ao encerrar. Recusa iniciar se houver arquivo `.env`.

As contas fictícias (`admin@`, `operador@` e `instrutor@teste.local`) e a senha ficam no próprio script. `--producao` usa o build de produção (feito antes, com as mesmas variáveis fictícias); `--painel-desligado` confere a variável desligada.

| Opção avaliada | Decisão |
| --- | --- |
| Postgres em memória + emulador local | **Escolhida**: custo zero, sem conta, sem dado real, mesmas migrations e RPCs, permissões por papel |
| Projeto Supabase separado | Fica para a fase 4, se for preciso um endereço público (webhook da InfinitePay). Nunca copiar clientes |
| Postgres local instalado | Sem ganho sobre o CI, que já roda a concorrência em Postgres real |
| Preview com a service role de produção | **Descartada**: gravaria no banco real |

**O que o emulador não prova:** latência e tempo limite do Supabase, cache de funções do PostgREST, login real e RLS do painel da Supabase. A conferência disso é o acesso somente leitura depois de ligar a variável. Disputa real por lock é coberta no CI, em `tests/discount-coupons-concurrency.test.ts`.

## Resultado (01/12/2026)

Verificações funcionais por HTTP contra o build de produção: criação (válidas e recusas), aplicabilidade por base e evento, edição antes e depois do uso, versão velha, disputa de edições, ativar e desativar com histórico preservado, limite, excesso por pagamento tardio, receita, desconto e pendente conferidos com conta independente, paginação e filtro, liberação auditada, falhas do banco, OPERATOR, INSTRUTOR, sem sessão e origem externa.

Telas vistas em 320, 360, 375, 414, 768, 820, 1024, 1180, 1280, 1366 e 1440 px, sem corte nem rolagem horizontal.

| Problema encontrado | Correção |
| --- | --- |
| Duas edições quase simultâneas: a segunda apagava o limite gravado pela primeira, com "atualizado" para as duas | Versão conferida no banco com o cupom travado (`202612010001`) |
| Experiências de mesmo nome em bases diferentes, indistinguíveis no formulário e no detalhe | Agrupadas por base; base ao lado do título no detalhe |
| Erros de preenchimento fora da tela, sem destaque, e que não sumiam ao corrigir | Foco e rolagem até o primeiro campo, borda vermelha, erro some ao digitar |
| Caixas de experiências estouravam a largura no celular | Largura contida |
| Cupom em excesso: texto dizia que o limite não podia ficar no valor em que já estava | Texto e mínimo corrigidos |
| Histórico de 4.700 px com as linhas que pedem ação no meio | Páginas de 20 e filtro por estado |
| `lock timeout` aparecia como falha de conexão | Mensagem própria: nada foi alterado |
| Lista com ações empilhadas e sete indicadores espremidos | Tabela e grade reorganizadas |
| Em telas baixas, "Cupons de desconto" ficava fora da parte visível do menu | O menu rola até a página atual |

## Antes de ligar em produção (cada passo com autorização)

1. Merge do PR da fase 3 (a variável continua ausente).
2. `202612010001_coupon_update_guard.sql`, com preflight e postcheck.
3. `COUPONS_ADMIN_ENABLED=true` só em Production. `COUPONS_CHECKOUT_ENABLED` continua ausente e o mínimo, nulo: nenhum cupom é aplicado.
4. Conferência somente leitura: menu, lista vazia e formulário, sem criar cupom.
