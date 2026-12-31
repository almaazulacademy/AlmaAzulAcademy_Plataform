/**
 * Histórico de Experiências — F4-C: regras puras da recuperação de instrutores
 * pela planilha de controle de aulas (aba "Aulas", exportada em CSV).
 *
 * O CSV é lido no navegador e só saem dele a linha, a data, o instrutor, o tipo
 * e a quantidade: nome de aluno, valores e observações nunca são enviados. A
 * planilha não tem horário nem base, então a chave é data + tipo:
 *
 * - quantidade do instrutor igual ao número de turmas com reserva do dia: ele
 *   esteve em todas (sugestão);
 * - quantidade menor: a planilha não diz qual turma; a escolha é manual;
 * - quantidade maior, pessoa sem conta ou check-in de quem não está na planilha:
 *   divergência, nada vem marcado.
 *
 * Nada é gravado sem confirmação e uma turma que já tem instrutor não entra.
 */

import type { HistoryInstructorOption, HistoryRow } from "./session-history.ts";
import { batchLimitFrom, parseBatchPreviewBody } from "./session-history-batch.ts";
import {
  SESSION_HISTORY_RECOVERY_PATH,
  checkinPeople,
  instructorEvidence,
  isInstructorRecoveryEnabled,
  parseRecoveryApplyBody,
  plural,
  type CheckinMap,
  type CheckinPerson,
  type RecoveryApplyItem,
} from "./session-history-recovery.ts";

type Env = Record<string, string | undefined>;

/** `SESSION_HISTORY_INSTRUCTOR_SHEET_ENABLED`, desligada por padrão. Exige a F4-B ligada. */
export const isInstructorSheetEnabled = (env: Env = process.env) =>
  isInstructorRecoveryEnabled(env) && (env.SESSION_HISTORY_INSTRUCTOR_SHEET_ENABLED ?? "").trim().toLowerCase() === "true";

/** `SESSION_HISTORY_INSTRUCTOR_SHEET_MAX_SIZE`: de 1 a 100. Ausente ou inválida = 5. */
export const sheetLimit = (env: Env = process.env) => batchLimitFrom(env.SESSION_HISTORY_INSTRUCTOR_SHEET_MAX_SIZE);

export const SESSION_HISTORY_SHEET_PATH = `${SESSION_HISTORY_RECOVERY_PATH}/planilha`;

const fold = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();

// --- Tipos de aula ----------------------------------------------------------------

export const SHEET_TYPES = { I: "Imersão Paranoá", S: "Remada Sunset", N: "Remada do Nascer do Sol", L: "Remada da Lua Cheia", RC: "Rotas do Cápsula" } as const;
export type SheetType = keyof typeof SHEET_TYPES;
/** Lançamentos que não são turma do site: aula, aula particular, vídeo, limpeza, comissão, saldo e M. */
const OTHER_TYPES = ["A", "AP", "V", "LIMP", "%", "SALDO", "M"];

export function sheetTypeOf(experienceTitle: string): SheetType | null {
  const title = fold(experienceTitle);
  if (title.startsWith("imersao")) return "I";
  if (title.startsWith("remada sunset")) return "S";
  if (title.startsWith("remada do nascer")) return "N";
  if (title.startsWith("remada da lua")) return "L";
  return title.startsWith("rota") ? "RC" : null;
}

// --- Leitura do CSV (no navegador) ----------------------------------------------------

export type SheetEntry = { row: number; date: string; instructor: string; type: SheetType; quantity: number };
export type SheetReading = { entries: SheetEntry[]; ignored: number; incomplete: number[]; from: string; to: string };
export const SHEET_MAX_BYTES = 2_000_000;
export const SHEET_MAX_ENTRIES = 3000;
const MAX_QUANTITY = 20;

/** CSV com aspas, quebra de linha dentro da célula e separador vírgula, ponto e vírgula ou tabulação. */
export function parseCsv(text: string): string[][] {
  const source = text.replace(/^\uFEFF/, "");
  const count = (mark: string) => source.split(mark).length;
  const separator = [",", ";", "\t"].reduce((best, mark) => (count(mark) > count(best) ? mark : best));
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char !== '"') cell += char;
      else if (source[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
    } else if (char === '"' && cell === "") quoted = true;
    else if (char === separator) { row.push(cell); cell = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i += 1;
      rows.push([...row, cell]);
      row = [];
      cell = "";
    } else cell += char;
  }
  if (cell !== "" || row.length > 0) rows.push([...row, cell]);
  return rows;
}

