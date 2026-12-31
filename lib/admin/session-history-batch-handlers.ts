/**
 * Histórico de Experiências — F4-A: o que as rotas do lote fazem, sem o Next.
 *
 * Ordem: flags (404) → só ADMIN (403; o banco confere de novo) → corpo → prévia
 * do banco → regras do lote → gravação. O ensaio e a gravação levam a mesma
 * impressão digital; se algo mudar entre os dois, a RPC recusa o lote inteiro.
 */

import { canWriteSessionHistory } from "./session-history.ts";
import { HistoryRpcError } from "./session-history-detail.ts";
import type { HandlerResult, HistoryHandlerDeps } from "./session-history-handlers.ts";
import {
  BATCH_BLOCK_TEXT,
  BATCH_REJECTED_MESSAGE,
  batchMutationError,
  historyBatchLimit,
  isSessionHistoryBatchEnabled,
  parseBatchApplyBody,
  parseBatchPreviewBody,
  readBatchProblems,
  type BatchProblem,
} from "./session-history-batch.ts";
import { applyBatch, checkBatch, previewBatch } from "./session-history-batch-data.ts";

export type BatchHandlerDeps = HistoryHandlerDeps & {
  cancelledCounts: (sessionIds: string[]) => Promise<ReadonlyMap<string, number>>;
};

export function historyBatchGate(deps: Pick<HistoryHandlerDeps, "actor" | "env">): HandlerResult | null {
  if (!isSessionHistoryBatchEnabled(deps.env ?? process.env)) return { status: 404, body: { message: "Recurso não disponível." } };
  if (!canWriteSessionHistory(deps.actor.role)) return { status: 403, body: { message: "Seu perfil não tem permissão para esta função." } };
  return null;
}

function failure(error: unknown): HandlerResult {
  const mapped = batchMutationError(error);
  return { status: mapped.status, body: { message: mapped.message, code: mapped.code } };
}

const rejected = (problems: BatchProblem[]): HandlerResult => ({ status: 409, body: { code: "BATCH_REJECTED", message: BATCH_REJECTED_MESSAGE, problems } });

function detailProblems(error: unknown): BatchProblem[] {
  if (!(error instanceof HistoryRpcError) || !error.details) return [];
  try {
    return readBatchProblems(JSON.parse(error.details));
  } catch {
    return [];
  }
}

/** Prévia das turmas escolhidas: números, avisos, sugestão e o que não pode entrar. Não grava. */
export async function handleBatchPreview(deps: BatchHandlerDeps, rawBody: unknown): Promise<HandlerResult> {
  const gate = historyBatchGate(deps);
  if (gate) return gate;
  const body = parseBatchPreviewBody(rawBody, historyBatchLimit(deps.env ?? process.env));
  if (!body.ok) return { status: 400, body: { message: body.message } };
  try {
    const cancelled = await deps.cancelledCounts(body.value);
    return { status: 200, body: { items: await previewBatch(deps.rpc, deps.actor.userId, body.value, cancelled) } };
  } catch (error) {
    return failure(error);
  }
}

/** Grava o lote confirmado, tudo ou nada. */
export async function handleBatchApply(deps: BatchHandlerDeps, rawBody: unknown): Promise<HandlerResult> {
  const gate = historyBatchGate(deps);
  if (gate) return gate;
  const body = parseBatchApplyBody(rawBody, historyBatchLimit(deps.env ?? process.env));
  if (!body.ok) return { status: 400, body: { message: body.message } };
  try {
    const check = await checkBatch(deps.rpc, deps.actor.userId, body.value);
    if (check.problems.length > 0) return rejected(check.problems);
    const refused = check.items.flatMap((item, index): BatchProblem[] => {
      if (item.block) return [{ sessionId: item.sessionId, message: BATCH_BLOCK_TEXT[item.block] }];
      return item.outcome === body.value[index].outcome ? [] : [{ sessionId: item.sessionId, message: "A situação escolhida não corresponde às reservas e à presença. Valide na página da experiência." }];
    });
    if (refused.length > 0) return { status: 422, body: { code: "BATCH_NOT_ALLOWED", message: "Nada foi gravado: há experiências que não podem ser validadas em lote.", problems: refused } };
    return { status: 200, body: { ...await applyBatch(deps.rpc, deps.actor.userId, body.value) } };
  } catch (error) {
    const result = failure(error);
    return result.body.code === "BATCH_REJECTED" ? rejected(detailProblems(error)) : result;
  }
}
