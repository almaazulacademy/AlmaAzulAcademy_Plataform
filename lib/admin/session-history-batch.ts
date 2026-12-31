/**
 * Histórico de Experiências — F4-A: regras puras da validação em lote.
 *
 * Sem Next e sem Supabase, para o runner nativo do Node. O lote usa só a RPC
 * `admin_session_outcome_batch` da F1 (prévia, tudo ou nada, até 100 turmas).
 *
 * Regras do produto, conferidas de novo no servidor antes de gravar:
 *
 * - nada é validado sozinho: a sugestão só vale com a confirmação do ADMIN;
 * - com presença registrada, o lote só grava "Realizada"; sem nenhuma reserva
 *   confirmada, só "Não realizada", com motivo;
 * - reserva confirmada sem presença registrada **não entra em lote**: falta de
 *   check-in não é ausência, e cada turma é decidida na página dela;
 * - turma já validada não entra (revisão é sempre individual, com motivo).
 */

import {
  SESSION_HISTORY_PATH,
  historyHref,
  isSessionHistoryDetailEnabled,
  isSessionHistoryWriteEnabled,
  parseHistoryFilters,
  type HistoryFilterNotice,
  type HistoryFilterOptions,
  type HistoryFilters,
  type HistoryRow,
} from "./session-history.ts";
import { NOT_HELD_REASONS, historyMutationError, isHistorySessionId, type HistoryMutationError, type NotHeldReason } from "./session-history-detail.ts";

// --- Ativação -----------------------------------------------------------------

type Env = Record<string, string | undefined>;

/**
 * `SESSION_HISTORY_BATCH_ENABLED`, desligada por padrão. Exige também a
 * listagem, o detalhamento (para onde vão as validações individuais) e a escrita.
 */
export function isSessionHistoryBatchEnabled(env: Env = process.env) {
  return isSessionHistoryDetailEnabled(env) && isSessionHistoryWriteEnabled(env)
    && (env.SESSION_HISTORY_BATCH_ENABLED ?? "").trim().toLowerCase() === "true";
}

/** Limite da RPC da F1. */
export const BATCH_HARD_LIMIT = 100;
/** O primeiro lote real tem cinco turmas; só aumenta por configuração explícita. */
export const BATCH_DEFAULT_LIMIT = 5;

/** `SESSION_HISTORY_BATCH_MAX_SIZE`: de 1 a 100. Ausente ou inválida = 5. */
export const historyBatchLimit = (env: Env = process.env) => batchLimitFrom(env.SESSION_HISTORY_BATCH_MAX_SIZE);

/** Tamanho de lote vindo do ambiente (também usado pela F4-B): valor inválido nunca aumenta o limite. */
export function batchLimitFrom(setting: string | undefined) {
  const raw = (setting ?? "").trim();
  if (!/^\d{1,3}$/.test(raw)) return BATCH_DEFAULT_LIMIT;
  const value = Number(raw);
  return value >= 1 && value <= BATCH_HARD_LIMIT ? value : BATCH_DEFAULT_LIMIT;
}

// --- Grupos -------------------------------------------------------------------

export const SESSION_HISTORY_BATCH_PATH = `${SESSION_HISTORY_PATH}/validar-lote`;
export const BATCH_PAGE_SIZE = 50;

export const BATCH_GROUPS = ["WITH_PRESENCE", "WITHOUT_BOOKINGS", "WITHOUT_PRESENCE", "VALIDATED"] as const;
export type BatchGroup = (typeof BATCH_GROUPS)[number];

export const BATCH_GROUP_PARAMS: Record<string, BatchGroup> = {
  "com-presenca": "WITH_PRESENCE",
  "sem-reservas": "WITHOUT_BOOKINGS",
  "sem-presenca": "WITHOUT_PRESENCE",
  validadas: "VALIDATED",
};
const GROUP_TO_PARAM = Object.fromEntries(Object.entries(BATCH_GROUP_PARAMS).map(([key, value]) => [value, key])) as Record<BatchGroup, string>;

