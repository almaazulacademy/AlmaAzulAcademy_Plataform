/**
 * Relatório dos instrutores (F5): ativação, filtros da URL, contas e CSV.
 *
 * Só leitura e sem Next nem Supabase, para cobrir cada regra com o runner do
 * Node. As contas partem de `ReportActivity`, um formato neutro: hoje só as
 * experiências do site viram atividade; as aulas regulares poderão entrar no
 * futuro com outra `source`, sem refazer os totais. Nada aqui calcula
 * remuneração.
 */

import { SESSION_HISTORY_PATH, addDays, historyCurrentMonth, historyToday, isCalendarDate, isSessionHistoryDetailEnabled, type HistoryRow } from "./session-history.ts";
import { SESSION_TIME_ZONE } from "../sessions/date-time.ts";

// --- Ativação -----------------------------------------------------------------

export const INSTRUCTOR_REPORT_PATH = `${SESSION_HISTORY_PATH}/instrutores`;
export const INSTRUCTOR_REPORT_EXPORT_PATH = "/api/admin/instructor-report";

/** Exige o histórico e o detalhe ligados. Desligada, a página e a exportação respondem 404. */
export function isInstructorReportEnabled(env: Record<string, string | undefined> = process.env) {
  return isSessionHistoryDetailEnabled(env) && (env.SESSION_HISTORY_INSTRUCTOR_REPORT_ENABLED ?? "").trim().toLowerCase() === "true";
}

// --- Atividades ---------------------------------------------------------------

export type ReportStatus = "HELD" | "NOT_HELD" | "PENDING" | "CANCELLED";
export const REPORT_STATUS_LABELS: Record<ReportStatus, string> = {
  HELD: "Realizada",
  NOT_HELD: "Não realizada",
  PENDING: "A validar",
  CANCELLED: "Cancelada sem validação",
};

export type ReportNumbers = { confirmed: number; present: number; absent: number; noInfo: number };

export type ReportActivity = {
  source: "EXPERIENCE";
  id: string;
  startsAt: string;
  minutes: number;
  baseId: string | null;
  baseLabel: string;
  typeKey: string;
  typeLabel: string;
  status: ReportStatus;
  notHeldReason: string | null;
  /** Validada: números da fotografia. Sem validação: dados atuais. */
  numbers: ReportNumbers;
  /** Dados atuais, só quando mudaram depois da validação. */
  currentNumbers: ReportNumbers | null;
  instructors: { userId: string; name: string }[];
};

export function reportTypeKey(title: string) {
  return title.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

const liveNumbers = (row: HistoryRow): ReportNumbers => ({
  confirmed: row.live.confirmedParticipants,
  present: row.live.presentParticipants,
  absent: row.live.registeredAbsences,
  noInfo: row.live.participantsWithoutInfo,
});

/** A validação precisa da fotografia à parte só quando os dados mudaram: sem mudança, os dois são iguais (mesma impressão digital). */
export const needsSnapshot = (row: HistoryRow) => row.outcome !== null && row.dataChangedSinceValidation;

/** Converte as turmas do histórico. `snapshots` traz a fotografia das validadas que mudaram; faltando uma, falha em vez de usar o número errado. */
export function experienceActivities(rows: HistoryRow[], snapshots: ReadonlyMap<string, ReportNumbers>): ReportActivity[] {
  return rows.flatMap((row): ReportActivity[] => {
    if (row.situation === "SCHEDULED" || row.situation === "IN_PROGRESS") return [];
    const live = liveNumbers(row);
    const snapshot = needsSnapshot(row) ? snapshots.get(row.sessionId) : undefined;
    if (needsSnapshot(row) && !snapshot) throw new Error("REPORT_SNAPSHOT_MISSING");
    return [{
      source: "EXPERIENCE",
      id: row.sessionId,
      startsAt: row.startsAt,
      minutes: row.durationMinutes,
      baseId: row.baseId,
      baseLabel: row.baseName ?? "Sem base",
      typeKey: reportTypeKey(row.experienceTitle),
      typeLabel: row.experienceTitle.trim(),
      status: row.outcome ?? (row.situation === "CANCELLED" ? "CANCELLED" : "PENDING"),
      notHeldReason: row.notHeldReason,
      numbers: snapshot ?? live,
      currentNumbers: snapshot ? live : null,
      instructors: row.instructors.map((item) => ({ userId: item.userId, name: item.displayName })),
    }];
  }).sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt) || a.id.localeCompare(b.id));
}

