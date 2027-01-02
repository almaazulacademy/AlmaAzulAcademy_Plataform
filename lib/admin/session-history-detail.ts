/**
 * Histórico de Experiências — F3: regras puras do detalhamento e das escritas.
 *
 * Nada aqui fala com o banco ou com o Next. Fica separado para ser coberto pelo
 * runner nativo do Node:
 *
 * - validação do corpo de cada mutação (só as chaves do contrato; identidade
 *   do ator nunca vem do navegador — chave desconhecida é recusada);
 * - tradução dos erros das RPCs da F1 em status e texto para o administrador;
 * - leitura do detalhe (`admin_session_history_detail`) copiando só os campos
 *   conhecidos;
 * - presença, avisos da validação, linha do tempo, retorno seguro à listagem e
 *   atualização local da listagem depois de editar instrutores.
 */

import type { HistoryInstructor, HistorySituation } from "./session-history.ts";
import { HISTORY_SITUATIONS, SESSION_HISTORY_PATH } from "./session-history.ts";

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const NOT_HELD_REASONS = ["WEATHER", "NO_PARTICIPANTS", "LOW_DEMAND", "OPERATIONAL", "OTHER"] as const;
export type NotHeldReason = (typeof NOT_HELD_REASONS)[number];
export const NOTES_MAX_LENGTH = 2000;
export const REASON_MIN_LENGTH = 3;
export const REASON_MAX_LENGTH = 500;
export const MAX_INSTRUCTORS = 10;
export const NOTES_GUIDANCE = "Utilize este campo para informações operacionais da experiência. Não registre dados pessoais de clientes.";

export function isHistorySessionId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

// --- Corpo das mutações -----------------------------------------------------------

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

function plainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function onlyKeys(body: Record<string, unknown>, allowed: string[]) {
  return Object.keys(body).every((key) => allowed.includes(key));
}

function revision(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2_000_000_000 ? value : null;
}

function optionalReason(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length < REASON_MIN_LENGTH || trimmed.length > REASON_MAX_LENGTH) return { ok: false };
  return { ok: true, value: trimmed };
}

const INVALID_BODY = "Dados inválidos. Atualize a página e tente novamente.";

export type InstructorsSetBody = {
  expectedRevision: number;
  instructors: { userId: string; role: "LEAD" | "ASSISTANT" | null }[];
  reason: string | null;
};

export function parseInstructorsSetBody(value: unknown): Parsed<InstructorsSetBody> {
  const body = plainObject(value);
  if (!body || !onlyKeys(body, ["expectedRevision", "instructors", "reason"])) return { ok: false, message: INVALID_BODY };
  const expected = revision(body.expectedRevision);
  if (expected === null || !Array.isArray(body.instructors)) return { ok: false, message: INVALID_BODY };
  if (body.instructors.length > MAX_INSTRUCTORS) return { ok: false, message: `Uma turma pode ter no máximo ${MAX_INSTRUCTORS} instrutores.` };
  const seen = new Set<string>();
  const instructors: InstructorsSetBody["instructors"] = [];
  for (const item of body.instructors) {
    const entry = plainObject(item);
    if (!entry || !onlyKeys(entry, ["userId", "role"]) || !isHistorySessionId(entry.userId)) return { ok: false, message: INVALID_BODY };
    const role = entry.role === undefined || entry.role === null ? null : entry.role;
    if (role !== null && role !== "LEAD" && role !== "ASSISTANT") return { ok: false, message: INVALID_BODY };
    const id = entry.userId.toLowerCase();
    if (seen.has(id)) return { ok: false, message: "O mesmo instrutor aparece duas vezes." };
    seen.add(id);
    instructors.push({ userId: id, role });
  }
  const reason = optionalReason(body.reason);
  if (!reason.ok) return { ok: false, message: `O motivo precisa ter de ${REASON_MIN_LENGTH} a ${REASON_MAX_LENGTH} caracteres.` };
  return { ok: true, value: { expectedRevision: expected, instructors, reason: reason.value } };
}

export type OutcomeBody = {
  outcome: "HELD" | "NOT_HELD";
  notHeldReason: NotHeldReason | null;
  expectedRevision: number;
  expectedFingerprint: string;
  revisionReason: string | null;
};

export function parseOutcomeBody(value: unknown): Parsed<OutcomeBody> {
  const body = plainObject(value);
  if (!body || !onlyKeys(body, ["outcome", "notHeldReason", "expectedRevision", "expectedFingerprint", "revisionReason"])) {
    return { ok: false, message: INVALID_BODY };
  }
  const expected = revision(body.expectedRevision);
  if (body.outcome !== "HELD" && body.outcome !== "NOT_HELD") return { ok: false, message: "Escolha se a experiência foi realizada ou não." };
  if (expected === null || typeof body.expectedFingerprint !== "string" || !/^[0-9a-f]{32}$/.test(body.expectedFingerprint)) {
    return { ok: false, message: INVALID_BODY };
  }
  const reasonValue = body.notHeldReason === undefined || body.notHeldReason === null ? null : body.notHeldReason;
  if (body.outcome === "NOT_HELD" && !(NOT_HELD_REASONS as readonly unknown[]).includes(reasonValue)) {
    return { ok: false, message: "Escolha o motivo da não realização." };
  }
  if (body.outcome === "HELD" && reasonValue !== null) return { ok: false, message: INVALID_BODY };
  const revisionReason = optionalReason(body.revisionReason);
  if (!revisionReason.ok) return { ok: false, message: `O motivo da revisão precisa ter de ${REASON_MIN_LENGTH} a ${REASON_MAX_LENGTH} caracteres.` };
  return {
    ok: true,
    value: {
      outcome: body.outcome,
      notHeldReason: reasonValue as NotHeldReason | null,
      expectedRevision: expected,
      expectedFingerprint: body.expectedFingerprint,
      revisionReason: revisionReason.value,
    },
  };
}

export type NotesBody = { expectedRevision: number; notes: string | null };

