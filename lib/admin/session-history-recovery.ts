/**
 * Histórico de Experiências — F4-B: regras puras da recuperação de instrutores
 * pelos registros de check-in.
 *
 * Sem Next e sem Supabase. Usa a RPC de lote de instrutores da F1
 * (`admin_session_instructors_batch`, origem `BACKFILL`). Regras do produto,
 * conferidas de novo no servidor antes de gravar:
 *
 * - nada é atribuído sozinho: a sugestão só vale com a confirmação do ADMIN;
 * - quem registrou o check-in não é necessariamente o único instrutor;
 * - administrador que fez o check-in é informação auxiliar, nunca sugestão;
 * - experiência que já tem instrutor não entra: o lote nunca altera nem remove
 *   um vínculo existente;
 * - sem evidência de check-in, fica para a F4-C.
 */

import {
  SESSION_HISTORY_PATH,
  isSessionHistoryDetailEnabled,
  isSessionHistoryWriteEnabled,
  parseHistoryFilters,
  type HistoryFilterNotice,
  type HistoryFilters,
  type HistoryInstructorOption,
  type HistoryRow,
} from "./session-history.ts";
import { batchLimitFrom, historyToolSearch } from "./session-history-batch.ts";
import { MAX_INSTRUCTORS, historyMutationError, isHistorySessionId, type HistoryMutationError } from "./session-history-detail.ts";

type Env = Record<string, string | undefined>;

/** `SESSION_HISTORY_INSTRUCTOR_RECOVERY_ENABLED`, desligada por padrão. Exige listagem, detalhe e escrita. */
export function isInstructorRecoveryEnabled(env: Env = process.env) {
  return isSessionHistoryDetailEnabled(env) && isSessionHistoryWriteEnabled(env)
    && (env.SESSION_HISTORY_INSTRUCTOR_RECOVERY_ENABLED ?? "").trim().toLowerCase() === "true";
}

/** `SESSION_HISTORY_INSTRUCTOR_RECOVERY_MAX_SIZE`: de 1 a 100. Ausente ou inválida = 5. */
export const recoveryLimit = (env: Env = process.env) => batchLimitFrom(env.SESSION_HISTORY_INSTRUCTOR_RECOVERY_MAX_SIZE);

// --- Evidência de check-in ---------------------------------------------------------

/** Quantas reservas confirmadas com presença cada pessoa registrou, por turma. */
export type CheckinCount = { userId: string; checkins: number };
export type CheckinMap = ReadonlyMap<string, CheckinCount[]>;

export type CheckinPerson = {
  userId: string;
  displayName: string;
  /** INSTRUCTOR pode ser sugerido; ADMIN é só auxiliar; OTHER (ex.: operador) não pode ser vinculado. */
  kind: "INSTRUCTOR" | "ADMIN" | "OTHER";
  selectable: boolean;
  checkins: number;
  /** Só na recuperação pela planilha (F4-C): quantidade e linhas do dia e tipo. */
  sheet?: { quantity: number; rows: number[] };
};

const KIND_ORDER = { INSTRUCTOR: 0, ADMIN: 1, OTHER: 2 };

export function checkinPeople(counts: CheckinCount[] | undefined, staff: HistoryInstructorOption[]): CheckinPerson[] {
  return (counts ?? []).map(({ userId, checkins }): CheckinPerson => {
    const person = staff.find((item) => item.userId === userId);
    return person
      ? { userId, displayName: person.displayName, kind: person.role, selectable: person.isActive, checkins }
      : { userId, displayName: "Outra pessoa da equipe", kind: "OTHER", selectable: false, checkins };
  }).sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.checkins - a.checkins || a.displayName.localeCompare(b.displayName, "pt-BR"));
}

// --- Grupos --------------------------------------------------------------------------

export const SESSION_HISTORY_RECOVERY_PATH = `${SESSION_HISTORY_PATH}/recuperar-instrutores`;
export const RECOVERY_PAGE_SIZE = 50;