type LiveNumbers = { confirmedReservations: number; presentParticipants: number };

/** Grupo de uma turma encerrada ainda sem validação, só pelos números do banco. */
export function pendingGroup(live: LiveNumbers): Exclude<BatchGroup, "VALIDATED"> {
  if (live.presentParticipants > 0) return "WITH_PRESENCE";
  return live.confirmedReservations === 0 ? "WITHOUT_BOOKINGS" : "WITHOUT_PRESENCE";
}

/** null = fora da tela (cancelada no cadastro, em andamento ou agendada). */
export function batchGroupOf(row: Pick<HistoryRow, "situation" | "live">): BatchGroup | null {
  switch (row.situation) {
    case "HELD":
    case "NOT_HELD":
      return "VALIDATED";
    case "ENDED_WITH_PRESENCE":
    case "ENDED_PENDING":
      return pendingGroup(row.live);
    default:
      return null;
  }
}

export function groupBatchRows(rows: HistoryRow[]) {
  const groups: Record<BatchGroup, HistoryRow[]> = { WITH_PRESENCE: [], WITHOUT_BOOKINGS: [], WITHOUT_PRESENCE: [], VALIDATED: [] };
  const seen = new Set<string>();
  for (const row of rows) {
    const group = batchGroupOf(row);
    if (!group || seen.has(row.sessionId)) continue;
    seen.add(row.sessionId);
    groups[group].push(row);
  }
  return groups;
}

// --- Filtros da URL -------------------------------------------------------------

export type BatchFilters = { group: BatchGroup; history: HistoryFilters };

type SearchParams = Record<string, string | string[] | undefined>;

/**
 * Período, base e experiência usam as regras da listagem; a diferença é o
 * padrão: aqui, sem período na URL, vale **todo o histórico**.
 */
export function parseBatchFilters(params: SearchParams, options: Omit<HistoryFilterOptions, "instructorIds">): { filters: BatchFilters; notices: HistoryFilterNotice[] } {
  const { filters, notices } = parseHistoryFilters({
    periodo: params.periodo || "tudo",
    mes: params.mes,
    de: params.de,
    ate: params.ate,
    base: params.base,
    experiencia: params.experiencia,
    pagina: params.pagina,
  }, { ...options, instructorIds: [] });
  const raw = typeof params.grupo === "string" ? params.grupo : "";
  const group = Object.hasOwn(BATCH_GROUP_PARAMS, raw) ? BATCH_GROUP_PARAMS[raw] : "WITH_PRESENCE";
  return {
    filters: { group, history: filters },
    notices: raw && BATCH_GROUP_PARAMS[raw] !== group ? [...new Set([...notices, "INVALID_OPTION" as const])] : notices,
  };
}

/** Filtros na URL das telas de lote, em que o padrão é todo o histórico (e não 30 dias). */
export function historyToolSearch(history: HistoryFilters, page: number) {
  const search = new URLSearchParams(historyHref(history, { page }).split("?")[1] ?? "");
  if (history.period === "ALL") search.delete("periodo");
  if (history.period === "LAST_30") search.set("periodo", "30dias");
  return search;
}

/** Endereço canônico da tela (só ids e códigos). Mudar algo volta à primeira página. */
export function batchHref(filters: BatchFilters, overrides: { group?: BatchGroup; page?: number } = {}) {
  const search = historyToolSearch(filters.history, overrides.page ?? 1);
  const group = overrides.group ?? filters.group;
  if (group !== "WITH_PRESENCE") search.set("grupo", GROUP_TO_PARAM[group]);
  const result = search.toString();
  return result ? `${SESSION_HISTORY_BATCH_PATH}?${result}` : SESSION_HISTORY_BATCH_PATH;
}

// --- Corpo das requisições --------------------------------------------------------