export function parseNotesBody(value: unknown): Parsed<NotesBody> {
  const body = plainObject(value);
  if (!body || !onlyKeys(body, ["expectedRevision", "notes"])) return { ok: false, message: INVALID_BODY };
  const expected = revision(body.expectedRevision);
  if (expected === null) return { ok: false, message: INVALID_BODY };
  if (body.notes !== null && typeof body.notes !== "string") return { ok: false, message: INVALID_BODY };
  const notes = typeof body.notes === "string" && body.notes.trim() ? body.notes.trim() : null;
  if (notes !== null && notes.length > NOTES_MAX_LENGTH) return { ok: false, message: `A observação pode ter no máximo ${NOTES_MAX_LENGTH.toLocaleString("pt-BR")} caracteres.` };
  return { ok: true, value: { expectedRevision: expected, notes } };
}

// --- Erros das RPCs -------------------------------------------------------------------

export type HistoryConflictCode = "SESSION_INSTRUCTORS_CHANGED" | "SESSION_OUTCOME_CHANGED" | "SESSION_NOTES_CHANGED" | "SESSION_DATA_CHANGED";

export type HistoryMutationError = { status: number; code: string; message: string };

/** Erro do banco com o símbolo da RPC e o DETAIL (JSON) que os conflitos trazem. */
export class HistoryRpcError extends Error {
  readonly details: string | null;
  constructor(message: string, details: string | null = null) {
    super(message);
    this.name = "HistoryRpcError";
    this.details = details;
  }
}

const ERRORS: [string, number, string][] = [
  ["ADMIN_FORBIDDEN", 403, "Seu perfil não tem permissão para esta função."],
  ["SESSION_NOT_FOUND", 404, "Turma não encontrada."],
  ["SESSION_INSTRUCTORS_CHANGED", 409, "Outro administrador alterou os instrutores desta turma enquanto você editava. Confira a lista atualizada e salve de novo se ainda quiser a mudança."],
  ["SESSION_OUTCOME_CHANGED", 409, "A situação desta turma foi registrada ou revisada por outro administrador. Confira o estado atual antes de tentar de novo."],
  ["SESSION_NOTES_CHANGED", 409, "Outro administrador alterou a observação enquanto você editava. Confira o texto atual antes de salvar."],
  ["SESSION_DATA_CHANGED", 409, "As reservas ou a presença desta turma mudaram desde que você abriu a validação. Nada foi gravado. Confira os números atualizados e confirme de novo."],
  ["SESSION_NOT_ENDED", 409, "A experiência ainda não terminou. A validação só é possível depois do horário de término."],
  ["SESSION_CANCELLED", 409, "Esta turma está cancelada e não pode ser marcada como realizada."],
  ["REVISION_REASON_NOT_EXPECTED", 409, "Esta turma ainda não foi validada; a primeira validação não leva motivo de revisão. Atualize a página."],
  ["REVISION_REASON_REQUIRED", 422, "Informe o motivo da revisão da validação anterior."],
  ["REMOVAL_REASON_REQUIRED", 422, "Informe o motivo da remoção do instrutor."],
  ["REASON_INVALID", 422, "O motivo precisa ter de 3 a 500 caracteres e não pode conter e-mail, telefone ou documento."],
  ["INSTRUCTOR_NOT_ELIGIBLE", 422, "Um dos instrutores escolhidos não está ativo ou não pode ser vinculado. Atualize a lista e tente de novo."],
  ["INSTRUCTORS_TOO_MANY", 422, "Uma turma pode ter no máximo 10 instrutores."],
  ["INSTRUCTORS_DUPLICATED", 422, "O mesmo instrutor aparece duas vezes."],
  ["INSTRUCTORS_INVALID", 400, "Lista de instrutores inválida."],
  ["NOT_HELD_REASON_INVALID", 422, "Escolha o motivo da não realização."],
  ["NOT_HELD_REASON_NOT_EXPECTED", 422, "Experiência realizada não leva motivo de não realização."],
  ["NOTES_TOO_LONG", 422, "A observação pode ter no máximo 2.000 caracteres."],
  ["NOTES_CONTAIN_PERSONAL_DATA", 422, "A observação parece conter dados pessoais (e-mail, telefone ou documento). Registre só informações operacionais."],
  ["EXPECTED_STATE_REQUIRED", 400, "Dados inválidos. Atualize a página e tente novamente."],
  ["OUTCOME_INVALID", 400, "Escolha se a experiência foi realizada ou não."],
  ["SEARCH_TOO_LONG", 400, "Busca longa demais."],
];

/**
 * Status e texto para o administrador. Nunca devolve a mensagem crua do banco
 * (pode trazer nome de tabela, valores ou detalhes internos).
 */
export function historyMutationError(error: unknown): HistoryMutationError {
  const message = error instanceof Error ? error.message : String(error);
  for (const [code, status, text] of ERRORS) {
    // Os símbolos são a mensagem inteira da exceção; `includes` aceita o prefixo que o PostgREST acrescenta.
    if (new RegExp(`(^|[^A-Z_])${code}($|[^A-Z_])`).test(message)) return { status, code, message: text };
  }
  return { status: 500, code: "INTERNAL", message: "Não foi possível concluir a operação. Tente novamente em instantes." };
}

// --- Detalhe -------------------------------------------------------------------------

export type Presence = "FULL" | "PARTIAL" | "ABSENT" | "NO_INFO";

export type DetailInstructorLink = {
  linkId: string;
  userId: string;
  displayName: string;
  displayNameAtAssignment: string;
  staffRole: string;
  isActive: boolean;
  role: "LEAD" | "ASSISTANT" | null;
  source: string;
  assignedAt: string;
  assignedByName: string | null;
  removedAt: string | null;
  removedByName: string | null;
  removalReason: string | null;
};

export type DetailParticipant = {
  reservationId: string;
  publicCode: string;
  holderName: string;
  holderPhone: string | null;
  quantity: number;
  companionsWithoutData: number;
  checkedInCount: number | null;
  checkedInAt: string | null;
  checkinMethod: string | null;
  checkedInByName: string | null;
  presence: Presence;
};

export type DetailLive = {
  capacity: number;
  confirmedReservations: number;
  confirmedParticipants: number;
  presentParticipants: number;
  registeredAbsences: number;
  participantsWithoutInfo: number;
  reservationsFull: number;
  reservationsPartial: number;
  reservationsAbsent: number;
  reservationsWithoutInfo: number;
  fingerprint: string;
};

