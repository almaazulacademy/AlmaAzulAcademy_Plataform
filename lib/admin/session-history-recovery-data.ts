/**
 * Histórico de Experiências — F4-B: leituras e a escrita da recuperação de
 * instrutores. Só no servidor.
 *
 * Dos check-ins só se lê o id da turma e o id de quem registrou: nenhum dado de
 * cliente. A escrita é só a RPC de lote de instrutores da F1.
 */

import { HistoryRpcError } from "./session-history-detail.ts";
import type { HistoryRpc } from "./session-history-data.ts";
import type { HistoryInstructorOption } from "./session-history.ts";
import {
  RECOVERY_REASON,
  checkinPeople,
  instructorEvidence,
  readRecoveryPreview,
  type CheckinCount,
  type CheckinMap,
  type RecoveryApplyItem,
  type RecoveryPreviewItem,
} from "./session-history-recovery.ts";

type ReadResult = { data: unknown; error: { message: string } | null };
type Query = PromiseLike<ReadResult> & {
  eq(column: "status", value: "CONFIRMED"): Query;
  gt(column: "checked_in_count", value: 0): Query;
  in(column: "session_id", values: string[]): Query;
  order(column: "id"): Query;
  range(from: number, to: number): Query;
};
export type CheckinReader = { from(table: "reservations"): { select(columns: "session_id, checked_in_by"): Query } };

/** Limite de linhas por resposta do PostgREST no Supabase. */
const PAGE = 1000;
const MAX_PAGES = 50;

/**
 * Quem registrou a presença das reservas confirmadas, por turma. `sessionIds`
 * ausente = todas. Lê até a página vir vazia: um corte do servidor não some com evidência.
 */
export async function fetchCheckins(client: CheckinReader, sessionIds?: string[]): Promise<CheckinMap> {
  const counts = new Map<string, Map<string, number>>();
  let offset = 0;
  for (let page = 0; ; page += 1) {
    if (page >= MAX_PAGES) throw new HistoryRpcError("HISTORY_RECOVERY_CHECKINS_UNAVAILABLE");
    let query = client.from("reservations").select("session_id, checked_in_by").eq("status", "CONFIRMED").gt("checked_in_count", 0);
    if (sessionIds) query = query.in("session_id", sessionIds);
    const result = await query.order("id").range(offset, offset + PAGE - 1);
    if (result.error || !Array.isArray(result.data)) throw new HistoryRpcError("HISTORY_RECOVERY_CHECKINS_UNAVAILABLE");
    if (result.data.length === 0) break;
    for (const row of result.data as { session_id: string; checked_in_by: string | null }[]) {
      if (!row.checked_in_by) continue;
      const people = counts.get(row.session_id) ?? new Map<string, number>();
      people.set(row.checked_in_by, (people.get(row.checked_in_by) ?? 0) + 1);
      counts.set(row.session_id, people);
    }
    offset += result.data.length;
  }
  return new Map([...counts].map(([id, people]) => [id, [...people].map(([userId, checkins]): CheckinCount => ({ userId, checkins }))]));
}

async function callBatch(rpc: HistoryRpc, actorUserId: string, items: Record<string, unknown>[], dryRun: boolean) {
  const result = await rpc("admin_session_instructors_batch", { p_actor_id: actorUserId, p_items: items, p_dry_run: dryRun, p_source: "BACKFILL" });
  if (result.error) {
    const details = (result.error as { details?: unknown }).details;
    throw new HistoryRpcError(result.error.message, typeof details === "string" ? details : null);
  }
  return result.data;
}

/** Estado atual das turmas. Ensaio com a lista vazia: só leitura. */
export async function previewRecovery(
  rpc: HistoryRpc,
  actorUserId: string,
  sessions: { sessionId: string; expectedRevision?: number }[],
  checkins: CheckinMap,
  staff: HistoryInstructorOption[],
): Promise<RecoveryPreviewItem[]> {
  const items = sessions.map(({ sessionId, expectedRevision }) => ({ sessionId, instructors: [], ...(expectedRevision === undefined ? {} : { expectedRevision }) }));
  return readRecoveryPreview(await callBatch(rpc, actorUserId, items, true), sessions.map((item) => item.sessionId), checkins, staff);
}

export type RecoveryApplied = { batchId: string; saved: number };

export type RecoveryOrigin = { reason: string; evidence: (sessionId: string, userId: string) => Record<string, unknown> };

/** Origem da F4-B: quem registrou os check-ins. */
export const checkinOrigin = (checkins: CheckinMap, staff: HistoryInstructorOption[]): RecoveryOrigin => ({
  reason: RECOVERY_REASON,
  evidence: (sessionId, userId) => instructorEvidence(userId, checkinPeople(checkins.get(sessionId), staff)),
});

/** Grava os vínculos, tudo ou nada. A origem de cada um é montada no servidor, nunca no navegador. */
export async function applyRecovery(rpc: HistoryRpc, actorUserId: string, items: RecoveryApplyItem[], origin: RecoveryOrigin): Promise<RecoveryApplied> {
  const data = await callBatch(rpc, actorUserId, items.map((item) => ({
    sessionId: item.sessionId,
    expectedRevision: item.expectedRevision,
    reason: origin.reason,
    instructors: item.instructorIds.map((userId) => ({ userId, evidence: origin.evidence(item.sessionId, userId) })),
  })), false) as { dryRun?: unknown; batchId?: unknown; items?: unknown } | null;
  if (!data || data.dryRun !== false || typeof data.batchId !== "string" || !Array.isArray(data.items) || data.items.length !== items.length) {
    throw new HistoryRpcError("HISTORY_WRITE_RESPONSE_INVALID");
  }
  return { batchId: data.batchId, saved: data.items.length };
}