const iso = (date: Date) => date.toISOString().slice(0, 10);
function realDate(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day && year >= 2020 && year < 2100 ? iso(date) : null;
}

/**
 * dd/mm/aaaa. Uma data digitada sem ano ("07/11") só vale se a coluna auxiliar
 * "Chave dia+instrutor" (número de série da planilha) confirmar o dia. Se as
 * duas discordam, a linha é incompleta: a data nunca é adivinhada.
 */
export function sheetDate(text: string, key = ""): string | null {
  const match = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/.exec(text.trim());
  if (!match) return null;
  const serial = /^(\d{5})\|/.exec(key.trim());
  const auxiliary = serial ? iso(new Date(Date.UTC(1899, 11, 30) + Number(serial[1]) * 86_400_000)) : null;
  if (!match[3]) return auxiliary?.slice(5) === `${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}` ? auxiliary : null;
  const date = realDate(Number(match[3]), Number(match[2]), Number(match[1]));
  return auxiliary && auxiliary !== date ? null : date;
}

/** Só o necessário da aba "Aulas". O número da linha é o da planilha. */
export function readSheetCsv(text: string): { ok: true; value: SheetReading } | { ok: false; message: string } {
  const table = parseCsv(text);
  const header = table.findIndex((cells) => {
    const names = cells.map(fold);
    return ["data", "instrutor", "tipo", "qtd"].every((name) => names.includes(name));
  });
  if (header < 0) return { ok: false, message: "Não encontrei as colunas Data, Instrutor, Tipo e Qtd. Exporte a aba “Aulas” em CSV." };
  const names = table[header].map(fold);
  const [date, instructor, type, quantity] = ["data", "instrutor", "tipo", "qtd"].map((name) => names.indexOf(name));
  const key = names.findIndex((name) => name.startsWith("chave dia"));
  const reading: SheetReading = { entries: [], ignored: 0, incomplete: [], from: "", to: "" };
  table.slice(header + 1).forEach((cells, index) => {
    const row = header + index + 2;
    const at = (column: number) => (cells[column] ?? "").trim();
    if (![date, instructor, type].some((column) => at(column))) return;
    const code = at(type).toUpperCase();
    if (OTHER_TYPES.includes(code)) { reading.ignored += 1; return; }
    const day = sheetDate(at(date), key < 0 ? "" : at(key));
    const amount = /^\d{1,2}$/.test(at(quantity)) ? Number(at(quantity)) : 0;
    const name = at(instructor);
    if (!Object.hasOwn(SHEET_TYPES, code) || !day || !name || name.length > 80 || amount < 1 || amount > MAX_QUANTITY) { reading.incomplete.push(row); return; }
    reading.entries.push({ row, date: day, instructor: name, type: code as SheetType, quantity: amount });
  });
  if (reading.entries.length === 0) return { ok: false, message: "Nenhuma linha de experiência foi encontrada neste arquivo." };
  if (reading.entries.length > SHEET_MAX_ENTRIES) return { ok: false, message: "O arquivo tem linhas demais. Exporte só a aba “Aulas”." };
  const days = reading.entries.map((entry) => entry.date).sort();
  return { ok: true, value: { ...reading, from: days[0], to: days[days.length - 1] } };
}

// --- Corpos das rotas (servidor) ---------------------------------------------------------

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };
const INVALID = "Dados inválidos. Envie o arquivo de novo.";

function parseEntries(value: unknown): SheetEntry[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > SHEET_MAX_ENTRIES) return null;
  const rows = new Set<number>();
  for (const item of value as Record<string, unknown>[]) {
    if (item === null || typeof item !== "object" || Object.keys(item).sort().join() !== "date,instructor,quantity,row,type") return null;
    const { row, date, instructor, type, quantity } = item;
    if (!Number.isInteger(row) || (row as number) < 1 || (row as number) > 100_000 || rows.has(row as number)) return null;
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !realDate(Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8)))) return null;
    if (typeof instructor !== "string" || !instructor.trim() || instructor.length > 80) return null;
    if (typeof type !== "string" || !Object.hasOwn(SHEET_TYPES, type)) return null;
    if (!Number.isInteger(quantity) || (quantity as number) < 1 || (quantity as number) > MAX_QUANTITY) return null;
    rows.add(row as number);
  }
  return value as SheetEntry[];
}