export type DetailSnapshotItem = {
  reservationId: string;
  quantity: number;
  checkedInCount: number | null;
  liveStatus: string;
  liveInThisSession: boolean;
  liveQuantity: number;
  liveCheckedInCount: number | null;
  changedSinceValidation: boolean;
};

export type DetailSnapshot = {
  snapshotId: string;
  version: number;
  supersedesSnapshotId: string | null;
  revisionReason: string | null;
  outcome: "HELD" | "NOT_HELD";
  notHeldReason: string | null;
  validatedAt: string;
  validatedByName: string | null;
  retroactive: boolean;
  capacityAtValidation: number;
  capacityAtCreation: number | null;
  confirmedReservations: number;
  confirmedParticipants: number;
  presentParticipants: number;
  registeredAbsences: number;
  participantsWithoutInfo: number;
  fingerprint: string;
  isCurrent: boolean;
  items: DetailSnapshotItem[] | null;
};

export type DetailAuditEntry = {
  action: string;
  actorName: string | null;
  reason: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
};

export type HistoryDetail = {
  session: {
    sessionId: string;
    experienceId: string;
    experienceTitle: string;
    baseName: string | null;
    startsAt: string;
    endsAt: string;
    durationMinutes: number;
    sessionStatus: string;
    capacity: number;
    capacityAtCreation: number | null;
  };
  situation: HistorySituation;
  record: {
    outcome: "HELD" | "NOT_HELD" | null;
    notHeldReason: string | null;
    adminNotes: string | null;
    updatedAt: string | null;
    updatedByName: string | null;
  };
  revisions: { instructors: number; outcome: number; notes: number };
  live: DetailLive;
  evidence: { movedOutTotal: number; movedOutAfterEnd: number; standbyFromSession: number; reservationsAwaitingReschedule: number };
  instructors: DetailInstructorLink[];
  participants: DetailParticipant[];
  otherReservationsByStatus: Record<string, number>;
  movedOutCount: number;
  standbyCount: number;
  snapshots: DetailSnapshot[];
  dataChangedSinceValidation: boolean;
  audit: DetailAuditEntry[];
};

export class HistoryDetailResponseError extends Error {
  constructor(where: string) {
    super(`HISTORY_DETAIL_RESPONSE_INVALID: ${where}`);
    this.name = "HistoryDetailResponseError";
  }
}

type Json = Record<string, unknown>;
const fail = (where: string): never => { throw new HistoryDetailResponseError(where); };
const obj = (value: unknown, where: string): Json => plainObject(value) ?? fail(where);
const int = (value: unknown, where: string) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fail(where));
const optInt = (value: unknown, where: string) => (value === null || value === undefined ? null : int(value, where));
const str = (value: unknown, where: string) => (typeof value === "string" ? value : fail(where));
const optStr = (value: unknown, where: string) => (value === null || value === undefined ? null : str(value, where));
const id = (value: unknown, where: string) => (isHistorySessionId(value) ? value : fail(where));
const bool = (value: unknown, where: string) => (typeof value === "boolean" ? value : fail(where));
const ts = (value: unknown, where: string) => {
  const text = str(value, where);
  return Number.isNaN(Date.parse(text)) ? fail(where) : text;
};
const optTs = (value: unknown, where: string) => (value === null || value === undefined ? null : ts(value, where));
const list = (value: unknown, where: string): unknown[] => (Array.isArray(value) ? value : fail(where));
const roleOf = (value: unknown, where: string) => (value === null || value === undefined ? null : value === "LEAD" || value === "ASSISTANT" ? value : fail(where));
const outcomeOf = (value: unknown, where: string) => (value === "HELD" || value === "NOT_HELD" ? value : fail(where));
const optOutcome = (value: unknown, where: string) => (value === null || value === undefined ? null : outcomeOf(value, where));

/**
 * Lê o detalhe copiando só os campos conhecidos (sem e-mail, CPF ou qualquer
 * campo novo que o banco venha a devolver) e confere as invariantes da F1.
 */
