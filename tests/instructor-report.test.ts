/**
 * Relatório dos instrutores (F5): regras puras e, de ponta a ponta, as leituras
 * e a exportação contra as RPCs da F1 num Postgres em memória. Dados fictícios.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  INSTRUCTOR_REPORT_PATH,
  NO_INSTRUCTOR,
  buildReportCsv,
  experienceActivities,
  filterActivities,
  formatMinutes,
  isInstructorReportEnabled,
  parseReportFilters,
  reportByBase,
  reportByInstructor,
  reportByType,
  reportHref,
  reportPartners,
  reportPeriodStatus,
  reportRange,
  reportTotals,
  reportTypes,
  shiftMonth,
  toCsv,
  type ReportActivity,
  type ReportFilters,
  type ReportOptions,
} from "../lib/admin/instructor-report.ts";
import { loadReport } from "../lib/admin/instructor-report-data.ts";
import { handleReportExport, type ReportExportDeps } from "../lib/admin/instructor-report-handlers.ts";
import { fetchSessionHistoryDetail, recordSessionOutcome, type HistoryRpc } from "../lib/admin/session-history-data.ts";
import { historyDetailHref, safeHistoryReturnPath } from "../lib/admin/session-history-detail.ts";
import type { HistoryRow } from "../lib/admin/session-history.ts";
import { fullDatabase } from "./support/full-database.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";
import { sqlRpc } from "./support/sql-rpc.ts";

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const FLAGS = { SESSION_HISTORY_ADMIN_ENABLED: "true", SESSION_HISTORY_DETAIL_ENABLED: "true", SESSION_HISTORY_INSTRUCTOR_REPORT_ENABLED: "true" };
const SECOND = "c0000000-0000-4000-8000-0000000005f1";
const OPERATOR = "c0000000-0000-4000-8000-0000000005f2";
const BASE_A = "b0000000-0000-4000-8000-00000000000a";
const BASE_B = "b0000000-0000-4000-8000-00000000000b";
const NOW = new Date("2027-01-10T15:00:00Z");
const OPTIONS: ReportOptions = {
  bases: [{ slug: "lago-norte", id: BASE_A, name: "Lago Norte" }, { slug: "capsula", id: BASE_B, name: "Cápsula" }],
  types: [{ key: "imersao", label: "Imersão" }, { key: "remada-sunset", label: "Remada Sunset" }],
  instructors: [{ userId: INSTRUCTOR, displayName: "Igor" }, { userId: SECOND, displayName: "Bia" }],
};
const filters = (over: Partial<ReportFilters> = {}): ReportFilters => ({ period: "MONTH", month: "2026-12", from: "", to: "", base: "", type: "", instructorId: "", status: "", page: 1, ...over });
const IGOR = { userId: INSTRUCTOR, name: "Igor" };
const BIA = { userId: SECOND, name: "Bia" };
let n = 0;
const activity = (over: Partial<ReportActivity> = {}): ReportActivity => ({
  source: "EXPERIENCE", id: `d0000000-0000-4000-8000-${String((n += 1)).padStart(12, "0")}`, startsAt: "2026-12-05T12:00:00Z", minutes: 90, baseId: BASE_A, baseLabel: "Lago Norte",
  typeKey: "imersao", typeLabel: "Imersão", status: "HELD", notHeldReason: null, numbers: { confirmed: 10, present: 7, absent: 1, noInfo: 2 }, currentNumbers: null, instructors: [IGOR], ...over,
});
const sample = () => [
  activity(),
  activity({ instructors: [IGOR, BIA], baseId: BASE_B, baseLabel: "Cápsula", typeKey: "remada-sunset", typeLabel: "Remada Sunset", minutes: 60, numbers: { confirmed: 4, present: 4, absent: 0, noInfo: 0 } }),
  activity({ instructors: [], numbers: { confirmed: 3, present: 0, absent: 0, noInfo: 3 } }),
  activity({ status: "PENDING", instructors: [BIA] }),
  activity({ status: "PENDING", instructors: [], numbers: { confirmed: 0, present: 0, absent: 0, noInfo: 0 } }),
  activity({ status: "NOT_HELD", notHeldReason: "WEATHER" }),
  activity({ status: "CANCELLED", instructors: [] }),
];

// --- Regras puras -------------------------------------------------------------

test("flag: desligada por padrão e dependente do histórico e do detalhe", () => {
  assert.equal(isInstructorReportEnabled({}), false);
  assert.equal(isInstructorReportEnabled(FLAGS), true);
  for (const name of Object.keys(FLAGS)) assert.equal(isInstructorReportEnabled({ ...FLAGS, [name]: "" }), false, name);
  assert.match(source(".env.example"), /^# SESSION_HISTORY_INSTRUCTOR_REPORT_ENABLED=true$/m);
  assert.doesNotMatch(source(".env.example"), /^SESSION_HISTORY_INSTRUCTOR_REPORT/m);
});

test("totais: só realizadas; em conjunto conta uma vez no geral e uma para cada; participantes sem repetição", () => {
  const items = sample();
  const all = reportTotals(items);
  assert.deepEqual(all, { held: 3, minutes: 240, shared: 1, heldWithoutInstructor: 1, pending: 2, pendingWithBookings: 1, notHeld: 1, cancelled: 1, changed: 0, confirmed: 17, present: 11, absent: 1, noInfo: 5 });
  const people = reportByInstructor(items);
  assert.deepEqual(people.map((p) => [p.name, p.totals.held, p.totals.shared, p.totals.minutes, p.totals.confirmed, p.totals.present, p.totals.pending, p.totals.notHeld]),
    [["Igor", 2, 1, 150, 14, 11, 0, 1], ["Bia", 1, 1, 60, 4, 4, 1, 0]]);
  assert.deepEqual(reportByBase(items).map((s) => [s.label, s.held]), [["Lago Norte", 2], ["Cápsula", 1]]);
  assert.deepEqual(reportByType(items).map((s) => [s.label, s.held]), [["Imersão", 2], ["Remada Sunset", 1]]);
  assert.deepEqual(reportPartners(items, INSTRUCTOR).map((s) => [s.label, s.held]), [["Bia", 1]]);
});

test("fechamento: qualquer pendência, mês em andamento ou leitura incompleta deixa o relatório parcial", () => {
  const range = { to: "2026-12-31" };
  const clean = [activity(), activity({ status: "NOT_HELD", instructors: [] }), activity({ status: "CANCELLED", instructors: [] })];
  assert.equal(reportPeriodStatus(clean, range, false, NOW).complete, true);
  assert.equal(reportPeriodStatus([...clean, activity({ status: "PENDING" })], range, false, NOW).complete, false);
  assert.equal(reportPeriodStatus([...clean, activity({ instructors: [] })], range, false, NOW).complete, false);
  assert.equal(reportPeriodStatus(clean, range, true, NOW).complete, false);
  assert.equal(reportPeriodStatus(clean, { to: "2027-01-10" }, false, NOW).complete, false, "o dia de hoje ainda não acabou");
  // 01/01 00h30 em Brasília já é janeiro; 23h30 de 31/12 ainda é dezembro.
  assert.equal(reportPeriodStatus(clean, range, false, new Date("2027-01-01T02:30:00Z")).inProgress, true);
  assert.equal(reportPeriodStatus(clean, range, false, new Date("2027-01-01T03:30:00Z")).inProgress, false);
});

test("filtros: combinam e não escondem pendências do período", () => {
  const items = sample();
  const ids = (over: Partial<ReportFilters>) => filterActivities(items, filters(over), OPTIONS).map((item) => items.indexOf(item));
  assert.deepEqual(ids({ instructorId: INSTRUCTOR }), [0, 1, 5]);
  assert.deepEqual(ids({ instructorId: INSTRUCTOR, base: "capsula" }), [1]);
  assert.deepEqual(ids({ type: "imersao", status: "PENDING" }), [3, 4]);
  assert.deepEqual(ids({ instructorId: NO_INSTRUCTOR, status: "HELD" }), [2]);
  const { csv, filename } = buildReportCsv("individual", { activities: items, truncated: false }, filters({ instructorId: INSTRUCTOR }), OPTIONS, NOW);
  assert.match(csv, /Parcial: há pendências/, "pendência de outra turma continua avisada");
  assert.equal(filename, "instrutores-individual-igor-2026-12-parcial.csv");
});

test("endereço: valida tudo, volta ao padrão avisando e refaz a mesma URL", () => {
  const parse = (params: Record<string, string | string[]>) => parseReportFilters(params, OPTIONS, NOW);
  assert.deepEqual(parse({}), { filters: filters({ month: "2027-01" }), invalid: false });
  const full = filters({ period: "CUSTOM", month: "", from: "2026-11-01", to: "2026-12-31", base: "capsula", type: "remada-sunset", instructorId: SECOND, status: "NOT_HELD", page: 2 });
  const href = reportHref(full, { page: 2 });
  assert.deepEqual(parse(Object.fromEntries(new URL(href, "https://x").searchParams)), { filters: full, invalid: false });
  for (const bad of [{ mes: "2026-13" }, { periodo: "tudo" }, { periodo: "personalizado", de: "2026-02-30", ate: "2026-03-01" }, { periodo: "personalizado", de: "2026-03-02", ate: "2026-03-01" }, { periodo: "personalizado", de: "2026-01-01", ate: "2027-01-02" }, { periodo: "personalizado", de: "2026-01-01" }, { base: "x" }, { tipo: "x" }, { instrutor: ADMIN }, { situacao: "constructor" }, { pagina: "0" }, { mes: ["2026-12", "2026-11"] }]) {
    assert.equal(parse(bad as unknown as Record<string, string>).invalid, true, JSON.stringify(bad));
  }
  assert.equal(parse({ periodo: "personalizado", de: "2026-01-01", ate: "2027-01-01" }).invalid, false, "366 dias cabem");
  assert.deepEqual([shiftMonth("2026-12", 1), shiftMonth("2027-01", -1)], ["2027-01", "2026-12"]);
  assert.deepEqual(reportRange(filters({ month: "2028-02" })), { from: "2028-02-01", to: "2028-02-29" });
  assert.deepEqual(reportTypes([{ title: "Remada Sunset" }, { title: "Imersão Paranoá" }, { title: "Remada Sunset " }]).map((t) => t.key), ["imersao-paranoa", "remada-sunset"]);
  assert.equal(safeHistoryReturnPath(href), href);
  assert.match(historyDetailHref(ADMIN, href), /voltar=/);
  assert.deepEqual([0, 45, 60, 90, 245].map(formatMinutes), ["0h", "45 min", "1h", "1h30", "4h05"]);
});

const lines = (csv: string) => csv.replace("\uFEFF", "").trimEnd().split("\r\n").map((line) => line.split(";"));

test("CSV: consolidado, individual e detalhado batem com os totais e não têm dinheiro nem cliente", () => {
  const data = { activities: sample(), truncated: false };
  const consolidated = lines(buildReportCsv("consolidado", data, filters(), OPTIONS, NOW).csv);
  assert.deepEqual(consolidated.slice(1).map((row) => row.slice(3)), [
    ["Igor", "2", "1", "2,5", "14", "11", "1", "2", "0", "1", "0"],
    ["Bia", "1", "1", "1", "4", "4", "0", "0", "1", "0", "0"],
    ["Sem instrutor vinculado", "1", "0", "1,5", "3", "0", "0", "3", "1", "0", "1"],
    ["TOTAL GERAL (sem repetir turmas)", "3", "1", "4", "17", "11", "1", "5", "2", "1", "1"],
  ]);
  const individual = lines(buildReportCsv("individual", data, filters({ instructorId: INSTRUCTOR }), OPTIONS, NOW).csv);
  assert.equal(individual.length, 1 + 3 + 1);
  assert.deepEqual([individual[2][9], individual[2][10]], ["Igor", "Bia"]);
  assert.deepEqual(individual.at(-1)!.slice(6, 17), ["TOTAL REALIZADO: 2", "", "Realizada", "Igor", "", "150", "14", "11", "1", "2", "Fotografia da validação"]);
  const detailed = lines(buildReportCsv("detalhado", data, filters({ base: "capsula" }), OPTIONS, NOW).csv);
  assert.deepEqual(detailed[1].slice(4, 10), ["05/12/2026", "09:00", "Remada Sunset", "Cápsula", "Realizada", "Igor, Bia"]);
  assert.equal(detailed.length, 2);
  for (const table of [consolidated, individual, detailed]) for (const row of table) assert.equal(row.length, table[0].length, "toda linha tem as mesmas colunas");
  const one = lines(buildReportCsv("consolidado", data, filters({ instructorId: INSTRUCTOR }), OPTIONS, NOW).csv);
  assert.deepEqual([one.length, one[1][3], one[1][2]], [2, "Igor", "Instrutor: Igor"], "filtrado por pessoa não mostra parcial dos colegas");
  for (const table of [consolidated, individual, detailed]) assert.doesNotMatch(table[0].join(), /valor|R\$|remunera|cliente|telefone|titular|reserva/i);
  assert.throws(() => buildReportCsv("individual", data, filters(), OPTIONS, NOW));
  assert.equal(toCsv([['=1+1', " -2", 'a"b;c', -3, 1.5]]), "\uFEFF'=1+1;' -2;\"a\"\"b;c\";-3;1,5\r\n");
});

test("desempenho: 2.000 experiências calculadas e exportadas em menos de 1 segundo", () => {
  const activities = Array.from({ length: 2000 }, (_, i) => activity({ instructors: i % 3 ? [IGOR, BIA] : [BIA] }));
  const start = performance.now();
  const data = { activities, truncated: false };
  for (const kind of ["consolidado", "detalhado"] as const) buildReportCsv(kind, data, filters(), OPTIONS, NOW);
  reportByInstructor(activities);
  assert.ok(performance.now() - start < 1000);
});

test("fotografia faltando: falha em vez de usar o número atual", () => {
  const row = { sessionId: ADMIN, outcome: "HELD", situation: "HELD", dataChangedSinceValidation: true, live: {}, experienceTitle: "x", instructors: [] } as unknown as HistoryRow;
  assert.throws(() => experienceActivities([row], new Map()), /REPORT_SNAPSHOT_MISSING/);
});

// --- Banco (PGlite) -----------------------------------------------------------

const db = await fullDatabase();
const fx = await rescheduleFixtures(async (sql, params = []) => (await db.query(sql, params)).rows as Row[]);
const { rows, one, call } = fx;
await rows(`insert into auth.users (id, email) values ($1::uuid, 'f1@teste.local'), ($2::uuid, 'f2@teste.local') on conflict do nothing`, [SECOND, OPERATOR]);
await rows(`insert into public.admin_users (user_id, display_name, role, is_active) values ($1::uuid, 'Bia', 'INSTRUCTOR', true), ($2::uuid, 'Olga', 'OPERATOR', true) on conflict do nothing`, [SECOND, OPERATOR]);
const names: string[] = [];
const sql = sqlRpc(db) as HistoryRpc;
const rpc: HistoryRpc = (name, args) => { names.push(name); return sql(name, args); };
const RANGE = { from: "2026-05-01", to: "2026-05-31" };

async function ended(startsAt: string, people: string[], checkin: number | null, outcome: "HELD" | "NOT_HELD" | null) {
  const id = await fx.makeSession(fx.IMERSAO.id as string, { price: fx.uniquePrice(), capacity: 24 }) as string;
  const booking = await fx.reserve(id, 4);
  await rows(`update public.sessions set starts_at = $2::timestamptz where id = $1::uuid`, [id, startsAt]);
  if (checkin !== null) await call(`public.admin_register_checkin($1::uuid, $2::uuid, $3::int, 'MANUAL', $4::uuid, true)`, [ADMIN, booking.id, checkin, id]);
  if (people.length) await call(`public.admin_session_instructors_set($1::uuid, $2::uuid, 0, $3::jsonb, null)`, [ADMIN, id, JSON.stringify(people.map((userId) => ({ userId })))]);
  if (outcome) {
    const detail = await fetchSessionHistoryDetail(sql, ADMIN, id);
    await recordSessionOutcome(sql, ADMIN, id, { outcome, notHeldReason: outcome === "HELD" ? null : "WEATHER", expectedRevision: 0, expectedFingerprint: detail.live.fingerprint, revisionReason: null });
  }
  return { id, booking: booking.id as string };
}
// Maio de 2026 no fuso de Brasília; a última é 31/05 às 22h30 (já 01/06 em UTC).
const shared = await ended("2026-05-02T12:00:00Z", [INSTRUCTOR, SECOND], 3, "HELD");
const pending = await ended("2026-05-03T12:00:00Z", [INSTRUCTOR], null, null);
const notHeld = await ended("2026-05-04T12:00:00Z", [], null, "NOT_HELD");
const late = await ended("2026-06-01T01:30:00Z", [], null, "HELD");
await ended("2026-06-01T03:30:00Z", [INSTRUCTOR], null, "HELD");

const deps = (over: Partial<ReportExportDeps> = {}): ReportExportDeps => ({
  rpc, actor: { userId: ADMIN, role: "ADMIN" }, env: FLAGS, now: NOW,
  options: async () => ({ ...OPTIONS, types: [{ key: "imersao-paranoa", label: "Imersão Paranoá" }] }),
  ...over,
});
const fingerprint = () => one(`select (select md5(string_agg(to_jsonb(r)::text, '|' order by r.id)) from public.reservations r) as r, (select md5(string_agg(to_jsonb(s)::text, '|' order by s.id)) from public.sessions s) as s,
  (select count(*)::int from public.session_operational_snapshots) as sn, (select count(*)::int from public.session_instructors) as si, (select count(*)::int from public.admin_audit_log) as au`);

test("banco: mês em Brasília, fotografia mantida quando os dados mudam, e nada é escrito", async () => {
  let { activities } = await loadReport(rpc, ADMIN, RANGE);
  assert.deepEqual(activities.map((item) => [item.id, item.status]), [[shared.id, "HELD"], [pending.id, "PENDING"], [notHeld.id, "NOT_HELD"], [late.id, "HELD"]]);
  assert.equal(names.includes("admin_session_history_detail"), false, "sem mudança, a fotografia é igual e não precisa de outra consulta");

  // Depois da validação, a presença é corrigida: 3 → 4.
  await rows(`update public.reservations set checked_in_count = 4 where id = $1::uuid`, [shared.booking]);
  const before = await fingerprint();
  names.length = 0;
  ({ activities } = await loadReport(rpc, ADMIN, RANGE));
  assert.deepEqual(names, ["admin_session_history_list", "admin_session_history_detail"]);
  const item = activities.find((entry) => entry.id === shared.id)!;
  assert.deepEqual(item.numbers, { confirmed: 4, present: 3, absent: 1, noInfo: 0 }, "vale a fotografia");
  assert.deepEqual(item.currentNumbers, { confirmed: 4, present: 4, absent: 0, noInfo: 0 });
  assert.doesNotMatch(JSON.stringify(activities), /holder|phone|cpf|@/i);
  const totals = reportTotals(activities);
  assert.deepEqual([totals.held, totals.confirmed, totals.present, totals.noInfo, totals.changed, totals.heldWithoutInstructor, totals.pending], [2, 8, 3, 4, 1, 1, 1], "sem informação não vira presença");

  const result = await handleReportExport(deps(), new URLSearchParams(`arquivo=detalhado&periodo=personalizado&de=${RANGE.from}&ate=${RANGE.to}`));
  assert.ok(result.status === 200);
  const table = lines(result.csv);
  assert.equal(table.length, 5);
  assert.deepEqual(table[1].slice(-7), ["4", "3", "1", "0", "Fotografia da validação", "4", "4"]);
  const people = await rows(`select full_name, phone, cpf_hash from public.reservations`).catch(() => rows(`select full_name, phone from public.reservations`));
  for (const person of people) for (const value of Object.values(person)) if (value) assert.equal(result.csv.includes(String(value)), false, "nenhum dado de cliente no arquivo");
  assert.deepEqual(await fingerprint(), before, "só leitura");
});

test("banco: exportação fecha por flag, papel e filtro inválido; papel forjado é recusado pelo banco", async () => {
  const ok = "arquivo=consolidado&mes=2026-05";
  const run = (query: string, over: Partial<ReportExportDeps> = {}) => handleReportExport(deps(over), new URLSearchParams(query));
  names.length = 0;
  for (const name of Object.keys(FLAGS)) assert.equal((await run(ok, { env: { ...FLAGS, [name]: "" } })).status, 404, name);
  for (const role of ["OPERATOR", "INSTRUCTOR"]) assert.equal((await run(ok, { actor: { userId: OPERATOR, role } })).status, 403, role);
  for (const query of ["mes=2026-05", "arquivo=tudo&mes=2026-05", "arquivo=consolidado&mes=2026-5", "arquivo=individual&mes=2026-05", `arquivo=individual&mes=2026-05&instrutor=${NO_INSTRUCTOR}`, `${ok}&base=x`, `${ok}&mes=2026-06`]) assert.equal((await run(query)).status, 400, query);
  assert.equal(names.length, 0, "nenhuma consulta antes das portas");
  assert.equal((await run(ok, { actor: { userId: INSTRUCTOR, role: "ADMIN" } })).status, 403);
  assert.equal((await run(ok, { rpc: async () => ({ data: null, error: { message: "fora do ar" } }) })).status, 503);
  const good = await run(`arquivo=individual&mes=2026-05&instrutor=${SECOND}`);
  assert.ok(good.status === 200);
  assert.equal(good.filename, "instrutores-individual-bia-2026-05-parcial.csv");
  assert.equal(lines(good.csv).length, 3);
});

// --- Contratos de código ------------------------------------------------------

test("código: portas na ordem, só leitura, sem log e sem banco no navegador", () => {
  const page = source("app/admin/historico/instrutores/page.tsx");
  const gate = page.indexOf("if (!isInstructorReportEnabled() || !canWriteSessionHistory(context.profile.role)) notFound();");
  assert.ok(page.indexOf("await requireAdmin()") > 0 && gate > page.indexOf("await requireAdmin()") && page.indexOf("getSupabaseAdminClient()") > gate);
  const route = source("app/api/admin/instructor-report/route.ts");
  assert.ok(route.indexOf("isInstructorReportEnabled()") < route.indexOf("await authorizeAdminApi()"));
  assert.match(route, /"cache-control": "no-store"/);
  assert.doesNotMatch(route, /export async function (POST|PUT|PATCH|DELETE)/);
  const files = ["lib/admin/instructor-report.ts", "lib/admin/instructor-report-data.ts", "lib/admin/instructor-report-handlers.ts", "components/admin/instructor-report/report-view.tsx", "components/admin/instructor-report/report-filters.tsx", "app/admin/historico/instrutores/page.tsx", "app/api/admin/instructor-report/route.ts"];
  for (const file of files) assert.doesNotMatch(source(file), /console\.|holderName|holderPhone|fullName|\.(insert|update|upsert|delete)\(|outcome_batch|instructors_(set|batch)|outcome_record/, file);
  for (const file of files.slice(3, 5)) assert.doesNotMatch(source(file), /supabase|instructor-report-data|-handlers/, file);
  assert.match(source("app/admin/historico/page.tsx"), /canReport \? <a href=\{INSTRUCTOR_REPORT_PATH\}/);
  assert.equal(INSTRUCTOR_REPORT_PATH, "/admin/historico/instrutores");
});