export type BatchApplyItem = { sessionId: string; outcome: "HELD" | "NOT_HELD"; notHeldReason: NotHeldReason | null; expectedFingerprint: string };

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };
const INVALID = "Dados inválidos. Atualize a página e tente novamente.";

function objectWith(value: unknown, keys: string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return Object.keys(value).every((key) => keys.includes(key)) ? value as Record<string, unknown> : null;
}

function checkSize(size: number, limit: number): string | null {
  if (size === 0) return "Escolha pelo menos uma experiência.";
  return size > limit ? `Cada lote pode ter no máximo ${limit} ${limit === 1 ? "experiência" : "experiências"}.` : null;
}

export function parseBatchPreviewBody(value: unknown, limit: number): Parsed<string[]> {
  const body = objectWith(value, ["sessionIds"]);
  if (!body || !Array.isArray(body.sessionIds)) return { ok: false, message: INVALID };
  const size = checkSize(body.sessionIds.length, limit);
  if (size) return { ok: false, message: size };
  if (!body.sessionIds.every(isHistorySessionId)) return { ok: false, message: INVALID };
  const ids = (body.sessionIds as string[]).map((id) => id.toLowerCase());
  return new Set(ids).size === ids.length ? { ok: true, value: ids } : { ok: false, message: "A mesma experiência aparece duas vezes no lote." };
}

/** `confirmed: true` é obrigatório: sem a confirmação explícita, nada é gravado. */
export function parseBatchApplyBody(value: unknown, limit: number): Parsed<BatchApplyItem[]> {
  const body = objectWith(value, ["confirmed", "items"]);
  if (!body || !Array.isArray(body.items)) return { ok: false, message: INVALID };
  if (body.confirmed !== true) return { ok: false, message: "Confirme a conferência do lote antes de gravar." };
  const size = checkSize(body.items.length, limit);
  if (size) return { ok: false, message: size };
  const items: BatchApplyItem[] = [];
  const seen = new Set<string>();
  for (const raw of body.items) {
    const item = objectWith(raw, ["sessionId", "outcome", "notHeldReason", "expectedFingerprint"]);
    if (!item || !isHistorySessionId(item.sessionId)) return { ok: false, message: INVALID };
    if (typeof item.expectedFingerprint !== "string" || !/^[0-9a-f]{32}$/.test(item.expectedFingerprint)) return { ok: false, message: INVALID };
    const reason = item.notHeldReason ?? null;
    if (item.outcome === "NOT_HELD") {
      if (!(NOT_HELD_REASONS as readonly unknown[]).includes(reason)) return { ok: false, message: "Escolha o motivo de cada experiência não realizada." };
    } else if (item.outcome !== "HELD" || reason !== null) {
      return { ok: false, message: INVALID };
    }
    const sessionId = item.sessionId.toLowerCase();
    if (seen.has(sessionId)) return { ok: false, message: "A mesma experiência aparece duas vezes no lote." };
    seen.add(sessionId);
    items.push({ sessionId, outcome: item.outcome, notHeldReason: reason as NotHeldReason | null, expectedFingerprint: item.expectedFingerprint });
  }
  return { ok: true, value: items };
}

// --- Prévia do banco ---------------------------------------------------------------

export type BatchLive = {
  capacity: number;
  confirmedReservations: number;
  confirmedParticipants: number;
  presentParticipants: number;
  registeredAbsences: number;
  participantsWithoutInfo: number;
};

export const BATCH_BLOCK_TEXT = {
  ALREADY_VALIDATED: "Já validada. Uma mudança é feita na página da experiência, com motivo.",
  INDIVIDUAL_ONLY: "Tem reservas confirmadas sem presença registrada. Valide na página da experiência.",
  CANCELLED: "Está cancelada no cadastro. Valide na página da experiência.",
  NOT_ENDED: "Ainda não terminou.",
  NOT_FOUND: "Não foi encontrada.",
  UNAVAILABLE: "Não pode ser validada em lote agora.",
} as const;
export type BatchBlock = keyof typeof BATCH_BLOCK_TEXT;