// --- Filtros da URL -----------------------------------------------------------

/** Valor do filtro de instrutor para "sem instrutor vinculado". */
export const NO_INSTRUCTOR = "nenhum";
export const REPORT_MAX_DAYS = 366;
export const REPORT_PAGE_SIZE = 50;

export type ReportFilters = {
  period: "MONTH" | "CUSTOM";
  month: string;
  from: string;
  to: string;
  base: string;
  type: string;
  /** Id da conta, `NO_INSTRUCTOR` ou vazio. */
  instructorId: string;
  status: ReportStatus | "";
  page: number;
};

export type ReportOptions = {
  bases: ReadonlyArray<{ slug: string; id: string; name: string }>;
  types: ReadonlyArray<{ key: string; label: string }>;
  instructors: ReadonlyArray<{ userId: string; displayName: string }>;
};

const STATUS_PARAMS: Record<string, ReportStatus> = { realizada: "HELD", "nao-realizada": "NOT_HELD", "a-validar": "PENDING", cancelada: "CANCELLED" };
export const REPORT_STATUS_OPTIONS = Object.entries(STATUS_PARAMS).map(([value, status]) => ({ value, status, label: REPORT_STATUS_LABELS[status] }));

export function reportTypes(experiences: ReadonlyArray<{ title: string }>) {
  const types = new Map(experiences.map((item) => [reportTypeKey(item.title), item.title.trim()]));
  return [...types].map(([key, label]) => ({ key, label })).sort((a, b) => a.label.localeCompare(b.label, "pt-BR"));
}

const isMonth = (value: string) => /^20\d{2}-(0[1-9]|1[0-2])$/.test(value);

/** Lê e confere tudo no servidor. `invalid` = algum valor foi descartado: a página avisa e a exportação recusa. */
export function parseReportFilters(params: Record<string, string | string[] | undefined>, options: ReportOptions, now: Date = new Date()): { filters: ReportFilters; invalid: boolean } {
  let invalid = false;
  const read = (key: string) => {
    const value = params[key];
    if (Array.isArray(value)) { invalid = true; return ""; }
    return (value ?? "").trim();
  };
  const pick = (key: string, valid: (value: string) => boolean) => {
    const value = read(key);
    if (!value || valid(value)) return value;
    invalid = true;
    return "";
  };

  const filters: ReportFilters = { period: "MONTH", month: historyCurrentMonth(now), from: "", to: "", base: "", type: "", instructorId: "", status: "", page: 1 };
  if (pick("periodo", (value) => value === "mes" || value === "personalizado") === "personalizado") {
    const [from, to] = [read("de"), read("ate")];
    if (isCalendarDate(from) && isCalendarDate(to) && from <= to && to < addDays(from, REPORT_MAX_DAYS)) Object.assign(filters, { period: "CUSTOM", month: "", from, to });
    else invalid = true;
  } else {
    filters.month = pick("mes", isMonth) || filters.month;
  }
  filters.base = pick("base", (value) => options.bases.some((item) => item.slug === value));
  filters.type = pick("tipo", (value) => options.types.some((item) => item.key === value));
  filters.instructorId = pick("instrutor", (value) => value === NO_INSTRUCTOR || options.instructors.some((item) => item.userId === value));
  filters.status = STATUS_PARAMS[pick("situacao", (value) => Object.hasOwn(STATUS_PARAMS, value))] ?? "";
  filters.page = Number(pick("pagina", (value) => /^[1-9]\d{0,3}$/.test(value)) || 1);
  return { filters, invalid };
}

function reportSearch(filters: ReportFilters) {
  const search = new URLSearchParams();
  if (filters.period === "CUSTOM") {
    search.set("periodo", "personalizado");
    search.set("de", filters.from);
    search.set("ate", filters.to);
  } else search.set("mes", filters.month);
  if (filters.base) search.set("base", filters.base);
  if (filters.type) search.set("tipo", filters.type);
  if (filters.instructorId) search.set("instrutor", filters.instructorId);
  const status = REPORT_STATUS_OPTIONS.find((item) => item.status === filters.status)?.value;
  if (status) search.set("situacao", status);
  return search;
}

