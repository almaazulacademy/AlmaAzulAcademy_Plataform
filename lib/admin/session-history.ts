/**
 * Histórico de Experiências no painel (F2): ativação, filtros da URL, leitura
 * da resposta do banco e indicadores.
 *
 * Sem Next e sem Supabase de propósito — é o que permite cobrir cada regra com o
 * runner nativo do Node. Quem fala com o banco é `session-history-data.ts`.
 *
 * Toda conta continua no banco (`admin_session_history_list`, F1): situação de
 * cada turma, contagens ao vivo e os KPIs do recorte inteiro. Aqui só se lê o
 * que ele devolveu, se valida o formato e se combinam os totais que ele já
 * calculou (por exemplo, "sem validação" = com presença registrada + sem presença positiva registrada).
 */

import { SESSION_TIME_ZONE } from "../sessions/date-time.ts";

// --- Ativação -----------------------------------------------------------------

/**
 * A área só existe quando `SESSION_HISTORY_ADMIN_ENABLED=true`.
 *
 * Publicar o código não ativa nada: sem a variável, o item some do menu e a
 * rota responde 404 — inclusive para quem digita o endereço. É variável de
 * servidor, nunca `NEXT_PUBLIC_`.
 */
export function isSessionHistoryAdminEnabled(env: Record<string, string | undefined> = process.env) {
  return (env.SESSION_HISTORY_ADMIN_ENABLED ?? "").trim().toLowerCase() === "true";
}

export const SESSION_HISTORY_PATH = "/admin/historico";

/**
 * F3 — detalhamento da turma (`/admin/historico/[sessionId]`). Independente da
 * escrita; exige a flag principal. Padrão desligada.
 */
export function isSessionHistoryDetailEnabled(env: Record<string, string | undefined> = process.env) {
  return isSessionHistoryAdminEnabled(env) && (env.SESSION_HISTORY_DETAIL_ENABLED ?? "").trim().toLowerCase() === "true";
}

/**
 * F3 — escritas do histórico (instrutores, situação, observações). Exige a
 * flag principal. A edição rápida de instrutores na listagem depende só desta;
 * as escritas da página de detalhe exigem também `isSessionHistoryDetailEnabled`.
 * Padrão desligada.
 */
export function isSessionHistoryWriteEnabled(env: Record<string, string | undefined> = process.env) {
  return isSessionHistoryAdminEnabled(env) && (env.SESSION_HISTORY_WRITE_ENABLED ?? "").trim().toLowerCase() === "true";
}

/** Só ADMIN escreve no histórico; o banco confere de novo (`is_active_owner_admin`). */
export function canWriteSessionHistory(role: string) {
  return role === "ADMIN";
}

// --- Situação -------------------------------------------------------------------

/** Os estados que o banco devolve em `situation` (F1). Nada é classificado aqui. */
export const HISTORY_SITUATIONS = [
  "HELD",
  "NOT_HELD",
  "ENDED_WITH_PRESENCE",
  "ENDED_PENDING",
  "CANCELLED",
  "IN_PROGRESS",
  "SCHEDULED",
] as const;
export type HistorySituation = (typeof HISTORY_SITUATIONS)[number];

export const HISTORY_SITUATION_LABELS: Record<HistorySituation, string> = {
  HELD: "Realizada",
  NOT_HELD: "Não realizada",
  ENDED_WITH_PRESENCE: "Encerrada com presença registrada",
  ENDED_PENDING: "Encerrada aguardando validação",
  CANCELLED: "Cancelada",
  IN_PROGRESS: "Em andamento",
  SCHEDULED: "Agendada",
};

/** Vocabulário da URL (`?situacao=`), em português como o resto do painel. */
export const HISTORY_SITUATION_PARAMS: Record<string, HistorySituation> = {
  realizada: "HELD",
  "nao-realizada": "NOT_HELD",
  "com-presenca": "ENDED_WITH_PRESENCE",
  aguardando: "ENDED_PENDING",
  cancelada: "CANCELLED",
  "em-andamento": "IN_PROGRESS",
  agendada: "SCHEDULED",
};

const SITUATION_TO_PARAM = Object.fromEntries(
  Object.entries(HISTORY_SITUATION_PARAMS).map(([param, situation]) => [situation, param]),
) as Record<HistorySituation, string>;

export const NOT_HELD_REASON_LABELS: Record<string, string> = {
  WEATHER: "Clima",
  NO_PARTICIPANTS: "Sem participantes",
  LOW_DEMAND: "Baixa procura",
  OPERATIONAL: "Operacional",
  OTHER: "Outro motivo",
};

