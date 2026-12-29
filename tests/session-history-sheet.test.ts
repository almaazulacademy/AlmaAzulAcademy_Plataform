/**
 * Histórico de Experiências — F4-C (recuperação de instrutores pela planilha).
 *
 * Regras puras e, de ponta a ponta, as funções das rotas contra as RPCs da F1
 * num Postgres em memória. Nomes e linhas são fictícios.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { historyDetailHref, safeHistoryReturnPath } from "../lib/admin/session-history-detail.ts";
import { parseHistoryInstructorOptions, type HistoryInstructorOption, type HistoryRow } from "../lib/admin/session-history.ts";
import type { HistoryRpc } from "../lib/admin/session-history-data.ts";
import type { RecoveryHandlerDeps } from "../lib/admin/session-history-recovery-handlers.ts";
import type { CheckinCount, RecoveryPreviewItem, RecoveryProblem } from "../lib/admin/session-history-recovery.ts";
import { handleSheetApply, handleSheetMatch, handleSheetPreview } from "../lib/admin/session-history-sheet-handlers.ts";
import {
  SESSION_HISTORY_SHEET_PATH,
  isInstructorSheetEnabled,
  isSheetRecoverable,
  matchSheet,
  parseCsv,
  parseSheetApplyBody,
  parseSheetMatchBody,
  readSheetCsv,
  sheetDate,
  sheetLimit,
  sheetTypeOf,
  staffByName,
  type SheetEntry,
  type SheetMatch,
} from "../lib/admin/session-history-sheet.ts";
import { fullDatabase } from "./support/full-database.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";
import { sqlRpc } from "./support/sql-rpc.ts";

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const FLAGS = {
  SESSION_HISTORY_ADMIN_ENABLED: "true", SESSION_HISTORY_DETAIL_ENABLED: "true", SESSION_HISTORY_WRITE_ENABLED: "true",
  SESSION_HISTORY_INSTRUCTOR_RECOVERY_ENABLED: "true", SESSION_HISTORY_INSTRUCTOR_SHEET_ENABLED: "true",
};
const SECOND = "c0000000-0000-4000-8000-0000000005c1";
const OPERATOR = "c0000000-0000-4000-8000-0000000005c2";
const uuid = (n: number) => `d0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const STAFF: HistoryInstructorOption[] = [
  { userId: ADMIN, displayName: "Ana", isActive: true, role: "ADMIN" },
  { userId: INSTRUCTOR, displayName: "João Marcos", isActive: true, role: "INSTRUCTOR" },
  { userId: SECOND, displayName: "Marília", isActive: true, role: "INSTRUCTOR" },
  { userId: OPERATOR, displayName: "Davi", isActive: false, role: "INSTRUCTOR" },
];

// --- Regras puras ---------------------------------------------------------------------

test("flag e limite: desligada por padrão, exige a F4-B, 5 por lote e independente dos outros limites", () => {
  assert.equal(isInstructorSheetEnabled({}), false);
  assert.equal(isInstructorSheetEnabled(FLAGS), true);
  for (const name of Object.keys(FLAGS)) assert.equal(isInstructorSheetEnabled({ ...FLAGS, [name]: "" }), false, name);
  for (const value of [undefined, "", "0", "101", "x"]) assert.equal(sheetLimit({ SESSION_HISTORY_INSTRUCTOR_SHEET_MAX_SIZE: value }), 5);
  assert.equal(sheetLimit({ SESSION_HISTORY_INSTRUCTOR_RECOVERY_MAX_SIZE: "50", SESSION_HISTORY_BATCH_MAX_SIZE: "50" }), 5);
  assert.match(source(".env.example"), /^# SESSION_HISTORY_INSTRUCTOR_SHEET_ENABLED=true$/m);
  assert.doesNotMatch(source(".env.example"), /^SESSION_HISTORY_INSTRUCTOR_SHEET/m);
});

const HEADER = ',Data,Instrutor,Tipo,Qtd,Aluno / Cliente,"Conta / Plano\n(vazio)",Valor instrutor (R$),"Pago em (opcional)\nsó anotação",Observações,,Conta (aux),Chave dia+instrutor (aux)';
const csv = (...lines: string[]) => [",AULAS — lançamento", ',"Uma linha por aula, use a coluna Qtd"', HEADER, ...lines].join("\r\n");

test("CSV: linha da planilha, tipos fora do site ignorados, incompletas listadas, sem aluno nem valor", () => {
  const reading = readSheetCsv(`\uFEFF${csv(
    ',24/10/2026,João,I,2,,,"R$ 240,00",,,,,46319|João',
    ",,,,,,,,,,,,",
    ',25/10/2026,Marilia,A,1,Cliente Secreto,,"R$ 60,00",,"nota ""x"", com vírgula",,Cliente Secreto,46320|Marilia',
    ',04/06/2026,Ana,,1,Cliente Secreto,,,,,,,46177|Ana',
    ",07/11,Marilia,N,1,,,,,,,,46333|Marilia",
    ",07/11,Marilia,N,1,,,,,,,,",
    ",31/02/2026,Marilia,N,1,,,,,,,,",
    ",08/11/2026,Marilia,RC,,,,,,,,,46334|Marilia",
    ",08/11/2026,Marilia,ZZ,1,,,,,,,,46334|Marilia",
  )}`);
  assert.ok(reading.ok);
  assert.deepEqual(reading.value.entries, [
    { row: 4, date: "2026-10-24", instructor: "João", type: "I", quantity: 2 },
    { row: 8, date: "2026-11-07", instructor: "Marilia", type: "N", quantity: 1 },
  ]);
  assert.deepEqual([reading.value.ignored, reading.value.incomplete, reading.value.from, reading.value.to], [1, [7, 9, 10, 11, 12], "2026-10-24", "2026-11-07"]);
  assert.doesNotMatch(JSON.stringify(reading), /Secreto|240|nota/);
});

test("CSV: separadores, arquivo errado e data que discorda da coluna auxiliar", () => {
  assert.deepEqual(parseCsv('a;"b;1"\nc;d'), [["a", "b;1"], ["c", "d"]]);
  assert.deepEqual(parseCsv("a\tb\r\nc\td\r\n"), [["a", "b"], ["c", "d"]]);
  for (const text of ["", "nome,valor\nx,1", csv(",25/10/2026,Marilia,A,1")]) assert.equal(readSheetCsv(text).ok, false);
  assert.equal(sheetDate("24/10/2026", "46319|João"), "2026-10-24");
  assert.equal(sheetDate("24/10/2026"), "2026-10-24");
  assert.equal(sheetDate("10/24/2026"), null);
  assert.equal(sheetDate("07/11", "46319|João"), null, "sem ano e com auxiliar de outro dia");
  assert.equal(sheetDate("24/10/2026", "46320|João"), null);
});

test("tipos e nomes: títulos do site, primeiro nome único, sem acento; em dúvida ninguém", () => {
  assert.deepEqual(
    ["Imersão Paranoá", "Remada Sunset", "Remada do Nascer do Sol", "Remada da Lua Cheia", "Rota Ermida Ponte JK", "Rota Prainha do Congresso", "ESSÊNCIA — Corpo, Mente e Natureza"].map(sheetTypeOf),
    ["I", "S", "N", "L", "RC", "RC", null]);
  assert.equal(staffByName("João", STAFF)?.userId, INSTRUCTOR);
  assert.equal(staffByName(" marilia ", STAFF)?.userId, SECOND);
  assert.equal(staffByName("Thiago", STAFF), null);
  assert.equal(staffByName("Marcos", STAFF), null, "sobrenome não basta");
  assert.equal(staffByName("João", [...STAFF, { ...STAFF[1], userId: uuid(1), displayName: "João Pedro" }]), null);
});

let line = 0;
const entry = (instructor: string, quantity = 1, type: SheetEntry["type"] = "I", date = "2026-10-24"): SheetEntry => ({ row: (line += 1), date, instructor, type, quantity });
const row = (n: number, over: Partial<HistoryRow> & { bookings?: number } = {}) => ({
  sessionId: uuid(n), experienceTitle: "Imersão Paranoá", startsAt: "2026-10-24T15:00:00Z", baseId: "base-1", situation: "ENDED_PENDING", outcome: null,
  live: { confirmedReservations: over.bookings ?? 1 }, instructors: [], ...over,
}) as unknown as HistoryRow;
const matched = (rows: HistoryRow[], entries: SheetEntry[], checkins: Record<string, CheckinCount[]> = {}) => matchSheet(rows, entries, new Map(Object.entries(checkins)), STAFF);

test("correspondência: exata sugere todos; parcial e divergente não sugerem ninguém", () => {
  const two = [row(1), row(2)];
  const exact = matched(two, [entry("João", 2), entry("Marilia"), entry("Marilia")]).rows;
  assert.deepEqual(exact.map((item) => [item.group, item.suggested, item.notes]), [["EXACT", [INSTRUCTOR, SECOND], []], ["EXACT", [INSTRUCTOR, SECOND], []]], "linhas repetidas somam");
  assert.equal(exact[0].people[1].sheet?.rows.length, 2);

  const group = (rows: HistoryRow[], entries: SheetEntry[], checkins?: Record<string, CheckinCount[]>) => {
    const [first] = matched(rows, entries, checkins).rows;
    return [first.group, first.suggested.length, first.notes.join(" ")] as const;
  };
  const partial = group(two, [entry("João", 2), entry("Marilia", 1)]);
  assert.deepEqual(partial.slice(0, 2), ["PARTIAL", 0]);
  assert.match(partial[2], /Marília: 1 na planilha para 2 turmas/);
  assert.match(group([row(1), row(2, { baseId: "base-2" })], [entry("João", 2)])[2], /duas bases/);
  for (const [entries, checkins, note] of [
    [[entry("João", 3)], {}, /3 na planilha para 2 turmas/],
    [[entry("João", 2), entry("Thiago", 2)], {}, /Thiago está na planilha, mas não tem uma conta/],
    [[entry("João", 2), entry("Davi", 2)], {}, /desativada/],
    [[entry("João", 2)], { [uuid(1)]: [{ userId: SECOND, checkins: 1 }] }, /Marília fez check-in, mas não está na planilha/],
  ] as [SheetEntry[], Record<string, CheckinCount[]>, RegExp][]) {
    const result = group(two, entries, checkins);
    assert.deepEqual(result.slice(0, 2), ["DIVERGENT", 0], String(note));
    assert.match(result[2], note);
  }
  assert.equal(group(two, [entry("João", 2)], { [uuid(1)]: [{ userId: ADMIN, checkins: 1 }] })[0], "EXACT", "check-in de administrador é só informação");
});

test("correspondência: dia no fuso de Brasília; quem conta no dia, quem fica fora e quem não tem linha", () => {
  const late = row(1, { startsAt: "2026-10-25T01:30:00Z" });
  assert.equal(matched([late], [entry("João")]).rows[0].group, "EXACT", "22h30 de 24/10 em Brasília");
  const linked = row(2, { instructors: [{ userId: SECOND }] as unknown as HistoryRow["instructors"] });
  const result = matched(
    [row(1), row(1), linked, row(3, { bookings: 0 }), row(4, { outcome: "NOT_HELD", situation: "NOT_HELD" }), row(5, { situation: "CANCELLED" }), row(6, { experienceTitle: "ESSÊNCIA" }), row(7, { startsAt: "2026-10-26T15:00:00Z" })],
    [entry("João", 2), entry("Thiago", 1, "I", "2026-01-01")]);
  assert.deepEqual(result.rows.map((item) => [item.row.sessionId, item.group]), [[uuid(1), "EXACT"], [uuid(6), "NO_ROW"], [uuid(7), "NO_ROW"]], "a vinculada conta no total do dia, mas não entra");
  assert.deepEqual([result.linked, result.withoutBookings, result.unknownNames], [1, 2, ["Thiago"]]);
  assert.equal(isSheetRecoverable("NO_ROW"), false);
});

test("corpo: só as chaves do contrato, linhas válidas e sem repetição, confirmação explícita", () => {
  const good = entry("João");
  assert.equal(parseSheetMatchBody({ entries: [good] }).ok, true);
  for (const wrong of [[], [good, good], [{ ...good, student: "x" }], [{ ...good, date: "2026-02-31" }], [{ ...good, date: "24/10/2026" }], [{ ...good, type: "A" }], [{ ...good, type: "constructor" }], [{ ...good, quantity: 21 }], [{ ...good, quantity: 0 }], [{ ...good, row: 0 }], [{ ...good, instructor: " " }], [{ ...good, instructor: "x".repeat(81) }], [null], "x"]) {
    assert.equal(parseSheetMatchBody({ entries: wrong }).ok, false, JSON.stringify(wrong));
  }
  assert.equal(parseSheetMatchBody({ entries: [good], actorId: ADMIN }).ok, false);
  const item = { sessionId: uuid(1), expectedRevision: 0, instructorIds: [INSTRUCTOR] };
  assert.equal(parseSheetApplyBody({ confirmed: true, entries: [good], items: [item] }, 5).ok, true);
  for (const wrong of [{ confirmed: false, entries: [good], items: [item] }, { confirmed: true, items: [item] }, { confirmed: true, entries: [good], items: [{ ...item, evidence: {} }] }, { confirmed: true, entries: [good], items: [{ ...item, instructorIds: [] }] }]) {
    assert.equal(parseSheetApplyBody(wrong, 5).ok, false);
  }
});

test("volta do detalhe: a tela da planilha é um destino aceito", () => {
  assert.equal(safeHistoryReturnPath(SESSION_HISTORY_SHEET_PATH), SESSION_HISTORY_SHEET_PATH);
  assert.match(historyDetailHref(uuid(1), SESSION_HISTORY_SHEET_PATH), /voltar=.*planilha/);
  assert.equal(safeHistoryReturnPath("/admin/historico/validar-lote/planilha"), "/admin/historico");
});

// --- Banco (PGlite) ------------------------------------------------------------------------

const db = await fullDatabase();
const fx = await rescheduleFixtures(async (sql, params = []) => (await db.query(sql, params)).rows as Row[]);
const { rows, one, call } = fx;
await rows(`insert into auth.users (id, email) values ($1::uuid, 'c1@teste.local'), ($2::uuid, 'c2@teste.local') on conflict do nothing`, [SECOND, OPERATOR]);
await rows(`insert into public.admin_users (user_id, display_name, role, is_active) values ($1::uuid, 'Bia Segunda', 'INSTRUCTOR', true), ($2::uuid, 'Olga Operadora', 'OPERATOR', true) on conflict do nothing`, [SECOND, OPERATOR]);
await rows(`update public.admin_users set display_name = 'Igor Teste' where user_id = $1::uuid`, [INSTRUCTOR]);

const calls: string[] = [];
const sql = sqlRpc(db) as HistoryRpc;
const deps = (userId = ADMIN, role = "ADMIN", env: Record<string, string> = FLAGS, via: HistoryRpc = sql): RecoveryHandlerDeps => ({
  rpc: (name, args) => { calls.push(name); return via(name, args); },
  actor: { userId, role },
  env,
  checkins: async (ids) => {
    const map = new Map<string, CheckinCount[]>();
    for (const item of await rows(
      `select session_id::text as s, checked_in_by::text as u, count(*)::int as n from public.reservations
       where status = 'CONFIRMED' and checked_in_count > 0 and ($1::uuid[] is null or session_id = any($1::uuid[])) group by 1, 2`, [ids ?? null],
    )) map.set(item.s as string, [...(map.get(item.s as string) ?? []), { userId: item.u as string, checkins: item.n as number }]);
    return map;
  },
  staff: async () => parseHistoryInstructorOptions(await rows(`select user_id::text, display_name, role::text, is_active from public.admin_users where role in ('ADMIN', 'INSTRUCTOR')`)),
});

let dayOffset = 10;
/** `n` turmas de Imersão no mesmo dia passado (um dia por chamada), com uma reserva confirmada cada. */
async function ended(n = 1, checkinBy: string | null = null) {
  dayOffset += 1;
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const id = await fx.makeSession(fx.IMERSAO.id as string, { price: fx.uniquePrice(), capacity: 24 }) as string;
    const booking = await fx.reserve(id, 2);
    await rows(`update public.sessions set starts_at = (((now() at time zone 'America/Sao_Paulo')::date - $2::int) + ($3::int * interval '1 hour')) at time zone 'America/Sao_Paulo' where id = $1::uuid`, [id, dayOffset, 9 + i * 3]);
    if (checkinBy) {
      await call(`public.admin_register_checkin($1::uuid, $2::uuid, 2, 'MANUAL', $3::uuid, true)`, [ADMIN, booking.id, id]);
      await rows(`update public.reservations set checked_in_by = $2::uuid where id = $1::uuid`, [booking.id, checkinBy]);
    }
    ids.push(id);
  }
  const { day } = await one(`select to_char(starts_at at time zone 'America/Sao_Paulo', 'YYYY-MM-DD') as day from public.sessions where id = $1::uuid`, [ids[0]]);
  return { ids, day: day as string };
}
async function match(entries: SheetEntry[]) {
  const result = await handleSheetMatch(deps(), { entries });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body as unknown as SheetMatch;
}
async function preview(entries: SheetEntry[], sessionIds: string[]) {
  const result = await handleSheetPreview(deps(), { entries, sessionIds });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.items as RecoveryPreviewItem[];
}
const choice = (item: RecoveryPreviewItem, instructorIds = item.suggested) => ({ sessionId: item.sessionId, expectedRevision: item.revision, instructorIds });
const apply = (entries: SheetEntry[], items: unknown[], d = deps()) => handleSheetApply(d, { confirmed: true, entries, items });
const links = (session: string) => rows(`select instructor_user_id::text as u, source, evidence, batch_id::text as batch from public.session_instructors where session_id = $1::uuid and removed_at is null`, [session]);
const totals = () => one(`select (select count(*)::int from public.session_instructors) as links, (select count(*)::int from public.admin_audit_log) as audit`);
const untouched = () => one(
  `select (select md5(string_agg(to_jsonb(r)::text, '|' order by r.id)) from public.reservations r) as reservations,
          (select md5(string_agg(to_jsonb(s)::text, '|' order by s.id)) from public.sessions s) as sessions,
          (select md5(coalesce(string_agg(to_jsonb(p)::text, '|' order by to_jsonb(p)::text), '')) from public.payment_events p) as payments,
          (select count(*)::int from public.session_operational_snapshots) as snapshots,
          (select count(*)::int from public.session_operational_records where outcome is not null) as outcomes`);