export function parseHistoryDetail(value: unknown): HistoryDetail {
  const root = obj(value, "detail");
  const s = obj(root.session, "session");
  const rec = obj(root.record, "record");
  const rev = obj(root.revisions, "revisions");
  const live = obj(root.live, "live");
  const evidence = obj(root.evidence, "evidence");
  const situation = HISTORY_SITUATIONS.includes(root.situation as HistorySituation) ? root.situation as HistorySituation : fail("situation");

  const detail: HistoryDetail = {
    session: {
      sessionId: id(s.sessionId, "session.sessionId"),
      experienceId: id(s.experienceId, "session.experienceId"),
      experienceTitle: str(s.experienceTitle, "session.experienceTitle"),
      baseName: optStr(s.baseName, "session.baseName"),
      startsAt: ts(s.startsAt, "session.startsAt"),
      endsAt: ts(s.endsAt, "session.endsAt"),
      durationMinutes: int(s.durationMinutes, "session.durationMinutes"),
      sessionStatus: str(s.sessionStatus, "session.sessionStatus"),
      capacity: int(s.capacity, "session.capacity"),
      capacityAtCreation: optInt(s.capacityAtCreation, "session.capacityAtCreation"),
    },
    situation,
    record: {
      outcome: optOutcome(rec.outcome, "record.outcome"),
      notHeldReason: optStr(rec.notHeldReason, "record.notHeldReason"),
      adminNotes: optStr(rec.adminNotes, "record.adminNotes"),
      updatedAt: optTs(rec.updatedAt, "record.updatedAt"),
      updatedByName: optStr(rec.updatedByName, "record.updatedByName"),
    },
    revisions: {
      instructors: int(rev.instructors, "revisions.instructors"),
      outcome: int(rev.outcome, "revisions.outcome"),
      notes: int(rev.notes, "revisions.notes"),
    },
    live: {
      capacity: int(live.capacity, "live.capacity"),
      confirmedReservations: int(live.confirmedReservations, "live.confirmedReservations"),
      confirmedParticipants: int(live.confirmedParticipants, "live.confirmedParticipants"),
      presentParticipants: int(live.presentParticipants, "live.presentParticipants"),
      registeredAbsences: int(live.registeredAbsences, "live.registeredAbsences"),
      participantsWithoutInfo: int(live.participantsWithoutInfo, "live.participantsWithoutInfo"),
      reservationsFull: int(live.reservationsFull, "live.reservationsFull"),
      reservationsPartial: int(live.reservationsPartial, "live.reservationsPartial"),
      reservationsAbsent: int(live.reservationsAbsent, "live.reservationsAbsent"),
      reservationsWithoutInfo: int(live.reservationsWithoutInfo, "live.reservationsWithoutInfo"),
      fingerprint: /^[0-9a-f]{32}$/.test(String(live.fingerprint)) ? String(live.fingerprint) : fail("live.fingerprint"),
    },
    evidence: {
      movedOutTotal: int(evidence.movedOutTotal, "evidence.movedOutTotal"),
      movedOutAfterEnd: int(evidence.movedOutAfterEnd, "evidence.movedOutAfterEnd"),
      standbyFromSession: int(evidence.standbyFromSession, "evidence.standbyFromSession"),
      reservationsAwaitingReschedule: int(evidence.reservationsAwaitingReschedule, "evidence.reservationsAwaitingReschedule"),
    },
    instructors: list(root.instructors, "instructors").map((item, i) => {
      const w = `instructors[${i}]`;
      const link = obj(item, w);
      return {
        linkId: id(link.linkId, `${w}.linkId`),
        userId: id(link.userId, `${w}.userId`),
        displayName: str(link.displayName, `${w}.displayName`),
        displayNameAtAssignment: str(link.displayNameAtAssignment, `${w}.displayNameAtAssignment`),
        staffRole: str(link.staffRole, `${w}.staffRole`),
        isActive: bool(link.isActive, `${w}.isActive`),
        role: roleOf(link.role, `${w}.role`),
        source: str(link.source, `${w}.source`),
        assignedAt: ts(link.assignedAt, `${w}.assignedAt`),
        assignedByName: optStr(link.assignedByName, `${w}.assignedByName`),
        removedAt: optTs(link.removedAt, `${w}.removedAt`),
        removedByName: optStr(link.removedByName, `${w}.removedByName`),
        removalReason: optStr(link.removalReason, `${w}.removalReason`),
      };
    }),
    participants: list(root.participants, "participants").map((item, i) => {
      const w = `participants[${i}]`;
      const p = obj(item, w);
      const presence = ["FULL", "PARTIAL", "ABSENT", "NO_INFO"].includes(p.presence as string) ? p.presence as Presence : fail(`${w}.presence`);
      return {
        reservationId: id(p.reservationId, `${w}.reservationId`),
        publicCode: str(p.publicCode, `${w}.publicCode`),
        holderName: str(p.holderName, `${w}.holderName`),
        holderPhone: optStr(p.holderPhone, `${w}.holderPhone`),
        quantity: int(p.quantity, `${w}.quantity`),
        companionsWithoutData: int(p.companionsWithoutData, `${w}.companionsWithoutData`),
        checkedInCount: optInt(p.checkedInCount, `${w}.checkedInCount`),
        checkedInAt: optTs(p.checkedInAt, `${w}.checkedInAt`),
        checkinMethod: optStr(p.checkinMethod, `${w}.checkinMethod`),
        checkedInByName: optStr(p.checkedInByName, `${w}.checkedInByName`),
        presence,
      };
    }),
    otherReservationsByStatus: Object.fromEntries(Object.entries(obj(root.otherReservationsByStatus ?? {}, "otherReservationsByStatus"))
      .map(([key, n]) => [key, int(n, `otherReservationsByStatus.${key}`)])),
    movedOutCount: list(root.movedOut ?? [], "movedOut").length,
    standbyCount: list(root.standby ?? [], "standby").length,
    snapshots: list(root.snapshots, "snapshots").map((item, i) => {
      const w = `snapshots[${i}]`;
      const sn = obj(item, w);
      return {
        snapshotId: id(sn.snapshotId, `${w}.snapshotId`),
        version: int(sn.version, `${w}.version`),
        supersedesSnapshotId: sn.supersedesSnapshotId === null || sn.supersedesSnapshotId === undefined ? null : id(sn.supersedesSnapshotId, `${w}.supersedesSnapshotId`),
        revisionReason: optStr(sn.revisionReason, `${w}.revisionReason`),
        outcome: outcomeOf(sn.outcome, `${w}.outcome`),
        notHeldReason: optStr(sn.notHeldReason, `${w}.notHeldReason`),
        validatedAt: ts(sn.validatedAt, `${w}.validatedAt`),
        validatedByName: optStr(sn.validatedByName, `${w}.validatedByName`),
        retroactive: bool(sn.retroactive, `${w}.retroactive`),
        capacityAtValidation: int(sn.capacityAtValidation, `${w}.capacityAtValidation`),
        capacityAtCreation: optInt(sn.capacityAtCreation, `${w}.capacityAtCreation`),
        confirmedReservations: int(sn.confirmedReservations, `${w}.confirmedReservations`),
        confirmedParticipants: int(sn.confirmedParticipants, `${w}.confirmedParticipants`),
        presentParticipants: int(sn.presentParticipants, `${w}.presentParticipants`),
        registeredAbsences: int(sn.registeredAbsences, `${w}.registeredAbsences`),
        participantsWithoutInfo: int(sn.participantsWithoutInfo, `${w}.participantsWithoutInfo`),
        fingerprint: str(sn.fingerprint, `${w}.fingerprint`),
        isCurrent: bool(sn.isCurrent, `${w}.isCurrent`),
        items: sn.items === null || sn.items === undefined ? null : list(sn.items, `${w}.items`).map((raw, j) => {
          const iw = `${w}.items[${j}]`;
          const it = obj(raw, iw);
          return {
            reservationId: id(it.reservationId, `${iw}.reservationId`),
            quantity: int(it.quantity, `${iw}.quantity`),
            checkedInCount: optInt(it.checkedInCount, `${iw}.checkedInCount`),
            liveStatus: str(it.liveStatus, `${iw}.liveStatus`),
            liveInThisSession: bool(it.liveInThisSession, `${iw}.liveInThisSession`),
            liveQuantity: int(it.liveQuantity, `${iw}.liveQuantity`),
            liveCheckedInCount: optInt(it.liveCheckedInCount, `${iw}.liveCheckedInCount`),
            changedSinceValidation: bool(it.changedSinceValidation, `${iw}.changedSinceValidation`),
          };
        }),
      };
    }),
    dataChangedSinceValidation: bool(root.dataChangedSinceValidation, "dataChangedSinceValidation"),
    audit: list(root.audit, "audit").map((item, i) => {
      const w = `audit[${i}]`;
      const entry = obj(item, w);
      return {
        action: str(entry.action, `${w}.action`),
        actorName: optStr(entry.actorName, `${w}.actorName`),
        reason: optStr(entry.reason, `${w}.reason`),
        metadata: plainObject(entry.metadata) ?? {},
        createdAt: ts(entry.createdAt, `${w}.createdAt`),
      };
    }),
  };

  // Invariantes da F1.
  const l = detail.live;
  if (l.confirmedParticipants !== l.presentParticipants + l.registeredAbsences + l.participantsWithoutInfo) fail("live (soma das pessoas)");
  if (l.confirmedReservations !== l.reservationsFull + l.reservationsPartial + l.reservationsAbsent + l.reservationsWithoutInfo) fail("live (soma das reservas)");
  if (detail.participants.length !== l.confirmedReservations) fail("participants (quantidade)");
  for (const p of detail.participants) {
    if (p.companionsWithoutData !== Math.max(p.quantity - 1, 0)) fail("participants (acompanhantes)");
  }
  return detail;
}

