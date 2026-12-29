/**
 * Histórico de Experiências — F4-C: o que as rotas da recuperação pela planilha
 * fazem, sem o Next.
 *
 * Ordem: flags (404) → só ADMIN (403; o banco confere de novo) → corpo →
 * correspondência refeita aqui com os dados atuais → regras da F4-B → gravação.
 * As linhas da planilha não são guardadas: servem só à requisição.
 */

import { fetchBatchRows } from "./session-history-batch-data.ts";
import { fetchEligibleInstructors } from "./session-history-data.ts";
import { HistoryRpcError } from "./session-history-detail.ts";
import type { HandlerResult } from "./session-history-handlers.ts";
import { canWriteSessionHistory, historyRpcFilters } from "./session-history.ts";
import { previewRecovery, type RecoveryOrigin } from "./session-history-recovery-data.ts";
import { recoveryFailure, saveRecovery, type RecoveryHandlerDeps } from "./session-history-recovery-handlers.ts";
import { parseRecoveryFilters, type CheckinMap, type RecoveryBlock, type RecoveryPreviewItem } from "./session-history-recovery.ts";
import {
  SHEET_REASON,
  isInstructorSheetEnabled,
  isSheetRecoverable,
  matchSheet,
  parseSheetApplyBody,
  parseSheetMatchBody,
  parseSheetPreviewBody,
  sheetEvidence,
  sheetLimit,
  type SheetEntry,
  type SheetMatchRow,
} from "./session-history-sheet.ts";

function gateOf(deps: RecoveryHandlerDeps): HandlerResult | null {
  if (!isInstructorSheetEnabled(deps.env ?? process.env)) return { status: 404, body: { message: "Recurso não disponível." } };
  if (!canWriteSessionHistory(deps.actor.role)) return { status: 403, body: { message: "Seu perfil não tem permissão para esta função." } };
  return null;
}

/** Todas as turmas encerradas: a contagem do dia precisa delas inteiras, sem filtro. */
async function loadMatch(deps: RecoveryHandlerDeps, entries: SheetEntry[], sessionIds?: string[]) {
  const { filters } = parseRecoveryFilters({}, { bases: [], experienceIds: [], instructorIds: [] });
  const [{ rows, truncated }, checkins, staff] = await Promise.all([
    fetchBatchRows(deps.rpc, deps.actor.userId, historyRpcFilters(filters.history, null)),
    deps.checkins(sessionIds),
    deps.staff(),
  ]);
  if (truncated) throw new HistoryRpcError("HISTORY_SHEET_TOO_MANY_SESSIONS");
  return { match: matchSheet(rows, entries, checkins, staff), checkins, staff };
}

type SheetPreviewItem = Omit<RecoveryPreviewItem, "group">;

/** Vínculos e revisão vêm do banco; pessoas, sugestão e dúvidas, da planilha. */
async function previewSheet(deps: RecoveryHandlerDeps, sessions: { sessionId: string; expectedRevision?: number }[], loaded: { match: { rows: SheetMatchRow[] }; checkins: CheckinMap; staff: Awaited<ReturnType<RecoveryHandlerDeps["staff"]>> }): Promise<SheetPreviewItem[]> {
  const byId = new Map(loaded.match.rows.map((item) => [item.row.sessionId, item]));
  const current = await previewRecovery(deps.rpc, deps.actor.userId, sessions, loaded.checkins, loaded.staff);
  return current.map((item) => {
    const found = byId.get(item.sessionId);
    const block: RecoveryBlock | null = item.block === "NOT_FOUND" || item.block === "ALREADY_LINKED" ? item.block
      : found && isSheetRecoverable(found.group) ? null : "NO_SHEET_ROW";
    const { sessionId, revision, linkedIds, previouslyRemoved, conflict } = item;
    return { sessionId, revision, linkedIds, previouslyRemoved, conflict, block, people: found?.people ?? item.people, suggested: block ? [] : found!.suggested, notes: found?.notes ?? [] };
  });
}

/** Cruza a planilha com as turmas encerradas. Não grava. */
export async function handleSheetMatch(deps: RecoveryHandlerDeps, rawBody: unknown): Promise<HandlerResult> {
  const gate = gateOf(deps);
  if (gate) return gate;
  const body = parseSheetMatchBody(rawBody);
  if (!body.ok) return { status: 400, body: { message: body.message } };
  try {
    return { status: 200, body: { ...(await loadMatch(deps, body.value)).match } };
  } catch (error) {
    return recoveryFailure(error);
  }
}

/** Estado atual das escolhidas, sugestão e quem pode ser vinculado. Não grava. */
export async function handleSheetPreview(deps: RecoveryHandlerDeps, rawBody: unknown): Promise<HandlerResult> {
  const gate = gateOf(deps);
  if (gate) return gate;
  const body = parseSheetPreviewBody(rawBody, sheetLimit(deps.env ?? process.env));
  if (!body.ok) return { status: 400, body: { message: body.message } };
  const { entries, sessionIds } = body.value;
  try {
    const [eligible, loaded] = await Promise.all([fetchEligibleInstructors(deps.rpc, deps.actor.userId), loadMatch(deps, entries, sessionIds)]);
    return { status: 200, body: { items: await previewSheet(deps, sessionIds.map((sessionId) => ({ sessionId })), loaded), eligible } };
  } catch (error) {
    return recoveryFailure(error);
  }
}

/** Grava os vínculos confirmados, tudo ou nada. */
export async function handleSheetApply(deps: RecoveryHandlerDeps, rawBody: unknown): Promise<HandlerResult> {
  const gate = gateOf(deps);
  if (gate) return gate;
  const body = parseSheetApplyBody(rawBody, sheetLimit(deps.env ?? process.env));
  if (!body.ok) return { status: 400, body: { message: body.message } };
  const { entries, items } = body.value;
  try {
    const loaded = await loadMatch(deps, entries, items.map((item) => item.sessionId));
    const byId = new Map(loaded.match.rows.map((item) => [item.row.sessionId, item]));
    const origin: RecoveryOrigin = { reason: SHEET_REASON, evidence: (sessionId, userId) => sheetEvidence(userId, byId.get(sessionId)!) };
    return await saveRecovery(deps, items, await previewSheet(deps, items, loaded), origin);
  } catch (error) {
    return recoveryFailure(error);
  }
}