test("banco: cruza e confere sem gravar nem expor cliente; grava origem, linhas, lote e auditoria; nada mais muda", async () => {
  const exact = await ended(1, INSTRUCTOR);
  const partial = await ended(2);
  const entries = [entry("Igor", 1, "I", exact.day), entry("Bia", 1, "I", exact.day), entry("Bia", 1, "I", partial.day)];
  const [before, rest] = [await totals(), await untouched()];
  const found = await match(entries);
  assert.deepEqual([...exact.ids, ...partial.ids].map((id) => found.rows.find((item) => item.row.sessionId === id)?.group), ["EXACT", "PARTIAL", "PARTIAL"]);
  assert.doesNotMatch(JSON.stringify(found), /holder|phone|\+55|@/i);
  const [one1, one2] = await preview(entries, [exact.ids[0], partial.ids[1]]);
  assert.deepEqual([[...one1.suggested].sort(), one2.suggested, one2.block], [[INSTRUCTOR, SECOND].sort(), [], null]);
  assert.deepEqual(await totals(), before);

  const result = await apply(entries, [choice(one1), choice(one2, [SECOND, ADMIN])]);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const evidence = new Map((await links(exact.ids[0])).map((link) => [link.u, link]));
  assert.deepEqual([evidence.get(INSTRUCTOR)?.source, evidence.get(INSTRUCTOR)?.batch], ["BACKFILL", result.body.batchId]);
  assert.deepEqual(evidence.get(INSTRUCTOR)?.evidence, {
    kind: "CSV", reference: "Controle de aulas, aba Aulas", row: String(entries[0].row), matchedBy: "data e tipo, em todas as turmas do dia", note: "Também 1 reserva com check-in",
  });
  const chosen = new Map((await links(partial.ids[1])).map((link) => [link.u, link.evidence as Record<string, string>]));
  assert.equal(chosen.get(SECOND)!.matchedBy, "data e tipo, turma escolhida pelo administrador");
  assert.equal(chosen.get(ADMIN)!.kind, "ADMIN_NOTE", "quem não está na planilha não finge estar");
  const audit = await rows(`select action, reason, metadata ->> 'source' as source, actor_user_id::text as actor from public.admin_audit_log where metadata ->> 'batchId' = $1`, [result.body.batchId]);
  assert.equal(audit.length, 4);
  for (const item of audit) assert.deepEqual(item, { action: "SESSION_INSTRUCTOR_ADDED", reason: "Recuperação histórica pela planilha de controle de aulas", source: "BACKFILL", actor: ADMIN });
  assert.deepEqual(await untouched(), rest, "reservas, check-ins, turmas, pagamentos, fotografias e situações intactos");

  const after = await match(entries);
  assert.equal(after.rows.some((item) => item.row.sessionId === exact.ids[0]), false, "a vinculada sai da lista");
  assert.equal(after.rows.find((item) => item.row.sessionId === partial.ids[0])?.group, "PARTIAL", "a outra do dia não muda de grupo");
  const now = await totals();
  assert.equal((await apply(entries, [choice(one1)])).status, 409, "repetir não duplica");
  assert.deepEqual(await totals(), now);
});