export const RECOVERY_GROUP_PARAMS = {
  "um-instrutor": "ONE",
  "varios-instrutores": "MANY",
  "so-administrador": "ADMIN_ONLY",
  "sem-evidencia": "NO_EVIDENCE",
  "com-instrutor": "LINKED",
} as const;
export type RecoveryGroup = (typeof RECOVERY_GROUP_PARAMS)[keyof typeof RECOVERY_GROUP_PARAMS];
const GROUP_TO_PARAM = Object.fromEntries(Object.entries(RECOVERY_GROUP_PARAMS).map(([key, value]) => [value, key])) as Record<RecoveryGroup, string>;

/** Grupos que podem entrar em um lote. */
export const isRecoverable = (group: RecoveryGroup) => group === "ONE" || group === "MANY" || group === "ADMIN_ONLY";

export function recoveryGroupOf(linked: number, people: CheckinPerson[]): RecoveryGroup {
  if (linked > 0) return "LINKED";
  const instructors = people.filter((person) => person.kind === "INSTRUCTOR").length;
  if (instructors > 0) return instructors === 1 ? "ONE" : "MANY";
  return people.length > 0 ? "ADMIN_ONLY" : "NO_EVIDENCE";
}

/** Só com um único instrutor identificado há sugestão; nos outros casos a escolha é manual. */
export const suggestedInstructors = (group: RecoveryGroup, people: CheckinPerson[]) =>
  (group === "ONE" ? people.filter((person) => person.kind === "INSTRUCTOR" && person.selectable).map((person) => person.userId) : []);

export type RecoveryRow = { row: HistoryRow; people: CheckinPerson[]; group: RecoveryGroup };

/** Encerradas do recorte, com evidência e grupo; o filtro de instrutor vale para quem fez o check-in ou já está vinculado. */
export function recoveryRows(rows: HistoryRow[], checkins: CheckinMap, staff: HistoryInstructorOption[], instructorId = ""): RecoveryRow[] {
  const seen = new Set<string>();
  return rows.flatMap((row) => {
    if (seen.has(row.sessionId) || ["CANCELLED", "IN_PROGRESS", "SCHEDULED"].includes(row.situation)) return [];
    seen.add(row.sessionId);
    const people = checkinPeople(checkins.get(row.sessionId), staff);
    if (instructorId && !people.some((item) => item.userId === instructorId) && !row.instructors.some((item) => item.userId === instructorId)) return [];
    return [{ row, people, group: recoveryGroupOf(row.instructors.length, people) }];
  });
}

// --- Filtros da URL ---------------------------------------------------------------------

export type RecoveryFilters = { group: RecoveryGroup; history: HistoryFilters };
type SearchParams = Record<string, string | string[] | undefined>;

export function parseRecoveryFilters(
  params: SearchParams,
  options: { bases: ReadonlyArray<{ slug: string; id: string }>; experienceIds: ReadonlyArray<string>; instructorIds: ReadonlyArray<string> },
): { filters: RecoveryFilters; notices: HistoryFilterNotice[] } {
  const { periodo, mes, de, ate, base, experiencia, instrutor, pagina, grupo } = params;
  const { filters, notices } = parseHistoryFilters({ periodo: periodo || "tudo", mes, de, ate, base, experiencia, instrutor, pagina }, { ...options });
  const raw = typeof grupo === "string" ? grupo : "";
  const known = Object.hasOwn(RECOVERY_GROUP_PARAMS, raw);
  return {
    filters: { group: known ? RECOVERY_GROUP_PARAMS[raw as keyof typeof RECOVERY_GROUP_PARAMS] : "ONE", history: filters },
    notices: raw && !known ? [...new Set([...notices, "INVALID_OPTION" as const])] : notices,
  };
}

export function recoveryHref(filters: RecoveryFilters, overrides: { group?: RecoveryGroup; page?: number } = {}) {
  const search = historyToolSearch(filters.history, overrides.page ?? 1);
  const group = overrides.group ?? filters.group;
  if (group !== "ONE") search.set("grupo", GROUP_TO_PARAM[group]);
  const query = search.toString();
  return query ? `${SESSION_HISTORY_RECOVERY_PATH}?${query}` : SESSION_HISTORY_RECOVERY_PATH;
}

// --- Corpo da gravação ---------------------------------------------------------------------

export type RecoveryApplyItem = { sessionId: string; expectedRevision: number; instructorIds: string[] };
type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };
const INVALID = "Dados inválidos. Atualize a página e tente novamente.";

