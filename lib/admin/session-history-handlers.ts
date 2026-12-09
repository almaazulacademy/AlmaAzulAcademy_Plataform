/**
 * Histórico de Experiências — F3: o que cada rota de escrita faz, sem o Next.
 *
 * As rotas em `app/api/admin/session-history/**` só cuidam de origem e sessão
 * (`isSameOriginRequest`, `authorizeAdminApi`) e chamam estas funções com o ator
 * da sessão do servidor. Aqui ficam, nesta ordem:
 *
 * 1. as flags — desligadas, 404, como se a rota não existisse;
 * 2. o papel — só ADMIN escreve (OPERATOR recebe 403); o banco confere de novo;
 * 3. o identificador e o corpo — só as chaves do contrato; um `actorId` ou
 *    qualquer chave a mais no corpo é recusado (a identidade nunca vem do
 *    navegador);
 * 4. a RPC da F1, com o controle de revisão dela;
 * 5. em conflito, o estado atual da turma (sem nenhum dado de cliente), para a
 *    tela mostrar o que mudou e pedir nova confirmação.
 *
 * Nenhuma resposta traz nome ou telefone de cliente, e nada aqui escreve log.
 */

import {
  canWriteSessionHistory,
  isSessionHistoryDetailEnabled,
  isSessionHistoryWriteEnabled,
} from "./session-history.ts";
import {
  historyMutationError,
  historyWriteState,
  isHistorySessionId,
  parseInstructorsSetBody,
  parseNotesBody,
  parseOutcomeBody,
  type HistoryWriteState,
} from "./session-history-detail.ts";
import {
  fetchEligibleInstructors,
  fetchSessionHistoryDetail,
  recordSessionOutcome,
  setSessionInstructors,
  updateSessionNotes,
  type HistoryRpc,
} from "./session-history-data.ts";

export type HistoryHandlerDeps = {
  rpc: HistoryRpc;
  /** Da sessão autenticada no servidor — nunca do corpo ou da URL. */
  actor: { userId: string; role: string };
  env?: Record<string, string | undefined>;
};

export type HandlerResult = { status: number; body: Record<string, unknown> };

const NOT_AVAILABLE: HandlerResult = { status: 404, body: { message: "Recurso não disponível." } };
const FORBIDDEN: HandlerResult = { status: 403, body: { message: "Seu perfil não tem permissão para esta função." } };
const INVALID_SESSION: HandlerResult = { status: 400, body: { message: "Turma inválida." } };

/**
 * Portas de uma escrita. `surface` = de onde ela vem:
 * - `list`: edição rápida de instrutores — exige a flag principal e a de escrita;
 * - `detail`: escritas da página de detalhe — exigem também a do detalhamento.
 */
export function historyWriteGate(surface: "list" | "detail", deps: Pick<HistoryHandlerDeps, "actor" | "env">): HandlerResult | null {
  const env = deps.env ?? process.env;
  if (!isSessionHistoryWriteEnabled(env)) return NOT_AVAILABLE;
  if (surface === "detail" && !isSessionHistoryDetailEnabled(env)) return NOT_AVAILABLE;
  if (!canWriteSessionHistory(deps.actor.role)) return FORBIDDEN;
  return null;
}

function failure(error: unknown, state?: HistoryWriteState | null): HandlerResult {
  const mapped = historyMutationError(error);
  return { status: mapped.status, body: { message: mapped.message, code: mapped.code, ...(state ? { state } : {}) } };
}

async function currentState(deps: HistoryHandlerDeps, sessionId: string) {
  try {
    return historyWriteState(await fetchSessionHistoryDetail(deps.rpc, deps.actor.userId, sessionId));
  } catch {
    return null;
  }
}

async function onFailure(deps: HistoryHandlerDeps, sessionId: string, error: unknown) {
  const mapped = historyMutationError(error);
  // Conflito: devolve o estado atual para a tela revisar antes de tentar de novo.
  const state = mapped.status === 409 ? await currentState(deps, sessionId) : null;
  return failure(error, state);
}

export async function handleEligibleInstructors(deps: HistoryHandlerDeps): Promise<HandlerResult> {
  const gate = historyWriteGate("list", deps);
  if (gate) return gate;
  try {
    return { status: 200, body: { instructors: await fetchEligibleInstructors(deps.rpc, deps.actor.userId) } };
  } catch (error) {
    return failure(error);
  }
}

/** Estado atual (revisões, instrutores ativos, números) — para conferir antes de editar. */
export async function handleWriteState(deps: HistoryHandlerDeps, sessionId: string): Promise<HandlerResult> {
  const gate = historyWriteGate("list", deps);
  if (gate) return gate;
  if (!isHistorySessionId(sessionId)) return INVALID_SESSION;
  try {
    return { status: 200, body: { state: historyWriteState(await fetchSessionHistoryDetail(deps.rpc, deps.actor.userId, sessionId)) } };
  } catch (error) {
    return failure(error);
  }
}

export async function handleInstructorsSet(deps: HistoryHandlerDeps, sessionId: string, rawBody: unknown): Promise<HandlerResult> {
  const gate = historyWriteGate("list", deps);
  if (gate) return gate;
  if (!isHistorySessionId(sessionId)) return INVALID_SESSION;
  const body = parseInstructorsSetBody(rawBody);
  if (!body.ok) return { status: 400, body: { message: body.message } };
  try {
    const result = await setSessionInstructors(deps.rpc, deps.actor.userId, sessionId, body.value);
    return { status: 200, body: { ...result } };
  } catch (error) {
    return onFailure(deps, sessionId, error);
  }
}

export async function handleOutcomeRecord(deps: HistoryHandlerDeps, sessionId: string, rawBody: unknown): Promise<HandlerResult> {
  const gate = historyWriteGate("detail", deps);
  if (gate) return gate;
  if (!isHistorySessionId(sessionId)) return INVALID_SESSION;
  const body = parseOutcomeBody(rawBody);
  if (!body.ok) return { status: 400, body: { message: body.message } };
  try {
    const result = await recordSessionOutcome(deps.rpc, deps.actor.userId, sessionId, body.value);
    return { status: 200, body: { ...result } };
  } catch (error) {
    return onFailure(deps, sessionId, error);
  }
}

export async function handleNotesUpdate(deps: HistoryHandlerDeps, sessionId: string, rawBody: unknown): Promise<HandlerResult> {
  const gate = historyWriteGate("detail", deps);
  if (gate) return gate;
  if (!isHistorySessionId(sessionId)) return INVALID_SESSION;
  const body = parseNotesBody(rawBody);
  if (!body.ok) return { status: 400, body: { message: body.message } };
  try {
    const result = await updateSessionNotes(deps.rpc, deps.actor.userId, sessionId, body.value);
    return { status: 200, body: { ...result } };
  } catch (error) {
    return onFailure(deps, sessionId, error);
  }
}