/** Endereço do relatório: só ids e códigos. Mudar um filtro volta à primeira página. */
export function reportHref(filters: ReportFilters, overrides: Partial<ReportFilters> = {}) {
  const next = { ...filters, page: 1, ...overrides };
  const search = reportSearch(next);
  if (next.page > 1) search.set("pagina", String(next.page));
  return `${INSTRUCTOR_REPORT_PATH}?${search}`;
}

export const REPORT_EXPORTS = ["consolidado", "individual", "detalhado"] as const;
export type ReportExport = (typeof REPORT_EXPORTS)[number];

export function reportExportHref(filters: ReportFilters, kind: ReportExport) {
  const search = reportSearch(filters);
  search.set("arquivo", kind);
  return `${INSTRUCTOR_REPORT_EXPORT_PATH}?${search}`;
}

export function shiftMonth(month: string, by: number) {
  const [year, number] = month.split("-").map(Number);
  return new Date(Date.UTC(year, number - 1 + by, 1)).toISOString().slice(0, 7);
}

export function reportRange(filters: Pick<ReportFilters, "period" | "month" | "from" | "to">) {
  return filters.period === "CUSTOM" ? { from: filters.from, to: filters.to } : { from: `${filters.month}-01`, to: addDays(`${shiftMonth(filters.month, 1)}-01`, -1) };
}

export function monthLabel(month: string) {
  const name = new Intl.DateTimeFormat("pt-BR", { month: "long", timeZone: "UTC" }).format(new Date(`${month}-01T12:00:00Z`));
  return `${name} de ${month.slice(0, 4)}`;
}

const brDay = (day: string) => day.split("-").reverse().join("/");
export function reportPeriodLabel(filters: Pick<ReportFilters, "period" | "month" | "from" | "to">) {
  return filters.period === "CUSTOM" ? `${brDay(filters.from)} a ${brDay(filters.to)}` : monthLabel(filters.month);
}

/** Período inteiro é lido sem os outros filtros; eles entram aqui, para nunca esconderem uma pendência do fechamento. */
export function filterActivities(activities: ReportActivity[], filters: ReportFilters, options: ReportOptions) {
  const baseId = filters.base ? options.bases.find((item) => item.slug === filters.base)?.id ?? "" : null;
  return activities.filter((item) =>
    (baseId === null || item.baseId === baseId)
    && (!filters.type || item.typeKey === filters.type)
    && (!filters.status || item.status === filters.status)
    && (!filters.instructorId
      || (filters.instructorId === NO_INSTRUCTOR ? item.instructors.length === 0 : item.instructors.some((person) => person.userId === filters.instructorId))));
}

// --- Contas -------------------------------------------------------------------

export type ReportTotals = ReportNumbers & {
  /** Só validadas como realizadas; horas e participantes também são só delas. */
  held: number;
  minutes: number;
  /** Realizadas com mais de um instrutor. */
  shared: number;
  heldWithoutInstructor: number;
  pending: number;
  pendingWithBookings: number;
  notHeld: number;
  cancelled: number;
  /** Validadas cujos dados mudaram depois da validação. */
  changed: number;
};

export function reportTotals(activities: ReportActivity[]): ReportTotals {
  const t: ReportTotals = { held: 0, minutes: 0, shared: 0, heldWithoutInstructor: 0, pending: 0, pendingWithBookings: 0, notHeld: 0, cancelled: 0, changed: 0, confirmed: 0, present: 0, absent: 0, noInfo: 0 };
  for (const item of activities) {
    if (item.currentNumbers) t.changed += 1;
    if (item.status === "PENDING") {
      t.pending += 1;
      if (item.numbers.confirmed > 0) t.pendingWithBookings += 1;
    } else if (item.status === "NOT_HELD") t.notHeld += 1;
    else if (item.status === "CANCELLED") t.cancelled += 1;
    else {
      t.held += 1;
      t.minutes += item.minutes;
      if (item.instructors.length > 1) t.shared += 1;
      if (item.instructors.length === 0) t.heldWithoutInstructor += 1;
      for (const key of ["confirmed", "present", "absent", "noInfo"] as const) t[key] += item.numbers[key];
    }
  }
  return t;
}

export type ReportSlice = { key: string; label: string; held: number };

function slices(activities: ReportActivity[], of: (item: ReportActivity) => { key: string; label: string }): ReportSlice[] {
  const map = new Map<string, ReportSlice>();
  for (const item of activities) {
    if (item.status !== "HELD") continue;
    const { key, label } = of(item);
    const slice = map.get(key) ?? { key, label, held: 0 };
    slice.held += 1;
    map.set(key, slice);
  }
  return [...map.values()].sort((a, b) => b.held - a.held || a.label.localeCompare(b.label, "pt-BR"));
}