/** Separa as linhas da planilha do resto do corpo, que segue o contrato da F4-B. */
function splitBody(value: unknown): { entries: SheetEntry[]; rest: Record<string, unknown> } | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { entries: raw, ...rest } = value as Record<string, unknown>;
  const entries = parseEntries(raw);
  return entries ? { entries, rest } : null;
}

export function parseSheetMatchBody(value: unknown): Parsed<SheetEntry[]> {
  const body = splitBody(value);
  return body && Object.keys(body.rest).length === 0 ? { ok: true, value: body.entries } : { ok: false, message: INVALID };
}

export function parseSheetPreviewBody(value: unknown, limit: number): Parsed<{ entries: SheetEntry[]; sessionIds: string[] }> {
  const body = splitBody(value);
  if (!body) return { ok: false, message: INVALID };
  const ids = parseBatchPreviewBody(body.rest, limit);
  return ids.ok ? { ok: true, value: { entries: body.entries, sessionIds: ids.value } } : ids;
}

export function parseSheetApplyBody(value: unknown, limit: number): Parsed<{ entries: SheetEntry[]; items: RecoveryApplyItem[] }> {
  const body = splitBody(value);
  if (!body) return { ok: false, message: INVALID };
  const items = parseRecoveryApplyBody(body.rest, limit);
  return items.ok ? { ok: true, value: { entries: body.entries, items: items.value } } : items;
}

// --- Correspondência -------------------------------------------------------------------------

export type SheetGroup = "EXACT" | "PARTIAL" | "DIVERGENT" | "NO_ROW";
export const isSheetRecoverable = (group: SheetGroup) => group !== "NO_ROW";

export type SheetMatchRow = { row: HistoryRow; people: CheckinPerson[]; group: SheetGroup; suggested: string[]; notes: string[] };
export type SheetMatch = {
  rows: SheetMatchRow[];
  /** Fora da recuperação: já com instrutor, e sem reserva confirmada ou não realizadas. */
  linked: number;
  withoutBookings: number;
  /** Nomes da planilha sem uma conta correspondente. */
  unknownNames: string[];
};

/** Nome completo, ou primeiro nome quando só uma conta o tem. Em dúvida, ninguém. */
export function staffByName(name: string, staff: HistoryInstructorOption[]): HistoryInstructorOption | null {
  const wanted = fold(name);
  const exact = staff.filter((person) => fold(person.displayName) === wanted);
  if (exact.length > 0) return exact.length === 1 ? exact[0] : null;
  const first = staff.filter((person) => fold(person.displayName).split(/\s+/)[0] === wanted);
  return first.length === 1 ? first[0] : null;
}

const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" });
const keyOf = (date: string, type: string) => `${date}|${type}`;