export type BatchPreviewItem = {
  sessionId: string;
  currentOutcome: "HELD" | "NOT_HELD" | null;
  fingerprint: string | null;
  live: BatchLive | null;
  /** O que o lote pode gravar para esta turma; null quando ela não entra. */
  outcome: "HELD" | "NOT_HELD" | null;
  /** Motivo sugerido; null = o ADMIN precisa escolher. */
  suggestedReason: NotHeldReason | null;
  warnings: string[];
  block: BatchBlock | null;
};

export class BatchResponseError extends Error {
  constructor(where: string) {
    super(`HISTORY_BATCH_RESPONSE_INVALID: ${where}`);
    this.name = "BatchResponseError";
  }
}

type Json = Record<string, unknown>;
const fail = (where: string): never => { throw new BatchResponseError(where); };
const obj = (value: unknown, where: string): Json => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : fail(where));
const int = (value: unknown, where: string) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fail(where));

const plural = (n: number, one: string, many: string) => `${n.toLocaleString("pt-BR")} ${n === 1 ? one : many}`;

/** Avisos de uma turma, mostrados antes da confirmação. Só contagens. */
export function batchWarnings(live: BatchLive, evidence: { moved: number; standby: number; awaiting: number; cancelled: number }) {
  const warnings: string[] = [];
  if (evidence.moved > 0) warnings.push(`${plural(evidence.moved, "reserva transferida", "reservas transferidas")} para outra turma.`);
  if (evidence.standby > 0) warnings.push(`${plural(evidence.standby, "reserva desta turma passou", "reservas desta turma passaram")} pelo Stand-by (reagendamento).`);
  if (evidence.awaiting > 0) warnings.push(`${plural(evidence.awaiting, "reserva aguarda", "reservas aguardam")} reagendamento.`);
  if (evidence.cancelled > 0) warnings.push(`${plural(evidence.cancelled, "reserva cancelada", "reservas canceladas")}.`);
  if (live.presentParticipants > 0 && live.participantsWithoutInfo > 0) {
    warnings.push(`${plural(live.participantsWithoutInfo, "participante sem registro", "participantes sem registro")} de presença. Ficam como "sem informação", não como ausência.`);
  }
  return warnings;
}