// --- Filtros da URL -----------------------------------------------------------

export const HISTORY_PAGE_SIZES = [25, 50, 100] as const;
export type HistoryPageSize = (typeof HISTORY_PAGE_SIZES)[number];
export const HISTORY_DEFAULT_PAGE_SIZE: HistoryPageSize = 25;
/** `p_offset` aceita até 100000 (F1). */
export const HISTORY_MAX_OFFSET = 100000;
/** Janela padrão: os últimos 30 dias, contando hoje, no dia de Brasília. */
export const HISTORY_DEFAULT_DAYS = 30;

export type HistoryScope = "ENDED" | "ALL";
export type HistoryPeriod = "LAST_30" | "MONTH" | "CUSTOM" | "ALL";

export const HISTORY_PERIOD_PARAMS: Record<string, HistoryPeriod> = {
  "30dias": "LAST_30",
  mes: "MONTH",
  personalizado: "CUSTOM",
  tudo: "ALL",
};
const PERIOD_TO_PARAM = Object.fromEntries(
  Object.entries(HISTORY_PERIOD_PARAMS).map(([param, period]) => [period, param]),
) as Record<HistoryPeriod, string>;

export type HistoryFilters = {
  scope: HistoryScope;
  period: HistoryPeriod;
  /** AAAA-MM, só com `period = MONTH`. */
  month: string;
  /** AAAA-MM-DD, só com `period = CUSTOM`. Um dos dois pode faltar. */
  from: string;
  to: string;
  /** Slug da base, como no resto do painel. */
  base: string;
  experienceId: string;
  instructorId: string;
  situation: HistorySituation | "";
  withoutInstructor: boolean;
  page: number;
  pageSize: HistoryPageSize;
};

/** O que a página mostra quando a URL pediu algo que não dá para usar. */
export type HistoryFilterNotice = "INVALID_PERIOD" | "INVALID_OPTION" | "PAGE_LIMIT";

export type HistoryFilterOptions = {
  bases: ReadonlyArray<{ slug: string; id: string }>;
  experienceIds: ReadonlyArray<string>;
  /** null = a lista de instrutores não pôde ser lida; o filtro fica desligado. */
  instructorIds: ReadonlyArray<string> | null;
};

type SearchParams = Record<string, string | string[] | undefined>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

function param(params: SearchParams, key: string) {
  const value = params[key];
  return typeof value === "string" ? value.trim() : "";
}

/** Data de calendário válida (rejeita 2026-02-30). */
export function isCalendarDate(value: string) {
  const match = DAY.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 2000 || year > 2100) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isMonth(value: string) {
  const match = MONTH.exec(value);
  return Boolean(match) && Number(match![1]) >= 2000 && Number(match![1]) <= 2100;
}