test("banco: vínculo existente e vínculo criado no meio recusam o lote inteiro e ficam preservados", async () => {
  const { ids: [good, raced], day } = await ended(2);
  const entries = [entry("Igor", 2, "I", day)];
  const items = await preview(entries, [good, raced]);
  const link = () => call(`public.admin_session_instructors_set($1::uuid, $2::uuid, 0, $3::jsonb, null)`, [ADMIN, raced, JSON.stringify([{ userId: SECOND, role: "LEAD" }])]);
  let batches = 0;
  const racing: HistoryRpc = async (name, args) => {
    if (name === "admin_session_instructors_batch" && (batches += 1) === 2) await link();
    return sql(name, args);
  };
  const result = await apply(entries, items.map((item) => choice(item)), deps(ADMIN, "ADMIN", FLAGS, racing));
  assert.deepEqual([batches, result.status, (result.body.problems as RecoveryProblem[]).map((p) => p.sessionId)], [2, 409, [raced]]);
  const [item] = await preview(entries, [raced]);
  assert.deepEqual([item.block, item.linkedIds, item.suggested], ["ALREADY_LINKED", [SECOND], []]);
  for (const chosen of [[INSTRUCTOR], [SECOND]]) assert.equal((await apply(entries, [choice(item, chosen)])).status, 409);
  assert.equal((await links(good)).length, 0);
  assert.deepEqual((await links(raced)).map((l) => [l.u, l.source]), [[SECOND, "MANUAL"]]);
});