function exactObject(value: unknown, keys: string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return Object.keys(value).every((key) => keys.includes(key)) ? value as Record<string, unknown> : null;
}

export function parseRecoveryApplyBody(value: unknown, limit: number): Parsed<RecoveryApplyItem[]> {
  const body = exactObject(value, ["confirmed", "items"]);
  if (!body || !Array.isArray(body.items)) return { ok: false, message: INVALID };
  if (body.confirmed !== true) return { ok: false, message: "Confirme a conferência do lote antes de gravar." };
  if (body.items.length === 0) return { ok: false, message: "Escolha pelo menos uma experiência." };
  if (body.items.length > limit) return { ok: false, message: `Cada lote pode ter no máximo ${limit} ${limit === 1 ? "experiência" : "experiências"}.` };
  const items: RecoveryApplyItem[] = [];
  for (const raw of body.items) {
    const item = exactObject(raw, ["sessionId", "expectedRevision", "instructorIds"]);
    if (!item || !isHistorySessionId(item.sessionId) || !Number.isInteger(item.expectedRevision) || (item.expectedRevision as number) < 0) return { ok: false, message: INVALID };
    if (!Array.isArray(item.instructorIds) || !item.instructorIds.every(isHistorySessionId)) return { ok: false, message: INVALID };
    if (item.instructorIds.length === 0) return { ok: false, message: "Escolha pelo menos um instrutor para cada experiência." };
    if (item.instructorIds.length > MAX_INSTRUCTORS) return { ok: false, message: `Uma turma pode ter no máximo ${MAX_INSTRUCTORS} instrutores.` };
    const instructorIds = item.instructorIds.map((id) => id.toLowerCase());
    if (new Set(instructorIds).size !== instructorIds.length) return { ok: false, message: "O mesmo instrutor aparece duas vezes." };
    items.push({ sessionId: item.sessionId.toLowerCase(), expectedRevision: item.expectedRevision as number, instructorIds });
  }
  if (new Set(items.map((item) => item.sessionId)).size !== items.length) return { ok: false, message: "A mesma experiência aparece duas vezes no lote." };
  return { ok: true, value: items };
}

// --- Prévia -------------------------------------------------------------------------------------

export const RECOVERY_BLOCK_TEXT = {
  ALREADY_LINKED: "Já tem instrutor. O lote não altera vínculos existentes; use a página da experiência.",
  NO_EVIDENCE: "Não tem registro de check-in que indique o instrutor.",
  NO_SHEET_ROW: "Não tem linha correspondente na planilha.",
  NOT_FOUND: "Não foi encontrada.",
} as const;
export type RecoveryBlock = keyof typeof RECOVERY_BLOCK_TEXT;

export type RecoveryPreviewItem = {
  sessionId: string;
  revision: number;
  group: RecoveryGroup;
  people: CheckinPerson[];
  suggested: string[];
  /** Vínculos ativos agora. */
  linkedIds: string[];
  /** Já teve instrutor e o vínculo foi removido por um administrador. */
  previouslyRemoved: boolean;
  /** Os instrutores mudaram desde a revisão que o navegador conferiu. */
  conflict: boolean;
  block: RecoveryBlock | null;
  /** Dúvidas e divergências da planilha (F4-C). */
  notes?: string[];
};

type Json = Record<string, unknown>;
const bad = (where: string): never => { throw new Error(`HISTORY_RECOVERY_RESPONSE_INVALID: ${where}`); };

/**
 * Lê o ensaio da RPC feito com a lista **vazia**: o que ela "removeria" são
 * exatamente os vínculos ativos da turma. Nada é gravado nesse ensaio.
 */