/** Hoje no dia de Brasília (AAAA-MM-DD), qualquer que seja o fuso do servidor. */
export function historyToday(now: Date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: SESSION_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Soma dias a uma data de calendário, sem passar por fuso. */
export function addDays(day: string, days: number) {
  const [year, month, date] = day.split("-").map(Number);
  const result = new Date(Date.UTC(year, month - 1, date + days));
  return result.toISOString().slice(0, 10);
}

/** Mês atual em Brasília (AAAA-MM). */
export function historyCurrentMonth(now: Date = new Date()) {
  return historyToday(now).slice(0, 7);
}

export const DEFAULT_HISTORY_FILTERS: Omit<HistoryFilters, "page"> & { page: 1 } = {
  scope: "ENDED",
  period: "LAST_30",
  month: "",
  from: "",
  to: "",
  base: "",
  experienceId: "",
  instructorId: "",
  situation: "",
  withoutInstructor: false,
  page: 1,
  pageSize: HISTORY_DEFAULT_PAGE_SIZE,
};

/**
 * Lê os filtros da URL. Tudo é validado aqui, no servidor: um valor que não
 * existe nas opções carregadas (base, experiência, instrutor) é descartado, e
 * período inválido volta ao padrão — sempre com um aviso para a página mostrar.
 */
export function parseHistoryFilters(params: SearchParams, options: HistoryFilterOptions): { filters: HistoryFilters; notices: HistoryFilterNotice[] } {
  const notices = new Set<HistoryFilterNotice>();

  const scopeParam = param(params, "escopo");
  const scope: HistoryScope = scopeParam === "todas" ? "ALL" : "ENDED";
  if (scopeParam && scopeParam !== "todas" && scopeParam !== "encerradas") notices.add("INVALID_OPTION");

  const periodParam = param(params, "periodo");
  let period: HistoryPeriod = HISTORY_PERIOD_PARAMS[periodParam] ?? "LAST_30";
  if (periodParam && !HISTORY_PERIOD_PARAMS[periodParam]) notices.add("INVALID_PERIOD");

  let month = "";
  let from = "";
  let to = "";
  if (period === "MONTH") {
    month = param(params, "mes");
    if (!isMonth(month)) {
      period = "LAST_30";
      month = "";
      notices.add("INVALID_PERIOD");
    }
  } else if (period === "CUSTOM") {
    from = param(params, "de");
    to = param(params, "ate");
    const fromOk = from === "" || isCalendarDate(from);
    const toOk = to === "" || isCalendarDate(to);
    if (!fromOk || !toOk || (from === "" && to === "") || (from && to && from > to)) {
      period = "LAST_30";
      from = "";
      to = "";
      notices.add("INVALID_PERIOD");
    }
  }

  const baseParam = param(params, "base");
  const base = options.bases.some((item) => item.slug === baseParam) ? baseParam : "";
  if (baseParam && !base) notices.add("INVALID_OPTION");

  const experienceParam = param(params, "experiencia").toLowerCase();
  const experienceId = UUID.test(experienceParam) && options.experienceIds.includes(experienceParam) ? experienceParam : "";
  if (experienceParam && !experienceId) notices.add("INVALID_OPTION");

  const instructorParam = param(params, "instrutor").toLowerCase();
  const instructorId = options.instructorIds && UUID.test(instructorParam) && options.instructorIds.includes(instructorParam) ? instructorParam : "";
  if (instructorParam && !instructorId) notices.add("INVALID_OPTION");

  const situationParam = param(params, "situacao");
  const situation = HISTORY_SITUATION_PARAMS[situationParam] ?? "";
  if (situationParam && !situation) notices.add("INVALID_OPTION");

  const withoutParam = param(params, "sem-instrutor");
  const withoutInstructor = withoutParam === "1";
  if (withoutParam && withoutParam !== "1") notices.add("INVALID_OPTION");

  const sizeParam = Number.parseInt(param(params, "por-pagina"), 10);
  const pageSize = (HISTORY_PAGE_SIZES as readonly number[]).includes(sizeParam) ? (sizeParam as HistoryPageSize) : HISTORY_DEFAULT_PAGE_SIZE;
  if (param(params, "por-pagina") && pageSize !== sizeParam) notices.add("INVALID_OPTION");

  const pageParam = param(params, "pagina");
  const requested = /^\d{1,7}$/.test(pageParam) ? Number(pageParam) : 1;
  const maxPage = historyMaxPage(pageSize);
  let page = requested >= 1 ? requested : 1;
  if (page > maxPage) {
    page = maxPage;
    notices.add("PAGE_LIMIT");
  }
  if (pageParam && !/^\d{1,7}$/.test(pageParam)) notices.add("INVALID_OPTION");

  return {
    filters: { scope, period, month, from, to, base, experienceId, instructorId, situation, withoutInstructor, page, pageSize },
    notices: [...notices],
  };
}

/** Maior página que o banco aceita para o tamanho escolhido (`offset <= 100000`). */
export function historyMaxPage(pageSize: number) {
  return Math.floor(HISTORY_MAX_OFFSET / pageSize) + 1;
}

/** O intervalo de dias (Brasília) que o filtro de período pede. */
export function historyDateRange(filters: Pick<HistoryFilters, "period" | "month" | "from" | "to">, now: Date = new Date()) {
  switch (filters.period) {
    case "ALL":
      return { from: null, to: null, month: null };
    case "MONTH":
      return { from: null, to: null, month: filters.month };
    case "CUSTOM":
      return { from: filters.from || null, to: filters.to || null, month: null };
    case "LAST_30":
    default: {
      const today = historyToday(now);
      return { from: addDays(today, -(HISTORY_DEFAULT_DAYS - 1)), to: today, month: null };
    }
  }
}

/** Os filtros no formato que `admin_session_history_list` aceita (chave desconhecida é recusada lá). */
export function historyRpcFilters(filters: HistoryFilters, baseId: string | null, now: Date = new Date()) {
  const range = historyDateRange(filters, now);
  const rpc: Record<string, string | boolean> = { scope: filters.scope };
  if (range.month) rpc.month = range.month;
  if (range.from) rpc.from = range.from;
  if (range.to) rpc.to = range.to;
  if (baseId) rpc.baseId = baseId;
  if (filters.experienceId) rpc.experienceId = filters.experienceId;
  if (filters.instructorId) rpc.instructorId = filters.instructorId;
  if (filters.situation) rpc.situation = filters.situation;
  if (filters.withoutInstructor) rpc.withoutInstructor = true;
  return rpc;
}

export function historyOffset(filters: Pick<HistoryFilters, "page" | "pageSize">) {
  return Math.min(HISTORY_MAX_OFFSET, (Math.max(1, filters.page) - 1) * filters.pageSize);
}

/**
 * Endereço da lista com os filtros atuais. Só ids e códigos: nenhum dado
 * pessoal vai para a URL. Padrões não aparecem, para o endereço ficar curto.
 * Sem `page`, volta à primeira página (o que se quer ao mudar um filtro).
 */
export function historyHref(filters: HistoryFilters, overrides: Partial<HistoryFilters> = {}) {
  const next = { ...filters, page: 1, ...overrides };
  const search = new URLSearchParams();
  if (next.scope === "ALL") search.set("escopo", "todas");
  if (next.period !== "LAST_30") search.set("periodo", PERIOD_TO_PARAM[next.period]);
  if (next.period === "MONTH" && next.month) search.set("mes", next.month);
  if (next.period === "CUSTOM" && next.from) search.set("de", next.from);
  if (next.period === "CUSTOM" && next.to) search.set("ate", next.to);
  if (next.base) search.set("base", next.base);
  if (next.experienceId) search.set("experiencia", next.experienceId);
  if (next.instructorId) search.set("instrutor", next.instructorId);
  if (next.situation) search.set("situacao", SITUATION_TO_PARAM[next.situation]);
  if (next.withoutInstructor) search.set("sem-instrutor", "1");
  if (next.pageSize !== HISTORY_DEFAULT_PAGE_SIZE) search.set("por-pagina", String(next.pageSize));
  if (next.page > 1) search.set("pagina", String(next.page));
  const query = search.toString();
  return query ? `${SESSION_HISTORY_PATH}?${query}` : SESSION_HISTORY_PATH;
}

/**
 * Rascunho do formulário de filtros: os valores como aparecem nos campos (os
 * mesmos códigos da URL). Nasce dos filtros que o servidor validou e só vira
 * URL em `historyDraftHref`.
 */
export type HistoryFilterDraft = {
  period: "30dias" | "mes" | "personalizado" | "tudo";
  /** AAAA-MM. Sem mês na URL, o campo sugere o mês corrente. */
  month: string;
  from: string;
  to: string;
  scope: "encerradas" | "todas";
  base: string;
  experienceId: string;
  instructorId: string;
  /** Código da situação na URL (`realizada`, `cancelada`...), ou vazio. */
  situation: string;
  withoutInstructor: boolean;
  /** "25", "50" ou "100". */
  pageSize: string;
};

export function historyDraftFromFilters(filters: Omit<HistoryFilters, "page">, currentMonth: string): HistoryFilterDraft {
  return {
    period: PERIOD_TO_PARAM[filters.period] as HistoryFilterDraft["period"],
    month: filters.month || currentMonth,
    from: filters.from,
    to: filters.to,
    scope: filters.scope === "ALL" ? "todas" : "encerradas",
    base: filters.base,
    experienceId: filters.experienceId,
    instructorId: filters.instructorId,
    situation: filters.situation ? SITUATION_TO_PARAM[filters.situation] : "",
    withoutInstructor: filters.withoutInstructor,
    pageSize: String(filters.pageSize),
  };
}

/**
 * URL canônica do rascunho: a mesma regra de `historyHref` — sem parâmetro
 * vazio, sem padrão, campos de outro período descartados e sempre a primeira
 * página. O servidor valida tudo de novo ao abrir a URL.
 */
export function historyDraftHref(draft: HistoryFilterDraft) {
  const period = HISTORY_PERIOD_PARAMS[draft.period] ?? "LAST_30";
  const size = Number.parseInt(draft.pageSize, 10);
  return historyHref({
    scope: draft.scope === "todas" ? "ALL" : "ENDED",
    period,
    month: period === "MONTH" ? draft.month : "",
    from: period === "CUSTOM" ? draft.from : "",
    to: period === "CUSTOM" ? draft.to : "",
    base: draft.base,
    experienceId: draft.experienceId,
    instructorId: draft.instructorId,
    situation: HISTORY_SITUATION_PARAMS[draft.situation] ?? "",
    withoutInstructor: draft.withoutInstructor,
    page: 1,
    pageSize: (HISTORY_PAGE_SIZES as readonly number[]).includes(size) ? (size as HistoryPageSize) : HISTORY_DEFAULT_PAGE_SIZE,
  });
}

/** Algum filtro diferente do padrão (para mostrar "Limpar"). */
export function historyHasFilters(filters: HistoryFilters) {
  return historyHref({ ...filters, page: 1, pageSize: HISTORY_DEFAULT_PAGE_SIZE }) !== SESSION_HISTORY_PATH;
}

export function historyPageCount(total: number, pageSize: number) {
  return Math.max(1, Math.ceil(Math.max(0, total) / pageSize));
}

/** Rótulo legível do período, para o resumo acima da lista. */
export function historyPeriodLabel(filters: HistoryFilters, now: Date = new Date()) {
  const range = historyDateRange(filters, now);
  const day = (value: string) => value.split("-").reverse().join("/");
  if (filters.period === "ALL") return "todo o histórico";
  if (filters.period === "MONTH" && range.month) {
    const [year, month] = range.month.split("-").map(Number);
    const name = new Intl.DateTimeFormat("pt-BR", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, 1)));
    return `${name} de ${year}`;
  }
  if (range.from && range.to) return `${day(range.from)} a ${day(range.to)}`;
  if (range.from) return `a partir de ${day(range.from)}`;
  if (range.to) return `até ${day(range.to)}`;
  return "todo o histórico";
}