/** O detalhe não conhece essa turma ou não respondeu dentro do contrato. */
export function historyDetailLoadError(error: unknown): { notFound: boolean; title: string; description: string } {
  const mapped = historyMutationError(error);
  if (mapped.code === "SESSION_NOT_FOUND") return { notFound: true, title: "Turma não encontrada.", description: "" };
  if (mapped.code === "ADMIN_FORBIDDEN") return { notFound: false, title: "Seu perfil não tem acesso a este detalhe.", description: "Peça a um administrador para conferir seu acesso." };
  if (error instanceof HistoryDetailResponseError) {
    return { notFound: false, title: "Não foi possível exibir esta turma.", description: "O banco respondeu num formato inesperado. Nada foi alterado. Confira se a migration do histórico está aplicada." };
  }
  return { notFound: false, title: "Não foi possível carregar esta turma.", description: "Tente novamente em instantes." };
}

// --- Presença -------------------------------------------------------------------------

/** `4/4`, `2/4`, `0/4` ou `Sem registro` — nunca transforma ausência de informação em ausência. */
export function presenceLabel(participant: Pick<DetailParticipant, "presence" | "checkedInCount" | "quantity">) {
  if (participant.presence === "NO_INFO" || participant.checkedInCount === null) return "Sem registro";
  return `${participant.checkedInCount}/${participant.quantity}`;
}

export const PRESENCE_DESCRIPTIONS: Record<Presence, string> = {
  FULL: "Presença completa",
  PARTIAL: "Presença parcial",
  ABSENT: "Ausência registrada",
  NO_INFO: "Check-in não realizado ou informação indisponível",
};

// --- Validação da situação ----------------------------------------------------------------

export type OutcomeWarning =
  | "NOT_HELD_WITH_PRESENCE"
  | "HELD_WITHOUT_POSITIVE_PRESENCE"
  | "ONLY_ZERO_CHECKINS"
  | "NO_PRESENCE_REGISTERED"
  | "RESERVATIONS_LEFT_THIS_SESSION"
  | "CANCELLED_SESSION";

export const OUTCOME_WARNING_TEXT: Record<OutcomeWarning, string> = {
  NOT_HELD_WITH_PRESENCE: "Há participantes com presença registrada, mas a escolha é \"não realizada\".",
  HELD_WITHOUT_POSITIVE_PRESENCE: "Nenhum participante tem presença positiva registrada, mas a escolha é \"realizada\".",
  ONLY_ZERO_CHECKINS: "Só há check-ins com zero presentes.",
  NO_PRESENCE_REGISTERED: "Nenhuma reserva tem presença registrada (check-in não feito).",
  RESERVATIONS_LEFT_THIS_SESSION: "Reservas saíram desta turma (troca de turma, Stand-by ou reagendamento).",
  CANCELLED_SESSION: "A turma está cancelada no cadastro.",
};

/**
 * Avisos de divergência entre a escolha e as evidências, os mesmos critérios da
 * prévia da F1 (`session_history_outcome_preview`). Só informam: quem decide é
 * o administrador, e o banco aplica as regras de novo.
 */
export function outcomeWarnings(detail: Pick<HistoryDetail, "live" | "evidence" | "session">, outcome: "HELD" | "NOT_HELD" | null): OutcomeWarning[] {
  const warnings: OutcomeWarning[] = [];
  const { live, evidence } = detail;
  const moved = evidence.movedOutAfterEnd + evidence.standbyFromSession + evidence.reservationsAwaitingReschedule;
  if (outcome === "NOT_HELD" && live.presentParticipants > 0) warnings.push("NOT_HELD_WITH_PRESENCE");
  if (outcome === "HELD" && live.presentParticipants === 0) warnings.push("HELD_WITHOUT_POSITIVE_PRESENCE");
  if (live.confirmedReservations > 0 && live.presentParticipants === 0 && live.reservationsAbsent > 0) warnings.push("ONLY_ZERO_CHECKINS");
  if (live.confirmedReservations > 0 && live.reservationsWithoutInfo === live.confirmedReservations) warnings.push("NO_PRESENCE_REGISTERED");
  if (moved > 0) warnings.push("RESERVATIONS_LEFT_THIS_SESSION");
  if (detail.session.sessionStatus === "CANCELLED") warnings.push("CANCELLED_SESSION");
  return warnings;
}

