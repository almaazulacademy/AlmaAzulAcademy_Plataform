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
import {
  HistoryRpcError,
  parseEligibleInstructors,
  parseHistoryDetail,
  type EligibleInstructor,
  type HistoryDetail,
  type InstructorsSetBody,
  type NotesBody,
  type OutcomeBody,
} from "./session-history-detail.ts";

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

// --- F3: detalhe e escritas ----------------------------------------------------------

type RpcFailure = { message: string; code?: string; details?: string | null };

async function call(rpc: HistoryRpc, name: string, args: Record<string, unknown>) {
  const result = await rpc(name, args);
  if (result.error) {
    const failure = result.error as RpcFailure;
    throw new HistoryRpcError(failure.message, typeof failure.details === "string" ? failure.details : null);
  }
  return result.data;
}

/**
 * Detalhe da turma (`admin_session_history_detail`, ADMIN e OPERATOR). Traz o
 * nome e o telefone dos titulares: só para a página de detalhe, nunca para a
 * listagem, logs ou cache compartilhado.
 */
export async function fetchSessionHistoryDetail(rpc: HistoryRpc, actorUserId: string, sessionId: string): Promise<HistoryDetail> {
  return parseHistoryDetail(await call(rpc, "admin_session_history_detail", { p_actor_id: actorUserId, p_session_id: sessionId }));
}

/** Instrutores que podem ser vinculados (ADMIN e INSTRUCTOR ativos; a RPC é só do ADMIN). */
export async function fetchEligibleInstructors(rpc: HistoryRpc, actorUserId: string, search: string | null = null): Promise<EligibleInstructor[]> {
  return parseEligibleInstructors(await call(rpc, "admin_session_history_eligible_instructors", { p_actor_id: actorUserId, p_search: search }));
}

export type InstructorsSetResult = { revision: number; changed: boolean };

export async function setSessionInstructors(rpc: HistoryRpc, actorUserId: string, sessionId: string, body: InstructorsSetBody): Promise<InstructorsSetResult> {
  const data = await call(rpc, "admin_session_instructors_set", {
    p_actor_id: actorUserId,
    p_session_id: sessionId,
    p_expected_revision: body.expectedRevision,
    p_instructors: body.instructors,
    p_reason: body.reason,
  }) as { revision?: unknown; changed?: unknown } | null;
  if (!data || typeof data.revision !== "number" || typeof data.changed !== "boolean") throw new HistoryRpcError("HISTORY_WRITE_RESPONSE_INVALID");
  return { revision: data.revision, changed: data.changed };
}

export type OutcomeRecordResult = { version: number; revision: number };

export async function recordSessionOutcome(rpc: HistoryRpc, actorUserId: string, sessionId: string, body: OutcomeBody): Promise<OutcomeRecordResult> {
  const data = await call(rpc, "admin_session_outcome_record", {
    p_actor_id: actorUserId,
    p_session_id: sessionId,
    p_outcome: body.outcome,
    p_not_held_reason: body.notHeldReason,
    p_expected_revision: body.expectedRevision,
    p_expected_fingerprint: body.expectedFingerprint,
    p_revision_reason: body.revisionReason,
  }) as { version?: unknown; revision?: unknown } | null;
  if (!data || typeof data.version !== "number" || typeof data.revision !== "number") throw new HistoryRpcError("HISTORY_WRITE_RESPONSE_INVALID");
  return { version: data.version, revision: data.revision };
}

export type NotesUpdateResult = { revision: number; changed: boolean };

export async function updateSessionNotes(rpc: HistoryRpc, actorUserId: string, sessionId: string, body: NotesBody): Promise<NotesUpdateResult> {
  const data = await call(rpc, "admin_session_notes_update", {
    p_actor_id: actorUserId,
    p_session_id: sessionId,
    p_expected_revision: body.expectedRevision,
    p_notes: body.notes,
  }) as { revision?: unknown; changed?: unknown } | null;
  if (!data || typeof data.revision !== "number" || typeof data.changed !== "boolean") throw new HistoryRpcError("HISTORY_WRITE_RESPONSE_INVALID");
  return { revision: data.revision, changed: data.changed };
}