/** `rows`: turmas encerradas (as mesmas da listagem). As já vinculadas contam no total do dia, mas não entram. */
export function matchSheet(rows: HistoryRow[], entries: SheetEntry[], checkins: CheckinMap, staff: HistoryInstructorOption[]): SheetMatch {
  const sheet = new Map<string, Map<string, { quantity: number; rows: number[] }>>();
  for (const entry of entries) {
    const key = keyOf(entry.date, entry.type);
    const people = sheet.get(key) ?? new Map<string, { quantity: number; rows: number[] }>();
    const person = staffByName(entry.instructor, staff);
    const id = person?.userId ?? `?${entry.instructor.trim()}`;
    const known = people.get(id) ?? { quantity: 0, rows: [] };
    people.set(id, { quantity: known.quantity + entry.quantity, rows: [...known.rows, entry.row] });
    sheet.set(key, people);
  }

  const seen = new Set<string>();
  const ended = rows.filter((row) => {
    if (seen.has(row.sessionId) || ["CANCELLED", "IN_PROGRESS", "SCHEDULED"].includes(row.situation)) return false;
    seen.add(row.sessionId);
    return true;
  });
  const sessionKey = (row: HistoryRow) => keyOf(dayFormat.format(new Date(row.startsAt)), sheetTypeOf(row.experienceTitle) ?? "");
  // Validada como não realizada não teve instrutor em ação: não conta nem entra.
  const happened = (row: HistoryRow) => row.live.confirmedReservations > 0 && row.outcome !== "NOT_HELD";
  const booked = ended.filter(happened);
  const days = new Map<string, HistoryRow[]>();
  for (const row of booked) days.set(sessionKey(row), [...(days.get(sessionKey(row)) ?? []), row]);

  const result = booked.filter((row) => row.instructors.length === 0).map((row): SheetMatchRow => {
    const key = sessionKey(row);
    const same = days.get(key)!;
    const found = sheet.get(key);
    const checked = checkinPeople(checkins.get(row.sessionId), staff);
    if (!found) return { row, people: checked, group: "NO_ROW", suggested: [], notes: [] };

    const divergences: string[] = [];
    const doubts: string[] = [];
    const people: CheckinPerson[] = [];
    for (const [id, line] of found) {
      const person = staff.find((item) => item.userId === id);
      const name = person?.displayName ?? id.slice(1);
      if (!person) divergences.push(`${name} está na planilha, mas não tem uma conta correspondente no site.`);
      else {
        people.push({ userId: id, displayName: name, kind: person.role, selectable: person.isActive, checkins: checked.find((item) => item.userId === id)?.checkins ?? 0, sheet: line });
        if (!person.isActive) divergences.push(`A conta de ${name} está desativada.`);
      }
      if (line.quantity > same.length) divergences.push(`${name}: ${line.quantity} na planilha para ${plural(same.length, "turma", "turmas")} no site.`);
      if (line.quantity < same.length) doubts.push(`${name}: ${line.quantity} na planilha para ${same.length} turmas no dia. A planilha não diz qual.`);
    }
    for (const person of checked) {
      if (found.has(person.userId)) continue;
      people.push(person);
      if (person.kind === "INSTRUCTOR") divergences.push(`${person.displayName} fez check-in, mas não está na planilha neste dia e tipo.`);
    }
    if (new Set(same.map((item) => item.baseId)).size > 1) doubts.push("Houve turmas deste tipo nas duas bases no mesmo dia.");
    const group = divergences.length > 0 ? "DIVERGENT" : doubts.length > 0 ? "PARTIAL" : "EXACT";
    return {
      row,
      people,
      group,
      suggested: group === "EXACT" ? people.filter((person) => person.sheet).map((person) => person.userId) : [],
      notes: [...divergences, ...doubts],
    };
  });
  return {
    rows: result,
    linked: ended.filter((row) => row.instructors.length > 0).length,
    withoutBookings: ended.filter((row) => row.instructors.length === 0 && !happened(row)).length,
    unknownNames: [...new Set(entries.map((entry) => entry.instructor.trim()).filter((name) => !staffByName(name, staff)))].sort((a, b) => a.localeCompare(b, "pt-BR")),
  };
}

// --- Origem gravada -----------------------------------------------------------------------------

export const SHEET_REASON = "Recuperação histórica pela planilha de controle de aulas";

/** Evidência do vínculo, montada no servidor. Quem não está na planilha segue as regras da F4-B. */
export function sheetEvidence(userId: string, match: Pick<SheetMatchRow, "people" | "group">) {
  const person = match.people.find((item) => item.userId === userId);
  if (!person) return { kind: "ADMIN_NOTE", note: "Escolhido pelo administrador na recuperação pela planilha" };
  if (!person.sheet) return instructorEvidence(userId, match.people);
  return {
    kind: "CSV",
    reference: "Controle de aulas, aba Aulas",
    row: person.sheet.rows.join(", ").slice(0, 200),
    matchedBy: match.group === "EXACT" ? "data e tipo, em todas as turmas do dia" : "data e tipo, turma escolhida pelo administrador",
    ...(person.checkins > 0 ? { note: `Também ${plural(person.checkins, "reserva com check-in", "reservas com check-in")}` } : {}),
  };
}