/** Validação feita em dia posterior ao da turma (calendário de Brasília). */
export function isRetroactiveValidation(sessionStartsAt: string, at: Date = new Date()) {
  const day = (value: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(value);
  return day(at) > day(new Date(sessionStartsAt));
}

export function hasSessionEnded(endsAt: string, now: Date = new Date()) {
  return Date.parse(endsAt) <= now.getTime();
}

// --- Linha do tempo ---------------------------------------------------------------------

const ACTION_LABELS: Record<string, string> = {
  SESSION_INSTRUCTOR_ADDED: "Instrutor vinculado",
  SESSION_INSTRUCTOR_REMOVED: "Instrutor removido",
  SESSION_INSTRUCTOR_ROLE_CHANGED: "Papel do instrutor alterado",
  SESSION_OUTCOME_VALIDATED: "Situação operacional registrada",
  SESSION_OUTCOME_REVISED: "Validação revisada",
  SESSION_NOTES_UPDATED: "Observação alterada",
  SESSION_CREATED: "Turma criada",
  SESSION_UPDATED: "Turma editada",
};

const INSTRUCTOR_ACTIONS = new Set(["SESSION_INSTRUCTOR_ADDED", "SESSION_INSTRUCTOR_REMOVED", "SESSION_INSTRUCTOR_ROLE_CHANGED"]);

export type TimelineEvent = {
  action: string;
  label: string;
  detail: string | null;
  reason: string | null;
  actorName: string | null;
};

export type TimelineGroup = {
  key: string;
  createdAt: string;
  /** Autor comum a todos os eventos do grupo; null quando os nomes diferem (cada evento traz o seu). */
  actorName: string | null;
  /**
   * Como os eventos do grupo se relacionam:
   * - `SINGLE`: um evento só;
   * - `BATCH`: mesmo `batchId` gravado pelo banco — operação comprovadamente única;
   * - `SAME_INSTANT`: mesmo instante do banco, sem identificador de operação.
   *   Provavelmente a mesma gravação, mas a auditoria da F1 não permite afirmar.
   */
  relation: "SINGLE" | "BATCH" | "SAME_INSTANT";
  /** Sequência conhecida pelas revisões, quando o banco a registrou. */
  sequence: string | null;
  events: TimelineEvent[];
  /** Outros grupos do mesmo instante: a ordem entre eles não é conhecida. */
  simultaneous: boolean;
};

const ROLE_TEXT: Record<string, string> = { LEAD: "responsável", ASSISTANT: "apoio" };

function roleText(value: unknown) {
  return typeof value === "string" ? ROLE_TEXT[value] ?? value : "sem papel";
}

const OUTCOME_TEXT: Record<string, string> = { HELD: "Realizada", NOT_HELD: "Não realizada" };

export function timelineEventFor(entry: DetailAuditEntry, names: Map<string, string>, reasonLabels: Record<string, string>): TimelineEvent {
  const m = entry.metadata;
  const person = typeof m.instructorUserId === "string" ? names.get(m.instructorUserId) ?? "Instrutor" : null;
  let detail: string | null = null;
  switch (entry.action) {
    case "SESSION_INSTRUCTOR_ADDED":
      detail = `${person}${m.role ? ` (${roleText(m.role)})` : ""}`;
      break;
    case "SESSION_INSTRUCTOR_REMOVED":
      detail = person;
      break;
    case "SESSION_INSTRUCTOR_ROLE_CHANGED":
      detail = `${person}: ${roleText(m.from)} → ${roleText(m.to)}`;
      break;
    case "SESSION_OUTCOME_VALIDATED":
    case "SESSION_OUTCOME_REVISED": {
      const outcome = typeof m.outcome === "string" ? OUTCOME_TEXT[m.outcome] ?? m.outcome : "";
      const why = typeof m.notHeldReason === "string" ? ` — ${reasonLabels[m.notHeldReason] ?? m.notHeldReason}` : "";
      detail = `${outcome}${why}${typeof m.version === "number" ? ` · fotografia v${m.version}` : ""}`;
      break;
    }
    case "SESSION_NOTES_UPDATED":
      detail = typeof m.notes === "string" ? (typeof m.previousNotes === "string" ? "Texto alterado" : "Observação adicionada") : "Observação apagada";
      break;
    default:
      detail = null;
  }
  return { action: entry.action, label: ACTION_LABELS[entry.action] ?? "Alteração da turma", detail, reason: entry.reason, actorName: entry.actorName };
}

function sequenceOf(entry: DetailAuditEntry) {
  const m = entry.metadata;
  if (entry.action === "SESSION_NOTES_UPDATED" && typeof m.revision === "number") return `observação, revisão ${m.revision}`;
  if ((entry.action === "SESSION_OUTCOME_VALIDATED" || entry.action === "SESSION_OUTCOME_REVISED") && typeof m.version === "number") return `fotografia v${m.version}`;
  return null;
}

/**
 * Organiza a auditoria (já limitada a 100 entradas pela RPC) para a linha do tempo.
 *
 * A auditoria da F1 não guarda identificador de operação nas edições avulsas
 * de instrutores: só o instante da transação (`now()`), o nome do autor e, nos
 * lotes, o `batchId`. Por isso:
 *
 * - eventos de instrutor com o mesmo `batchId` formam uma operação comprovada
 *   (`BATCH`);
 * - eventos de instrutor sem `batchId` no mesmo instante ficam juntos só
 *   visualmente (`SAME_INSTANT`) — a tela diz "registrados no mesmo instante",
 *   nunca "mesma operação". O nome do autor não entra na chave: nomes iguais não
 *   são necessariamente a mesma pessoa, e nomes diferentes aparecem por evento;
 * - grupos diferentes com o mesmo instante ficam marcados como simultâneos: a
 *   ordem entre eles não é conhecida e a tela não a inventa;
 * - observações e validações mostram a revisão/versão, que é a sequência real
 *   delas.
 */
export function buildTimeline(audit: DetailAuditEntry[], names: Map<string, string>, reasonLabels: Record<string, string>): TimelineGroup[] {
  const groups: TimelineGroup[] = [];
  const byKey = new Map<string, TimelineGroup>();
  const batches = new Map<TimelineGroup, Set<string | null>>();
  for (const entry of audit) {
    const instructors = INSTRUCTOR_ACTIONS.has(entry.action);
    const batchId = typeof entry.metadata.batchId === "string" ? entry.metadata.batchId : null;
    const instant = Date.parse(entry.createdAt).toString();
    const key = instructors
      ? (batchId ? `batch|${batchId}` : `instant|${instant}|INSTRUCTORS`)
      : `single|${instant}|${entry.action}|${groups.length}`;
    let group = byKey.get(key);
    if (!group) {
      group = { key, createdAt: entry.createdAt, actorName: entry.actorName, relation: "SINGLE", sequence: sequenceOf(entry), events: [], simultaneous: false };
      byKey.set(key, group);
      batches.set(group, new Set());
      groups.push(group);
    }
    group.events.push(timelineEventFor(entry, names, reasonLabels));
    batches.get(group)!.add(batchId);
    if (group.actorName !== entry.actorName) group.actorName = null;
  }
  for (const group of groups) {
    if (group.events.length < 2) continue;
    const ids = batches.get(group)!;
    group.relation = ids.size === 1 && !ids.has(null) ? "BATCH" : "SAME_INSTANT";
    if (group.events.some((event) => event.actorName !== group.events[0].actorName)) group.actorName = null;
  }
  const instants = new Map<string, number>();
  for (const group of groups) instants.set(Date.parse(group.createdAt).toString(), (instants.get(Date.parse(group.createdAt).toString()) ?? 0) + 1);
  for (const group of groups) group.simultaneous = (instants.get(Date.parse(group.createdAt).toString()) ?? 0) > 1;
  // Mais recente primeiro, pelo instante; empates mantêm a ordem recebida, sem desempate inventado.
  return groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => Date.parse(b.group.createdAt) - Date.parse(a.group.createdAt) || a.index - b.index)
    .map(({ group }) => group);
}