export const reportByBase = (activities: ReportActivity[]) => slices(activities, (item) => ({ key: item.baseId ?? "", label: item.baseLabel }));
export const reportByType = (activities: ReportActivity[]) => slices(activities, (item) => ({ key: item.typeKey, label: item.typeLabel }));

export type InstructorTotals = { userId: string; name: string; totals: ReportTotals };

/** Uma linha por instrutor. A turma em conjunto entra inteira na linha de cada um: estas linhas não devem ser somadas. */
export function reportByInstructor(activities: ReportActivity[]): InstructorTotals[] {
  const people = new Map<string, { name: string; items: ReportActivity[] }>();
  for (const item of activities) {
    for (const person of item.instructors) {
      const entry = people.get(person.userId) ?? { name: person.name, items: [] };
      entry.items.push(item);
      people.set(person.userId, entry);
    }
  }
  return [...people].map(([userId, { name, items }]) => ({ userId, name, totals: reportTotals(items) }))
    .sort((a, b) => b.totals.held - a.totals.held || a.name.localeCompare(b.name, "pt-BR"));
}

/** Com quem o instrutor dividiu turmas realizadas. */
export function reportPartners(activities: ReportActivity[], userId: string): ReportSlice[] {
  const map = new Map<string, ReportSlice>();
  for (const item of activities) {
    if (item.status !== "HELD" || !item.instructors.some((person) => person.userId === userId)) continue;
    for (const person of item.instructors) {
      if (person.userId === userId) continue;
      const slice = map.get(person.userId) ?? { key: person.userId, label: person.name, held: 0 };
      slice.held += 1;
      map.set(person.userId, slice);
    }
  }
  return [...map.values()].sort((a, b) => b.held - a.held || a.label.localeCompare(b.label, "pt-BR"));
}

export type PeriodStatus = { complete: boolean; inProgress: boolean; truncated: boolean; pending: number; pendingWithBookings: number; heldWithoutInstructor: number };

/** Sempre sobre o período inteiro, sem os outros filtros. */
export function reportPeriodStatus(activities: ReportActivity[], range: { to: string }, truncated: boolean, now: Date = new Date()): PeriodStatus {
  const { pending, pendingWithBookings, heldWithoutInstructor } = reportTotals(activities);
  const inProgress = range.to >= historyToday(now);
  return { complete: !inProgress && !truncated && pending === 0 && heldWithoutInstructor === 0, inProgress, truncated, pending, pendingWithBookings, heldWithoutInstructor };
}

export const periodStatusLabel = (status: PeriodStatus) =>
  status.complete ? "Sem pendências no site" : status.inProgress ? "Parcial: período em andamento" : "Parcial: há pendências";

// --- Apresentação -------------------------------------------------------------