test("banco: sem linha na planilha é recusada pelo servidor, mesmo com o navegador insistindo", async () => {
  const { ids: [id], day } = await ended(1);
  const entries = [entry("Igor", 1, "S", day)];
  const [item] = await preview(entries, [id]);
  assert.equal(item.block, "NO_SHEET_ROW");
  const before = await totals();
  const refused = await apply(entries, [choice(item, [INSTRUCTOR])]);
  assert.equal(refused.status, 422);
  assert.equal((await apply([entry("Igor", 1, "I", day)], [choice(item, [OPERATOR])])).status, 409, "operador não pode ser vinculado");
  assert.deepEqual(await totals(), before);
});

test("banco: flags, limite e papéis fecham antes do banco; papel falsificado é recusado pelo banco", async () => {
  const { ids: [id], day } = await ended(1);
  const entries = [entry("Igor", 1, "I", day)];
  const body = { confirmed: true, entries, items: [{ sessionId: id, expectedRevision: 0, instructorIds: [INSTRUCTOR] }] };
  const before = calls.length;
  for (const name of Object.keys(FLAGS)) {
    const off = deps(ADMIN, "ADMIN", { ...FLAGS, [name]: "" });
    assert.deepEqual([(await handleSheetMatch(off, { entries })).status, (await handleSheetPreview(off, { entries, sessionIds: [id] })).status, (await handleSheetApply(off, body)).status], [404, 404, 404], name);
  }
  for (const role of ["OPERATOR", "INSTRUCTOR"]) for (const run of [handleSheetMatch, handleSheetPreview, handleSheetApply]) assert.equal((await run(deps(OPERATOR, role), body)).status, 403);
  assert.equal((await handleSheetPreview(deps(), { entries, sessionIds: Array.from({ length: 6 }, (_, n) => uuid(n)) })).status, 400, "limite padrão de 5");
  assert.equal((await handleSheetApply(deps(), { ...body, confirmed: false })).status, 400);
  assert.equal(calls.length, before, "nenhuma chamada ao banco");
  assert.equal((await handleSheetApply(deps(OPERATOR, "ADMIN"), body)).status, 403);
  assert.equal((await links(id)).length, 0);
});