// --- Retorno à listagem -----------------------------------------------------------------

/**
 * Endereço de volta para a listagem, vindo de `?voltar=`. Só caminhos internos
 * do próprio histórico (`/admin/historico` com parâmetros simples); qualquer
 * outra coisa — outro host, `//`, barra invertida, esquema, outro caminho —
 * volta para a listagem padrão.
 */
export function safeHistoryReturnPath(value: unknown): string {
  if (typeof value !== "string" || value.length > 1000) return SESSION_HISTORY_PATH;
  if (!/^\/admin\/historico(\/validar-lote|\/recuperar-instrutores(\/planilha)?|\/instrutores)?(\?[A-Za-z0-9\-_.~=&%+]*)?$/.test(value)) return SESSION_HISTORY_PATH;
  return value;
}

export function historyDetailHref(sessionId: string, returnPath: string) {
  const back = safeHistoryReturnPath(returnPath);
  return back === SESSION_HISTORY_PATH
    ? `${SESSION_HISTORY_PATH}/${sessionId}`
    : `${SESSION_HISTORY_PATH}/${sessionId}?voltar=${encodeURIComponent(back)}`;
}

// --- Edição rápida na listagem ------------------------------------------------------------

export type EligibleInstructor = { userId: string; displayName: string; staffRole: "ADMIN" | "INSTRUCTOR" };

export function parseEligibleInstructors(value: unknown): EligibleInstructor[] {
  return list(value ?? [], "eligible").map((item, i) => {
    const row = obj(item, `eligible[${i}]`);
    const staffRole = row.staffRole === "ADMIN" || row.staffRole === "INSTRUCTOR" ? row.staffRole : fail(`eligible[${i}].staffRole`);
    return { userId: id(row.userId, `eligible[${i}].userId`), displayName: str(row.displayName, `eligible[${i}].displayName`), staffRole };
  });
}

/** Estado mínimo de uma turma para as escritas — sem nenhum dado de cliente. */
export type HistoryWriteState = {
  sessionId: string;
  revisions: { instructors: number; outcome: number; notes: number };
  instructors: HistoryInstructor[];
  outcome: "HELD" | "NOT_HELD" | null;
  notHeldReason: string | null;
  adminNotes: string | null;
  /** Status comercial da turma (OPEN, CLOSED, CANCELLED…) — muda os avisos da validação. */
  sessionStatus: string;
  /** Contagens das evidências contrárias (sem dado de cliente). */
  evidence: HistoryDetail["evidence"];
  dataChangedSinceValidation: boolean;
  live: Omit<DetailLive, "reservationsFull" | "reservationsPartial" | "reservationsAbsent" | "reservationsWithoutInfo"> & Pick<DetailLive, "reservationsAbsent" | "reservationsWithoutInfo">;
};

export function historyWriteState(detail: HistoryDetail): HistoryWriteState {
  return {
    sessionId: detail.session.sessionId,
    revisions: detail.revisions,
    instructors: activeInstructors(detail.instructors),
    outcome: detail.record.outcome,
    notHeldReason: detail.record.notHeldReason,
    adminNotes: detail.record.adminNotes,
    sessionStatus: detail.session.sessionStatus,
    evidence: { ...detail.evidence },
    dataChangedSinceValidation: detail.dataChangedSinceValidation,
    live: {
      capacity: detail.live.capacity,
      confirmedReservations: detail.live.confirmedReservations,
      confirmedParticipants: detail.live.confirmedParticipants,
      presentParticipants: detail.live.presentParticipants,
      registeredAbsences: detail.live.registeredAbsences,
      participantsWithoutInfo: detail.live.participantsWithoutInfo,
      reservationsAbsent: detail.live.reservationsAbsent,
      reservationsWithoutInfo: detail.live.reservationsWithoutInfo,
      fingerprint: detail.live.fingerprint,
    },
  };
}

/** Vínculos ativos na ordem da listagem (nome, depois id). */
export function activeInstructors(links: DetailInstructorLink[]): HistoryInstructor[] {
  return sortInstructors(links.filter((link) => link.removedAt === null)
    .map((link) => ({ userId: link.userId, displayName: link.displayName, isActive: link.isActive, role: link.role })));
}

