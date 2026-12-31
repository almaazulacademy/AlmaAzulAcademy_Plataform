/**
 * Histórico de Experiências — F4-B: o que as rotas da recuperação fazem, sem o Next.
 *
 * Ordem: flags (404) → só ADMIN (403; o banco confere de novo) → corpo → estado
 * atual → regras → gravação. A revisão conferida vai até a gravação: se alguém
 * vincular um instrutor no meio, a RPC recusa o lote inteiro.
 */

import { parseBatchPreviewBody } from "./session-history-batch.ts";
import { fetchEligibleInstructors } from "./session-history-data.ts";
import { HistoryRpcError } from "./session-history-detail.ts";
import type { HandlerResult, HistoryHandlerDeps } from "./session-history-handlers.ts";
import { canWriteSessionHistory, type HistoryInstructorOption } from "./session-history.ts";
import { applyRecovery, checkinOrigin, previewRecovery, type RecoveryOrigin } from "./session-history-recovery-data.ts";
import {
  RECOVERY_BLOCK_TEXT,
  RECOVERY_CHANGED,
  RECOVERY_REJECTED_MESSAGE,
  isInstructorRecoveryEnabled,
  parseRecoveryApplyBody,
  readRecoveryProblems,
  recoveryLimit,
  recoveryMutationError,
  type CheckinMap,
  type RecoveryApplyItem,
  type RecoveryPreviewItem,
  type RecoveryProblem,
} from "./session-history-recovery.ts";

export type RecoveryHandlerDeps = HistoryHandlerDeps & {
  /** Sem ids = de todas as turmas. */
  checkins: (sessionIds?: string[]) => Promise<CheckinMap>;
  staff: () => Promise<HistoryInstructorOption[]>;
};

function gateOf(deps: RecoveryHandlerDeps): HandlerResult | null {
  if (!isInstructorRecoveryEnabled(deps.env ?? process.env)) return { status: 404, body: { message: "Recurso não disponível." } };
  if (!canWriteSessionHistory(deps.actor.role)) return { status: 403, body: { message: "Seu perfil não tem permissão para esta função." } };
  return null;
}

const rejected = (problems: RecoveryProblem[]): HandlerResult => ({ status: 409, body: { code: "BATCH_REJECTED", message: RECOVERY_REJECTED_MESSAGE, problems } });

export function recoveryFailure(error: unknown): HandlerResult {
  const mapped = recoveryMutationError(error);
  if (mapped.code === "BATCH_REJECTED") return rejected(readRecoveryProblems(error instanceof HistoryRpcError ? error.details : null));
  return { status: mapped.status, body: { message: mapped.message, code: mapped.code } };
}

/** Evidências, sugestão e quem pode ser vinculado. Não grava. */
export async function handleRecoveryPreview(deps: RecoveryHandlerDeps, rawBody: unknown): Promise<HandlerResult> {
  const gate = gateOf(deps);
  if (gate) return gate;
  const body = parseBatchPreviewBody(rawBody, recoveryLimit(deps.env ?? process.env));
  if (!body.ok) return { status: 400, body: { message: body.message } };
  try {
    const eligible = await fetchEligibleInstructors(deps.rpc, deps.actor.userId);
    const [checkins, staff] = await Promise.all([deps.checkins(body.value), deps.staff()]);
    return { status: 200, body: { items: await previewRecovery(deps.rpc, deps.actor.userId, body.value.map((sessionId) => ({ sessionId })), checkins, staff), eligible } };
  } catch (error) {
    return recoveryFailure(error);
  }
}

/** Grava os vínculos confirmados, tudo ou nada. */
export async function handleRecoveryApply(deps: RecoveryHandlerDeps, rawBody: unknown): Promise<HandlerResult> {
  const gate = gateOf(deps);
  if (gate) return gate;
  const body = parseRecoveryApplyBody(rawBody, recoveryLimit(deps.env ?? process.env));
  if (!body.ok) return { status: 400, body: { message: body.message } };
  try {
    const [checkins, staff] = await Promise.all([deps.checkins(body.value.map((item) => item.sessionId)), deps.staff()]);
    const current = await previewRecovery(deps.rpc, deps.actor.userId, body.value, checkins, staff);
    return await saveRecovery(deps, body.value, current, checkinOrigin(checkins, staff));
  } catch (error) {
    return recoveryFailure(error);
  }
}

/** Regras finais, comuns à F4-B e à F4-C: vínculo existente ou revisão mudada recusa o lote inteiro. */
export async function saveRecovery(deps: RecoveryHandlerDeps, items: RecoveryApplyItem[], current: Pick<RecoveryPreviewItem, "sessionId" | "conflict" | "block">[], origin: RecoveryOrigin): Promise<HandlerResult> {
  const changed = current.filter((item) => item.conflict || item.block === "ALREADY_LINKED");
  if (changed.length > 0) {
    return rejected(changed.map((item) => ({ sessionId: item.sessionId, message: item.block === "ALREADY_LINKED" ? RECOVERY_BLOCK_TEXT.ALREADY_LINKED : RECOVERY_CHANGED })));
  }
  const refused = current.flatMap((item) => (item.block ? [{ sessionId: item.sessionId, message: RECOVERY_BLOCK_TEXT[item.block] }] : []));
  if (refused.length > 0) return { status: 422, body: { code: "BATCH_NOT_ALLOWED", message: "Nada foi gravado: há experiências que não podem entrar nesta recuperação.", problems: refused } };
  return { status: 200, body: { ...await applyRecovery(deps.rpc, deps.actor.userId, items, origin) } };
}