// --- Resposta do banco ----------------------------------------------------------

export type HistoryInstructor = {
  userId: string;
  displayName: string;
  isActive: boolean;
  role: "LEAD" | "ASSISTANT" | null;
};

export type HistoryRow = {
  sessionId: string;
  startsAt: string;
  endsAt: string;
  durationMinutes: number;
  experienceId: string;
  experienceTitle: string;
  baseId: string | null;
  baseName: string | null;
  sessionStatus: string;
  capacity: number;
  situation: HistorySituation;
  outcome: "HELD" | "NOT_HELD" | null;
  notHeldReason: string | null;
  validatedAt: string | null;
  snapshotVersion: number | null;
  dataChangedSinceValidation: boolean;
  live: {
    confirmedReservations: number;
    confirmedParticipants: number;
    presentParticipants: number;
    registeredAbsences: number;
    participantsWithoutInfo: number;
  };
  instructors: HistoryInstructor[];
  hasNotes: boolean;
  /** Revisão dos instrutores (controle otimista da F3); null se o banco não a mandou. */
  instructorsRevision: number | null;
};

export type HistoryKpis = {
  sessions: number;
  bySituation: Record<HistorySituation, number>;
  withoutInstructor: number;
  validated: number;
  confirmedReservations: number;
  confirmedParticipants: number;
  presentParticipants: number;
  registeredAbsences: number;
  participantsWithoutInfo: number;
  capacity: number;
  /** Do banco: confirmados ÷ capacidade somada do recorte; null sem capacidade. */
  occupancyPercent: number | null;
};

