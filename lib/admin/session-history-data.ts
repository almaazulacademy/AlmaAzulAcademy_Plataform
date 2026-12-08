/**
 * Histórico de Experiências: as leituras do painel no Supabase (F2).
 *
 * Só leitura. A listagem vai por `admin_session_history_list`, uma RPC
 * `security definer` e `stable` da F1 que confere de novo, no banco, se o ator
 * é ADMIN ou OPERATOR ativo, não toma trava, não abre transação de escrita e
 * não chama `expire_pre_reservations`. As quatro tabelas do histórico nunca são
 * lidas direto (nem poderiam: RLS sem policy).
 *
 * O ator vem sempre da sessão autenticada no servidor (`requireAdmin`), nunca
 * do navegador. A service role fica aqui, no servidor.
 */

import {
  parseHistoryInstructorOptions,
  parseHistoryPage,
  type HistoryInstructorOption,
  type HistoryPage,
} from "./session-history.ts";

type RpcResult = { data: unknown; error: { message: string; code?: string } | null };
export type HistoryRpc = (name: string, args: Record<string, unknown>) => PromiseLike<RpcResult>;

export type HistoryQuery = { filters: Record<string, string | boolean>; limit: number; offset: number };

/** Uma página do histórico com os KPIs do recorte inteiro. Lança se o banco recusar ou responder fora do contrato. */
export async function fetchSessionHistoryPage(rpc: HistoryRpc, actorUserId: string, query: HistoryQuery): Promise<HistoryPage> {
  const result = await rpc("admin_session_history_list", {
    p_actor_id: actorUserId,
    p_filters: query.filters,
    p_limit: query.limit,
    p_offset: query.offset,
  });
  if (result.error) throw new Error(result.error.message);
  return parseHistoryPage(result.data, { limit: query.limit, offset: query.offset });
}

/** Recorte do cliente Supabase usado aqui: só a leitura de `admin_users`. */
export type AdminUsersReader = {
  from(table: "admin_users"): {
    select(columns: "user_id, display_name, role, is_active"): {
      in(column: "role", values: string[]): PromiseLike<RpcResult>;
    };
  };
};

/**
 * Opções do filtro de instrutor. A RPC de elegíveis da F1 é só do ADMIN e o
 * OPERATOR também filtra, então a fonte é `admin_users` lida no servidor, só
 * com id, nome, papel e status — a mesma tabela que a autenticação já lê.
 */
export async function fetchHistoryInstructorOptions(client: AdminUsersReader): Promise<HistoryInstructorOption[]> {
  const result = await client.from("admin_users").select("user_id, display_name, role, is_active").in("role", ["ADMIN", "INSTRUCTOR"]);
  if (result.error) throw new Error(result.error.message);
  return parseHistoryInstructorOptions(result.data);
}
