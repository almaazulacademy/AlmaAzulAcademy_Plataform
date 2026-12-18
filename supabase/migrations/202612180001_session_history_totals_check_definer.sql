-- Histórico de Experiências — conferência de totais da fotografia como SECURITY DEFINER.
--
-- Defeito (produção, 18/12/2026): a validação de uma turma falhava sempre com
-- "permission denied for table session_operational_snapshots" (403 do PostgREST,
-- 500 no painel). Os gatilhos de totais são DEFERRABLE INITIALLY DEFERRED: rodam
-- no COMMIT, fora da RPC SECURITY DEFINER, com o papel de quem abriu a transação
-- — o service_role do PostgREST —, que por desenho (F1) não tem acesso direto às
-- tabelas do histórico. Nada era gravado (a transação inteira volta).
--
-- Os testes não pegaram porque o motor local (PGlite) e o PostgreSQL do CI
-- executam o gatilho adiado com o papel que enfileirou o evento (o dono da RPC);
-- a produção (PostgreSQL 17.6) usa o papel corrente no COMMIT.
--
-- Correção pontual: a função do gatilho passa a rodar como o dono (mesma conferência,
-- mesma regra, mesmo search_path fixo). Nenhum privilégio de tabela é concedido ao
-- service_role, nenhuma regra é afrouxada e nenhum dado é alterado. A função só é
-- alcançável pelos dois gatilhos (retorna trigger; não pode ser chamada direto).

begin;

alter function public.session_operational_snapshot_totals_check() security definer;
alter function public.session_operational_snapshot_totals_check() set search_path = public, pg_temp;
revoke all on function public.session_operational_snapshot_totals_check() from public, anon, authenticated, service_role;

commit;