export type HistoryPage = {
  total: number;
  limit: number;
  offset: number;
  kpis: HistoryKpis;
  rows: HistoryRow[];
};

/** A resposta não tem o formato do contrato da F1. Nunca mostrar meio resultado. */
export class HistoryResponseError extends Error {
  constructor(where: string) {
    super(`HISTORY_MALFORMED_RESPONSE: ${where}`);
    this.name = "HistoryResponseError";
  }
}

type Json = Record<string, unknown>;

function record(value: unknown, where: string): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HistoryResponseError(where);
  return value as Json;
}

function count(value: unknown, where: string) {
  // jsonb devolve número; PostgREST mantém. Aceita só inteiro não negativo.
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new HistoryResponseError(where);
  return value;
}

function text(value: unknown, where: string) {
  if (typeof value !== "string") throw new HistoryResponseError(where);
  return value;
}

function optionalText(value: unknown, where: string) {
  if (value === null || value === undefined) return null;
  return text(value, where);
}

function uuid(value: unknown, where: string) {
  const result = text(value, where);
  if (!UUID.test(result)) throw new HistoryResponseError(where);
  return result.toLowerCase();
}

function timestamp(value: unknown, where: string) {
  const result = text(value, where);
  if (Number.isNaN(Date.parse(result))) throw new HistoryResponseError(where);
  return result;
}

