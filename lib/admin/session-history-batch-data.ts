/**
 * Histórico de Experiências — F4-A: leituras e a escrita da validação em lote.
 *
 * Só no servidor. Reaproveita a listagem (`admin_session_history_list`) e a RPC
 * de lote da F1 (`admin_session_outcome_batch`): nenhuma tabela do histórico é
 * lida ou escrita direto. Das reservas canceladas só se lê o id da turma, para
 * contar — nenhum dado de cliente.
 */

import type { HistoryRow } from "./session-history.ts";
import { HistoryRpcError } from "./session-history-detail.ts";
import { fetchSessionHistoryPage, type HistoryRpc } from "./session-history-data.ts";
import { readBatchPreview, readBatchProblems, type BatchApplyItem, type BatchPreviewItem, type BatchProblem } from "./session-history-batch.ts";

const LIST_LIMIT = 100;
/** Teto de turmas lidas por visita à tela; acima dele, a tela pede um período. */
export const BATCH_SCAN_LIMIT = 2000;

/** Todas as turmas encerradas do recorte (não só uma página), para separar os grupos. */
export async function fetchBatchRows(rpc: HistoryRpc, actorUserId: string, filters: Record<string, string | boolean>): Promise<{ rows: HistoryRow[]; truncated: boolean }> {
  const read = (offset: number) => fetchSessionHistoryPage(rpc, actorUserId, { filters, limit: LIST_LIMIT, offset });
  const first = await read(0);
  const offsets: number[] = [];
  for (let offset = LIST_LIMIT; offset < Math.min(first.total, BATCH_SCAN_LIMIT); offset += LIST_LIMIT) offsets.push(offset);
  const rest = await Promise.all(offsets.map(read));
  return { rows: [first, ...rest].flatMap((page) => page.rows), truncated: first.total > BATCH_SCAN_LIMIT };
}

type ReadResult = { data: unknown; error: { message: string } | null };
export type CancelledReader = {
  from(table: "reservations"): {
    select(columns: "session_id"): {
      eq(column: "status", value: "CANCELLED"): { in(column: "session_id", values: string[]): PromiseLike<ReadResult> };
    };
  };
};

/** Limite de linhas por resposta do PostgREST no Supabase. */
const MAX_ROWS = 1000;

/** Reservas canceladas por turma. Se não der para contar, falha: o aviso nunca some em silêncio. */
export async function fetchCancelledCounts(client: CancelledReader, sessionIds: string[]): Promise<Map<string, number>> {
  const result = await client.from("reservations").select("session_id").eq("status", "CANCELLED").in("session_id", sessionIds);
  if (result.error || !Array.isArray(result.data) || result.data.length >= MAX_ROWS) throw new HistoryRpcError("HISTORY_BATCH_CANCELLED_UNAVAILABLE");
  const counts = new Map<string, number>();
  for (const row of result.data as { session_id: string }[]) counts.set(row.session_id, (counts.get(row.session_id) ?? 0) + 1);
  return counts;
}

async function callBatch(rpc: HistoryRpc, actorUserId: string, items: Record<string, unknown>[], dryRun: boolean) {
  const result = await rpc("admin_session_outcome_batch", { p_actor_id: actorUserId, p_items: items, p_dry_run: dryRun });
  if (result.error) {
    const details = (result.error as { details?: unknown }).details;
    throw new HistoryRpcError(result.error.message, typeof details === "string" ? details : null);
  }
  return result.data;
}

export async function previewBatch(rpc: HistoryRpc, actorUserId: string, sessionIds: string[], cancelled: ReadonlyMap<string, number>): Promise<BatchPreviewItem[]> {
  return readBatchPreview(await callBatch(rpc, actorUserId, sessionIds.map((sessionId) => ({ sessionId })), true), sessionIds, cancelled);
}

/** Só primeira validação: a revisão esperada é sempre 0, decidida aqui e não no navegador. */
const rpcItems = (items: BatchApplyItem[]) => items.map((item) => ({ ...item, expectedRevision: 0 }));

/** Ensaio com a escolha e a impressão digital exatas do que será gravado. */
export async function checkBatch(rpc: HistoryRpc, actorUserId: string, items: BatchApplyItem[]): Promise<{ items: BatchPreviewItem[]; problems: BatchProblem[] }> {
  const data = await callBatch(rpc, actorUserId, rpcItems(items), true);
  return {
    items: readBatchPreview(data, items.map((item) => item.sessionId), new Map()),
    problems: readBatchProblems((data as { problems?: unknown }).problems),
  };
}

export type BatchApplied = { batchId: string; saved: number };

export async function applyBatch(rpc: HistoryRpc, actorUserId: string, items: BatchApplyItem[]): Promise<BatchApplied> {
  const data = await callBatch(rpc, actorUserId, rpcItems(items), false) as { dryRun?: unknown; batchId?: unknown; items?: unknown } | null;
  if (!data || data.dryRun !== false || typeof data.batchId !== "string" || !Array.isArray(data.items) || data.items.length !== items.length) {
    throw new HistoryRpcError("HISTORY_WRITE_RESPONSE_INVALID");
  }
  return { batchId: data.batchId, saved: data.items.length };
}