export function readRecoveryPreview(value: unknown, ids: string[], checkins: CheckinMap, staff: HistoryInstructorOption[]): RecoveryPreviewItem[] {
  const root = value as Json | null;
  if (!root || root.dryRun !== true || !Array.isArray(root.items) || root.items.length !== ids.length) return bad("items");
  return (root.items as Json[]).map((item, index) => {
    const sessionId = ids[index];
    if (String(item.sessionId).toLowerCase() !== sessionId || !Array.isArray(item.errors)) return bad(`items[${index}]`);
    const people = checkinPeople(checkins.get(sessionId), staff);
    const base = { sessionId, people, suggested: [], linkedIds: [], previouslyRemoved: false, conflict: false };
    if (item.errors.includes("SESSION_NOT_FOUND")) return { ...base, revision: 0, group: "NO_EVIDENCE", block: "NOT_FOUND" };
    if (!Number.isInteger(item.currentRevision) || !Array.isArray(item.remove)) return bad(`items[${index}]`);
    const linkedIds = (item.remove as Json[]).map((link) => String(link.userId).toLowerCase());
    const revision = item.currentRevision as number;
    const group = recoveryGroupOf(linkedIds.length, people);
    return {
      ...base,
      revision,
      group,
      linkedIds,
      suggested: suggestedInstructors(group, people),
      previouslyRemoved: linkedIds.length === 0 && revision > 0,
      conflict: item.conflict === true,
      block: group === "LINKED" ? "ALREADY_LINKED" : group === "NO_EVIDENCE" ? "NO_EVIDENCE" : null,
    };
  });
}

export const plural = (n: number, one: string, many: string) => `${n.toLocaleString("pt-BR")} ${n === 1 ? one : many}`;

/** Origem gravada em cada vínculo (`session_instructors.evidence`): chaves da F1, sem dado pessoal. */
export function instructorEvidence(userId: string, people: CheckinPerson[]) {
  const person = people.find((item) => item.userId === userId);
  return person
    ? { kind: "CHECKIN_AUDIT", reference: plural(person.checkins, "reserva com check-in", "reservas com check-in"), matchedBy: person.kind === "ADMIN" ? "check-in por administrador" : "check-in por instrutor" }
    : { kind: "ADMIN_NOTE", note: "Escolhido pelo administrador na recuperação por check-in" };
}

export const RECOVERY_REASON = "Recuperação histórica por check-in";

// --- Recusas e releitura -----------------------------------------------------------------------------

export type RecoveryProblem = { sessionId: string; message: string };
export const RECOVERY_CHANGED = "Os instrutores mudaram desde a conferência.";
export const RECOVERY_REJECTED_MESSAGE = "Nada foi gravado: pelo menos uma experiência mudou ou já recebeu instrutor. Confira a lista atualizada e confirme de novo.";

/** DETAIL de `BATCH_REJECTED`: o que o banco recusou, turma a turma. */
export function readRecoveryProblems(details: string | null): RecoveryProblem[] {
  let value: unknown = null;
  try { value = JSON.parse(details ?? "null"); } catch { return []; }
  if (!Array.isArray(value)) return [];
  return (value as Json[]).flatMap((item) => {
    if (!isHistorySessionId(item?.sessionId)) return [];
    const mapped = historyMutationError(new Error(Array.isArray(item.errors) ? String(item.errors[0] ?? "") : ""));
    return [{ sessionId: item.sessionId, message: item.conflict === true || mapped.code === "INTERNAL" ? RECOVERY_CHANGED : mapped.message }];
  });
}

export function recoveryMutationError(error: unknown): HistoryMutationError {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("BATCH_REJECTED")) return { status: 409, code: "BATCH_REJECTED", message: RECOVERY_REJECTED_MESSAGE };
  if (/BATCH_(INVALID|EMPTY|TOO_LARGE|DUPLICATED_SESSION)/.test(message)) return { status: 400, code: "BATCH_INVALID", message: INVALID };
  return historyMutationError(error);
}

/** A releitura mostra o lote inteiro gravado, nada gravado, ou não dá para afirmar. */
export function recoverySavedState(requested: RecoveryApplyItem[], reread: Pick<RecoveryPreviewItem, "sessionId" | "linkedIds">[]): "ALL" | "NONE" | "MIXED" {
  const links = new Map(reread.map((item) => [item.sessionId, item.linkedIds]));
  const same = (item: RecoveryApplyItem) => {
    const now = links.get(item.sessionId);
    return now?.length === item.instructorIds.length && item.instructorIds.every((id) => now.includes(id));
  };
  if (requested.every(same)) return "ALL";
  return requested.every((item) => links.get(item.sessionId)?.length === 0) ? "NONE" : "MIXED";
}