export function sortInstructors(items: HistoryInstructor[]) {
  return [...items].sort((a, b) => (a.displayName < b.displayName ? -1 : a.displayName > b.displayName ? 1 : a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
}

/** O que a edição vai fazer, para mostrar antes de salvar e exigir motivo só quando há remoção. */
export function instructorChanges(current: HistoryInstructor[], desired: { userId: string; role: "LEAD" | "ASSISTANT" | null }[]) {
  const now = new Map(current.map((item) => [item.userId, item]));
  const next = new Map(desired.map((item) => [item.userId, item]));
  return {
    added: desired.filter((item) => !now.has(item.userId)).map((item) => item.userId),
    removed: current.filter((item) => !next.has(item.userId)).map((item) => item.userId),
    roleChanged: desired.filter((item) => now.has(item.userId) && (now.get(item.userId)!.role ?? null) !== item.role).map((item) => item.userId),
  };
}

// --- Releitura da listagem depois de uma edição ---------------------------------------

/**
 * Depois de uma edição, a listagem é relida do banco na mesma URL (recarga de
 * documento). Este bilhete atravessa a recarga em `sessionStorage` com o aviso
 * e a rolagem — e só vale para a mesma URL, por pouco tempo, para nunca
 * aparecer numa visita posterior.
 */
export const HISTORY_REFRESH_KEY = "alma-azul:historico:releitura";
export const HISTORY_REFRESH_MAX_AGE_MS = 15_000;

export type HistoryRefreshNote = { url: string; message: string | null; scrollY: number; at: number };

export function readHistoryRefresh(raw: string | null, currentUrl: string, now: number): HistoryRefreshNote | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const note = plainObject(value);
  if (!note || note.url !== currentUrl || typeof note.at !== "number" || now - note.at < 0 || now - note.at > HISTORY_REFRESH_MAX_AGE_MS) return null;
  const message = typeof note.message === "string" && note.message.length <= 400 ? note.message : null;
  const scrollY = typeof note.scrollY === "number" && Number.isFinite(note.scrollY) && note.scrollY >= 0 ? note.scrollY : 0;
  return { url: currentUrl, message, scrollY, at: note.at };
}

// --- Resultado das escritas visto do navegador ------------------------------------------

export const UNKNOWN_RESULT_MESSAGE =
  "Não foi possível confirmar o resultado da operação. Confira o estado atual da turma antes de tentar novamente.";

export type MutationResponse =
  | { kind: "ok"; body: Record<string, unknown> }
  /** O servidor respondeu e recusou: nada foi gravado (a RPC desfaz tudo na recusa). */
  | { kind: "refused"; status: number; body: Record<string, unknown> }
  /** Sem resposta confiável: a gravação pode ter sido confirmada antes da queda. */
  | { kind: "unknown" };

/**
 * Classifica a resposta de uma escrita. `status` null = a requisição falhou
 * (sem rede, conexão cortada, resposta que não chegou).
 *
 * Só uma recusa explícita (4xx) permite dizer "nada foi gravado". Falha de
 * rede, 5xx (inclusive 502/504 de borda, que podem vir depois do commit), 408
 * e 2xx sem o corpo esperado são **desconhecidos**: a tela não afirma nada,
 * consulta o estado atual e nunca repete a gravação sozinha. A revisão e a
 * impressão digital antigas continuam valendo — se a gravação tiver sido
 * confirmada, uma repetição manual com elas é recusada como conflito, sem
 * duplicar vínculo, fotografia ou observação.
 */
export function classifyMutationResponse(status: number | null, body: unknown, expectedKey: string): MutationResponse {
  const json = plainObject(body);
  if (status === null || status >= 500 || status === 408) return { kind: "unknown" };
  if (status >= 200 && status < 300) return json && expectedKey in json ? { kind: "ok", body: json } : { kind: "unknown" };
  if (status >= 400) return { kind: "refused", status, body: json ?? {} };
  return { kind: "unknown" };
}

/** fetch + classificação, sem nunca repetir a requisição. */
export async function sendHistoryMutation(url: string, method: "PUT" | "POST", payload: unknown, expectedKey: string, send: typeof fetch = fetch): Promise<MutationResponse> {
  let response: Response;
  try {
    response = await send(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(payload), cache: "no-store" });
  } catch {
    return { kind: "unknown" };
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return classifyMutationResponse(response.status, body, expectedKey);
}

// --- Validação: o que a tela mostra depois de uma recusa por mudança ---------------------

/** Tudo de que a validação depende, numa peça só — trocada inteira quando o banco devolve estado novo. */
export type OutcomeView = {
  live: HistoryWriteState["live"];
  evidence: HistoryWriteState["evidence"];
  sessionStatus: string;
  outcome: "HELD" | "NOT_HELD" | null;
  notHeldReason: string | null;
  revision: number;
  dataChangedSinceValidation: boolean;
};

export function outcomeViewFromState(state: HistoryWriteState): OutcomeView {
  return {
    live: { ...state.live },
    evidence: { ...state.evidence },
    sessionStatus: state.sessionStatus,
    outcome: state.outcome,
    notHeldReason: state.notHeldReason,
    revision: state.revisions.outcome,
    dataChangedSinceValidation: state.dataChangedSinceValidation,
  };
}

/**
 * Depois de `SESSION_DATA_CHANGED` ou `SESSION_OUTCOME_CHANGED`, a tela passa a
 * usar **só** o estado novo devolvido pelo banco (números, impressão digital,
 * evidências, status comercial, situação e revisão) — nenhum aviso é calculado
 * com o que foi lido antes. A confirmação sempre é desfeita.
 *
 * - Só números mudaram (mesma revisão da situação): continua na conferência,
 *   com a mesma escolha, e pede a confirmação de novo.
 * - A situação mudou (outra pessoa validou/revisou) ou a turma foi cancelada
 *   com "Realizada" escolhida: volta à escolha. A escolha é mantida quando ainda
 *   faz sentido; "Realizada" numa turma cancelada é desfeita.
 */
export function outcomeAfterChange(
  previous: OutcomeView,
  state: HistoryWriteState,
  chosen: "HELD" | "NOT_HELD" | null,
): { view: OutcomeView; step: "choose" | "confirm"; chosen: "HELD" | "NOT_HELD" | null; outcomeChanged: boolean } {
  const view = outcomeViewFromState(state);
  const outcomeChanged = view.revision !== previous.revision || view.outcome !== previous.outcome;
  const cancelledHeld = chosen === "HELD" && view.sessionStatus === "CANCELLED";
  return {
    view,
    step: outcomeChanged || cancelledHeld ? "choose" : "confirm",
    chosen: cancelledHeld ? null : chosen,
    outcomeChanged,
  };
}