function optionalTimestamp(value: unknown, where: string) {
  if (value === null || value === undefined) return null;
  return timestamp(value, where);
}

function bool(value: unknown, where: string) {
  if (typeof value !== "boolean") throw new HistoryResponseError(where);
  return value;
}

function situationOf(value: unknown, where: string): HistorySituation {
  if (typeof value !== "string" || !(HISTORY_SITUATIONS as readonly string[]).includes(value)) throw new HistoryResponseError(where);
  return value as HistorySituation;
}

function revisionOf(value: unknown, where: string): number | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const instructors = (value as Json).instructors;
  return instructors === undefined || instructors === null ? null : count(instructors, `${where}.instructors`);
}

function parseInstructor(value: unknown, where: string): HistoryInstructor {
  const row = record(value, where);
  const role = row.role === null || row.role === undefined ? null : row.role;
  if (role !== null && role !== "LEAD" && role !== "ASSISTANT") throw new HistoryResponseError(`${where}.role`);
  return {
    userId: uuid(row.userId, `${where}.userId`),
    displayName: text(row.displayName, `${where}.displayName`),
    isActive: bool(row.isActive, `${where}.isActive`),
    role,
  };
}

/**
 * Lê uma linha copiando só os campos conhecidos. Um campo novo que o banco
 * venha a devolver não chega à tela sem passar por aqui — inclusive dado
 * pessoal, que esta lista nunca recebe.
 */
function parseRow(value: unknown, index: number): HistoryRow {
  const where = `rows[${index}]`;
  const row = record(value, where);
  const live = record(row.live, `${where}.live`);
  const outcome = row.outcome === null || row.outcome === undefined ? null : row.outcome;
  if (outcome !== null && outcome !== "HELD" && outcome !== "NOT_HELD") throw new HistoryResponseError(`${where}.outcome`);
  const snapshotVersion = row.snapshotVersion === null || row.snapshotVersion === undefined ? null : count(row.snapshotVersion, `${where}.snapshotVersion`);
  if (!Array.isArray(row.instructors)) throw new HistoryResponseError(`${where}.instructors`);
  const parsed: HistoryRow = {
    sessionId: uuid(row.sessionId, `${where}.sessionId`),
    startsAt: timestamp(row.startsAt, `${where}.startsAt`),
    endsAt: timestamp(row.endsAt, `${where}.endsAt`),
    durationMinutes: count(row.durationMinutes, `${where}.durationMinutes`),
    experienceId: uuid(row.experienceId, `${where}.experienceId`),
    experienceTitle: text(row.experienceTitle, `${where}.experienceTitle`),
    baseId: row.baseId === null || row.baseId === undefined ? null : uuid(row.baseId, `${where}.baseId`),
    baseName: optionalText(row.baseName, `${where}.baseName`),
    sessionStatus: text(row.sessionStatus, `${where}.sessionStatus`),
    capacity: count(row.capacity, `${where}.capacity`),
    situation: situationOf(row.situation, `${where}.situation`),
    outcome,
    notHeldReason: optionalText(row.notHeldReason, `${where}.notHeldReason`),
    validatedAt: optionalTimestamp(row.validatedAt, `${where}.validatedAt`),
    snapshotVersion,
    dataChangedSinceValidation: bool(row.dataChangedSinceValidation, `${where}.dataChangedSinceValidation`),
    live: {
      confirmedReservations: count(live.confirmedReservations, `${where}.live.confirmedReservations`),
      confirmedParticipants: count(live.confirmedParticipants, `${where}.live.confirmedParticipants`),
      presentParticipants: count(live.presentParticipants, `${where}.live.presentParticipants`),
      registeredAbsences: count(live.registeredAbsences, `${where}.live.registeredAbsences`),
      participantsWithoutInfo: count(live.participantsWithoutInfo, `${where}.live.participantsWithoutInfo`),
    },
    instructors: row.instructors.map((item, i) => parseInstructor(item, `${where}.instructors[${i}]`)),
    hasNotes: bool(row.hasNotes, `${where}.hasNotes`),
    instructorsRevision: revisionOf(row.revisions, `${where}.revisions`),
  };
  // Invariante da F1: confirmados = presentes + ausências + sem informação.
  const l = parsed.live;
  if (l.confirmedParticipants !== l.presentParticipants + l.registeredAbsences + l.participantsWithoutInfo) {
    throw new HistoryResponseError(`${where}.live (soma)`);
  }
  return parsed;
}