/** Lê uma prévia do banco copiando só os campos conhecidos e aplica as regras do lote. */
export function readBatchPreview(value: unknown, ids: string[], cancelled: ReadonlyMap<string, number>): BatchPreviewItem[] {
  const root = obj(value, "prévia");
  if (root.dryRun !== true || !Array.isArray(root.items) || root.items.length !== ids.length) return fail("items");
  return root.items.map((raw, index) => {
    const item = obj(raw, `items[${index}]`);
    const sessionId = ids[index];
    if (String(item.sessionId).toLowerCase() !== sessionId) return fail(`items[${index}].sessionId`);
    const errors = Array.isArray(item.errors) ? item.errors.map(String) : fail(`items[${index}].errors`);
    if (errors.includes("SESSION_NOT_FOUND")) {
      return { sessionId, currentOutcome: null, fingerprint: null, live: null, outcome: null, suggestedReason: null, warnings: [], block: "NOT_FOUND" };
    }
    const raws = obj(item.live, `items[${index}].live`);
    const live: BatchLive = {
      capacity: int(raws.capacity, "live.capacity"),
      confirmedReservations: int(raws.confirmedReservations, "live.confirmedReservations"),
      confirmedParticipants: int(raws.confirmedParticipants, "live.confirmedParticipants"),
      presentParticipants: int(raws.presentParticipants, "live.presentParticipants"),
      registeredAbsences: int(raws.registeredAbsences, "live.registeredAbsences"),
      participantsWithoutInfo: int(raws.participantsWithoutInfo, "live.participantsWithoutInfo"),
    };
    const ev = obj(item.evidence, `items[${index}].evidence`);
    const evidence = {
      moved: int(ev.movedOutTotal, "evidence.movedOutTotal"),
      standby: int(ev.standbyFromSession, "evidence.standbyFromSession"),
      awaiting: int(ev.reservationsAwaitingReschedule, "evidence.reservationsAwaitingReschedule"),
      cancelled: cancelled.get(sessionId) ?? 0,
    };
    const fingerprint = /^[0-9a-f]{32}$/.test(String(item.currentFingerprint)) ? String(item.currentFingerprint) : fail("currentFingerprint");
    const currentOutcome = item.currentOutcome === "HELD" || item.currentOutcome === "NOT_HELD" ? item.currentOutcome : null;
    const group = pendingGroup(live);

    let block: BatchBlock | null = null;
    if (currentOutcome !== null || int(item.currentRevision, "currentRevision") > 0) block = "ALREADY_VALIDATED";
    else if (errors.includes("SESSION_NOT_ENDED")) block = "NOT_ENDED";
    else if (item.sessionStatus === "CANCELLED") block = "CANCELLED";
    else if (group === "WITHOUT_PRESENCE") block = "INDIVIDUAL_ONLY";
    else if (errors.length > 0) block = "UNAVAILABLE";

    const left = evidence.moved + evidence.standby + evidence.awaiting + evidence.cancelled > 0;
    return {
      sessionId,
      currentOutcome,
      fingerprint,
      live,
      outcome: block ? null : group === "WITH_PRESENCE" ? "HELD" : "NOT_HELD",
      // Sem reserva nenhuma que tenha saído, "sem participantes". Saiu alguma: pode ter sido clima ou outra causa.
      suggestedReason: !block && group === "WITHOUT_BOOKINGS" && !left ? "NO_PARTICIPANTS" : null,
      warnings: batchWarnings(live, evidence),
      block,
    };
  });
}

export type BatchProblem = { sessionId: string; message: string };

const CHANGED = "Os dados mudaram desde a conferência.";

/** O que o banco recusou, turma a turma (`problems` da prévia ou DETAIL de `BATCH_REJECTED`). */
export function readBatchProblems(value: unknown): BatchProblem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    const item = raw !== null && typeof raw === "object" ? raw as Json : {};
    if (!isHistorySessionId(item.sessionId)) return [];
    if (item.stale === true) return [{ sessionId: item.sessionId, message: CHANGED }];
    const code = Array.isArray(item.errors) ? String(item.errors[0] ?? "") : "";
    const mapped = historyMutationError(new Error(code));
    return [{ sessionId: item.sessionId, message: mapped.code === "INTERNAL" ? CHANGED : mapped.message }];
  });
}

export const BATCH_REJECTED_MESSAGE = "Nada foi gravado: pelo menos uma experiência mudou ou já foi validada. Confira a lista atualizada e confirme de novo.";

export function batchMutationError(error: unknown): HistoryMutationError {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("BATCH_REJECTED")) return { status: 409, code: "BATCH_REJECTED", message: BATCH_REJECTED_MESSAGE };
  if (/BATCH_(INVALID|EMPTY|TOO_LARGE|DUPLICATED_SESSION)/.test(message)) return { status: 400, code: "BATCH_INVALID", message: INVALID };
  return historyMutationError(error);
}

// --- Depois de gravar -----------------------------------------------------------------

/**
 * Compara a releitura com o que foi pedido. Serve para conferir o sucesso e
 * para descobrir o que houve quando a resposta se perdeu (o lote é tudo ou nada).
 */
export function batchSavedState(requested: Pick<BatchApplyItem, "sessionId" | "outcome">[], reread: Pick<BatchPreviewItem, "sessionId" | "currentOutcome">[]): "ALL" | "NONE" | "MIXED" {
  const current = new Map(reread.map((item) => [item.sessionId, item.currentOutcome]));
  if (requested.every((item) => current.get(item.sessionId) === item.outcome)) return "ALL";
  return requested.every((item) => (current.get(item.sessionId) ?? null) === null) ? "NONE" : "MIXED";
}