const dayFormat = new Intl.DateTimeFormat("pt-BR", { timeZone: SESSION_TIME_ZONE, day: "2-digit", month: "2-digit", year: "numeric" });
const timeFormat = new Intl.DateTimeFormat("pt-BR", { timeZone: SESSION_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export const reportDay = (startsAt: string) => dayFormat.format(new Date(startsAt));
export const reportTime = (startsAt: string) => timeFormat.format(new Date(startsAt));

/** 90 → "1h30"; 60 → "1h"; 45 → "45 min". */
export function formatMinutes(minutes: number) {
  const [hours, rest] = [Math.floor(minutes / 60), minutes % 60];
  if (!hours) return rest ? `${rest} min` : "0h";
  return rest ? `${hours}h${String(rest).padStart(2, "0")}` : `${hours}h`;
}

// --- CSV ----------------------------------------------------------------------

type Cell = string | number;

/** Texto que a planilha leria como fórmula ganha um apóstrofo. */
function cell(value: Cell) {
  if (typeof value === "number") return String(value).replace(".", ",");
  const safe = /^[\s]*[=+\-@]/.test(value) ? `'${value}` : value;
  return /[";\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** `;`, vírgula decimal e BOM: abre certo no Excel e no Google Planilhas em português. */
export const toCsv = (rows: Cell[][]) => `\uFEFF${rows.map((row) => row.map(cell).join(";")).join("\r\n")}\r\n`;

const hours = (minutes: number) => Math.round((minutes / 60) * 100) / 100;

export type ReportData = { activities: ReportActivity[]; truncated: boolean };

/** Monta o arquivo com os filtros aplicados. Nenhuma coluna tem dado de cliente ou valor em dinheiro. */
export function buildReportCsv(kind: ReportExport, data: ReportData, filters: ReportFilters, options: ReportOptions, now: Date = new Date()): { filename: string; csv: string } {
  const range = reportRange(filters);
  const status = reportPeriodStatus(data.activities, range, data.truncated, now);
  const items = filterActivities(data.activities, filters, options);
  const person = filters.instructorId && filters.instructorId !== NO_INSTRUCTOR ? options.instructors.find((entry) => entry.userId === filters.instructorId) ?? null : null;
  if (kind === "individual" && !person) throw new Error("REPORT_INSTRUCTOR_REQUIRED");
  const context: Cell[] = [reportPeriodLabel(filters), periodStatusLabel(status)];
  const rows: Cell[][] = [];

  if (kind === "consolidado") {
    rows.push(["Período", "Situação do período", "Filtros", "Instrutor", "Realizadas", "Em conjunto", "Horas", "Confirmados", "Presentes", "Ausências registradas", "Sem informação de presença", "A validar", "Não realizadas", "Canceladas sem validação"]);
    const described = [
      filters.base && `Base: ${options.bases.find((item) => item.slug === filters.base)?.name}`,
      filters.type && `Tipo: ${options.types.find((item) => item.key === filters.type)?.label}`,
      filters.status && `Situação: ${REPORT_STATUS_LABELS[filters.status]}`,
      filters.instructorId && `Instrutor: ${person?.displayName ?? "sem instrutor vinculado"}`,
    ].filter(Boolean).join(" | ") || "Nenhum";
    const line = (name: string, t: ReportTotals) => rows.push([...context, described, name, t.held, t.shared, hours(t.minutes), t.confirmed, t.present, t.absent, t.noInfo, t.pending, t.notHeld, t.cancelled]);
    if (person) line(person.displayName, reportTotals(items));
    else {
      for (const entry of reportByInstructor(items)) line(entry.name, entry.totals);
      line("Sem instrutor vinculado", reportTotals(items.filter((item) => item.instructors.length === 0)));
      line("TOTAL GERAL (sem repetir turmas)", reportTotals(items));
    }
  } else {
    rows.push(["Período", "Situação do período", "Origem", "Código da turma", "Data", "Início", "Tipo", "Base", "Situação", ...(person && kind === "individual" ? ["Instrutor", "Outros instrutores"] : ["Instrutores"]), "Duração (min)", "Confirmados", "Presentes", "Ausências registradas", "Sem informação de presença", "Fonte dos números", "Confirmados hoje", "Presentes hoje"]);
    for (const item of items) {
      const names = (list: ReportActivity["instructors"]) => list.map((entry) => entry.name).join(", ");
      rows.push([...context, "Experiência", item.id, reportDay(item.startsAt), reportTime(item.startsAt), item.typeLabel, item.baseLabel, REPORT_STATUS_LABELS[item.status],
        ...(person && kind === "individual" ? [person.displayName, names(item.instructors.filter((entry) => entry.userId !== person.userId))] : [names(item.instructors)]),
        item.minutes, item.numbers.confirmed, item.numbers.present, item.numbers.absent, item.numbers.noInfo,
        item.status === "HELD" || item.status === "NOT_HELD" ? "Fotografia da validação" : "Dados atuais",
        (item.currentNumbers ?? item.numbers).confirmed, (item.currentNumbers ?? item.numbers).present]);
    }
    if (kind === "individual") {
      const t = reportTotals(items);
      rows.push([...context, "", "", "", "", `TOTAL REALIZADO: ${t.held}`, "", REPORT_STATUS_LABELS.HELD, person!.displayName, "", t.minutes, t.confirmed, t.present, t.absent, t.noInfo, "Fotografia da validação", "", ""]);
    }
  }

  const period = filters.period === "CUSTOM" ? `${filters.from}_${filters.to}` : filters.month;
  const name = ["instrutores", kind, kind === "individual" ? reportTypeKey(person!.displayName) : "", period, status.complete ? "" : "parcial"].filter(Boolean).join("-");
  return { filename: `${name}.csv`, csv: toCsv(rows) };
}