function parseKpis(value: unknown): HistoryKpis {
  const kpis = record(value, "kpis");
  const raw = record(kpis.bySituation, "kpis.bySituation");
  const bySituation = Object.fromEntries(HISTORY_SITUATIONS.map((situation) => [situation, 0])) as Record<HistorySituation, number>;
  for (const [key, n] of Object.entries(raw)) {
    bySituation[situationOf(key, "kpis.bySituation")] = count(n, `kpis.bySituation.${key}`);
  }
  const occupancy = kpis.occupancyPercent;
  if (occupancy !== null && (typeof occupancy !== "number" || !Number.isFinite(occupancy) || occupancy < 0)) {
    throw new HistoryResponseError("kpis.occupancyPercent");
  }
  const parsed: HistoryKpis = {
    sessions: count(kpis.sessions, "kpis.sessions"),
    bySituation,
    withoutInstructor: count(kpis.withoutInstructor, "kpis.withoutInstructor"),
    validated: count(kpis.validated, "kpis.validated"),
    confirmedReservations: count(kpis.confirmedReservations, "kpis.confirmedReservations"),
    confirmedParticipants: count(kpis.confirmedParticipants, "kpis.confirmedParticipants"),
    presentParticipants: count(kpis.presentParticipants, "kpis.presentParticipants"),
    registeredAbsences: count(kpis.registeredAbsences, "kpis.registeredAbsences"),
    participantsWithoutInfo: count(kpis.participantsWithoutInfo, "kpis.participantsWithoutInfo"),
    capacity: count(kpis.capacity, "kpis.capacity"),
    occupancyPercent: occupancy as number | null,
  };
  const situations = Object.values(bySituation).reduce((sum, n) => sum + n, 0);
  if (situations !== parsed.sessions) throw new HistoryResponseError("kpis.bySituation (soma)");
  if (parsed.confirmedParticipants !== parsed.presentParticipants + parsed.registeredAbsences + parsed.participantsWithoutInfo) {
    throw new HistoryResponseError("kpis (soma de participantes)");
  }
  return parsed;
}

export function parseHistoryPage(value: unknown, expected: { limit: number; offset: number }): HistoryPage {
  const page = record(value, "página");
  if (!Array.isArray(page.rows)) throw new HistoryResponseError("rows");
  const parsed: HistoryPage = {
    total: count(page.total, "total"),
    limit: count(page.limit, "limit"),
    offset: count(page.offset, "offset"),
    kpis: parseKpis(page.kpis),
    rows: page.rows.map(parseRow),
  };
  if (parsed.limit !== expected.limit || parsed.offset !== expected.offset) throw new HistoryResponseError("paginação");
  if (parsed.rows.length > parsed.limit) throw new HistoryResponseError("rows (tamanho)");
  if (parsed.kpis.sessions !== parsed.total) throw new HistoryResponseError("kpis.sessions");
  return parsed;
}

// --- Indicadores --------------------------------------------------------------

export type HistoryIndicators = {
  /** Turmas encerradas que não foram canceladas sem validação: realizadas, não realizadas e sem validação. */
  ended: number;
  held: number;
  notHeld: number;
  /** Encerradas sem validação do admin (com presença registrada e sem presença positiva registrada). */
  pendingValidation: number;
  pendingWithPresence: number;
  pendingWithoutPresence: number;
  cancelled: number;
  inProgress: number;
  scheduled: number;
  withoutInstructor: number;
  confirmedParticipants: number;
  presentParticipants: number;
  registeredAbsences: number;
  participantsWithoutInfo: number;
  /** presentes + ausências registradas: as pessoas com presença conhecida. */
  knownPresence: number;
  /**
   * Comparecimento = presentes ÷ (presentes + ausências registradas).
   * Só sobre quem tem presença registrada; "sem informação" fica de fora do
   * denominador. null quando ninguém tem presença registrada — nunca 0%.
   */
  attendancePercent: number | null;
  /** Quanto dos confirmados tem presença conhecida. null sem confirmados. */
  presenceCoveragePercent: number | null;
  /** Do banco. null quando a capacidade somada é zero. */
  occupancyPercent: number | null;
  capacity: number;
};

function percent(part: number, whole: number) {
  return whole > 0 ? Math.round((1000 * part) / whole) / 10 : null;
}