// --- Contratos de código ---------------------------------------------------------------------

test("código: portas antes de tudo, sem log, sem banco no navegador e só linha, data, nome, tipo e quantidade enviados", () => {
  const page = source("app/admin/historico/recuperar-instrutores/planilha/page.tsx");
  const gate = page.indexOf("if (!isInstructorSheetEnabled() || !canWriteSessionHistory(context.profile.role)) notFound();");
  assert.ok(gate > page.indexOf("await requireAdmin()") && page.indexOf("await requireAdmin()") > 0);
  const ui = source("components/admin/history/sheet-recovery.tsx");
  assert.match(ui, /\{ entries: reading\.entries \}/);
  assert.doesNotMatch(ui, /supabase|-handlers|-data"|localStorage|sessionStorage/);
  assert.match(source("app/admin/historico/recuperar-instrutores/page.tsx"), /isInstructorSheetEnabled\(\) \? <a href=\{SESSION_HISTORY_SHEET_PATH\}/);
  for (const route of ["match", "preview", "apply"]) {
    const code = source(`app/api/admin/session-history/instructor-sheet/${route}/route.ts`);
    assert.match(code, /runHistoryRoute\(request, \{ write: true \}/);
    assert.doesNotMatch(code, /actorId|p_actor_id|searchParams/);
  }
  for (const file of ["lib/admin/session-history-sheet.ts", "lib/admin/session-history-sheet-handlers.ts", "components/admin/history/sheet-recovery.tsx"]) {
    assert.doesNotMatch(source(file), /console\.|holderName|holderPhone|\.(insert|update|upsert|delete)\(/, file);
  }
});