/** Combina os KPIs que o banco calculou sobre o recorte inteiro. Nenhum dado de página entra aqui. */
export function historyIndicators(kpis: HistoryKpis): HistoryIndicators {
  const s = kpis.bySituation;
  const pendingValidation = s.ENDED_WITH_PRESENCE + s.ENDED_PENDING;
  const knownPresence = kpis.presentParticipants + kpis.registeredAbsences;
  return {
    ended: s.HELD + s.NOT_HELD + pendingValidation,
    held: s.HELD,
    notHeld: s.NOT_HELD,
    pendingValidation,
    pendingWithPresence: s.ENDED_WITH_PRESENCE,
    pendingWithoutPresence: s.ENDED_PENDING,
    cancelled: s.CANCELLED,
    inProgress: s.IN_PROGRESS,
    scheduled: s.SCHEDULED,
    withoutInstructor: kpis.withoutInstructor,
    confirmedParticipants: kpis.confirmedParticipants,
    presentParticipants: kpis.presentParticipants,
    registeredAbsences: kpis.registeredAbsences,
    participantsWithoutInfo: kpis.participantsWithoutInfo,
    knownPresence,
    attendancePercent: percent(kpis.presentParticipants, knownPresence),
    presenceCoveragePercent: percent(knownPresence, kpis.confirmedParticipants),
    occupancyPercent: kpis.occupancyPercent,
    capacity: kpis.capacity,
  };
}

/** "87,5%" ou "—" (sem base para calcular). */
export function formatHistoryPercent(value: number | null) {
  return value === null ? "—" : `${value.toLocaleString("pt-BR", { minimumFractionDigits: 0, maximumFractionDigits: 1 })}%`;
}

export function formatHistoryDuration(minutes: number) {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

// --- Instrutores para o filtro --------------------------------------------------

export type HistoryInstructorOption = { userId: string; displayName: string; isActive: boolean; role: "ADMIN" | "INSTRUCTOR" };

/**
 * Opções do filtro de instrutor, a partir de `admin_users` (id, nome, papel e
 * status — nunca e-mail). Entram ADMIN e INSTRUCTOR, ativos ou desativados:
 * quem foi desativado continua com os vínculos antigos e precisa ser
 * encontrável. Ativos primeiro, depois por nome.
 */
export function parseHistoryInstructorOptions(value: unknown): HistoryInstructorOption[] {
  if (!Array.isArray(value)) throw new HistoryResponseError("instrutores");
  return value
    .map((item, index) => {
      const row = record(item, `instrutores[${index}]`);
      const role = row.role;
      if (role !== "ADMIN" && role !== "INSTRUCTOR") return null;
      return {
        userId: uuid(row.user_id, `instrutores[${index}].user_id`),
        displayName: text(row.display_name, `instrutores[${index}].display_name`).trim() || "Sem nome",
        isActive: bool(row.is_active, `instrutores[${index}].is_active`),
        role,
      } satisfies HistoryInstructorOption;
    })
    .filter((item): item is HistoryInstructorOption => item !== null)
    .sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.displayName.localeCompare(b.displayName, "pt-BR"));
}

// --- Erros ----------------------------------------------------------------------

/** O que a página diz quando a leitura falha. Nunca o texto cru do banco. */
export function historyLoadError(error: unknown): { title: string; description: string } {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("PGRST202") || /Could not find the function|function public\.admin_session_history_list\(.*\) does not exist/i.test(message)) {
    return { title: "O Histórico de Experiências ainda não está disponível neste banco.", description: "A migration 202612110001 precisa estar aplicada no Supabase." };
  }
  if (message.includes("ADMIN_FORBIDDEN")) {
    return { title: "Seu acesso administrativo não está ativo.", description: "Entre novamente ou fale com a administração da Alma Azul." };
  }
  if (message.includes("HISTORY_INVALID_FILTERS") || message.includes("HISTORY_INVALID_PAGE")) {
    return { title: "Não foi possível aplicar estes filtros.", description: "Limpe os filtros e tente de novo." };
  }
  if (message.includes("HISTORY_MALFORMED_RESPONSE")) {
    return { title: "O banco devolveu uma resposta inesperada.", description: "Nada foi exibido para não mostrar números incompletos. Tente novamente em instantes." };
  }
  return { title: "Não foi possível carregar o histórico.", description: "Tente novamente em instantes. Se continuar, confira a configuração do Supabase." };
}
