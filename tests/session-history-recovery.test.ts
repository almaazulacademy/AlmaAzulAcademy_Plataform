/**
 * Histórico de Experiências — F4-B (recuperação de instrutores por check-in).
 *
 * Regras puras e, de ponta a ponta, as funções das rotas contra a RPC de lote de
 * instrutores da F1 num Postgres em memória. Nomes e telefones são fictícios.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { historyDetailHref, safeHistoryReturnPath } from "../lib/admin/session-history-detail.ts";
import { parseHistoryInstructorOptions, type HistoryInstructorOption, type HistoryRow } from "../lib/admin/session-history.ts";
import type { HistoryRpc } from "../lib/admin/session-history-data.ts";
import { fetchCheckins, type CheckinReader } from "../lib/admin/session-history-recovery-data.ts";
import { handleRecoveryApply, handleRecoveryPreview, type RecoveryHandlerDeps } from "../lib/admin/session-history-recovery-handlers.ts";
import {
  checkinPeople,
  isInstructorRecoveryEnabled,
  isRecoverable,
  parseRecoveryApplyBody,
  parseRecoveryFilters,
  recoveryGroupOf,
  recoveryHref,
  recoveryLimit,
  recoveryRows,
  recoverySavedState,
  suggestedInstructors,
  type RecoveryPreviewItem,
  type RecoveryProblem,
} from "../lib/admin/session-history-recovery.ts";
import { fullDatabase } from "./support/full-database.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";
import { sqlRpc } from "./support/sql-rpc.ts";

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const FLAGS = { SESSION_HISTORY_ADMIN_ENABLED: "true", SESSION_HISTORY_DETAIL_ENABLED: "true", SESSION_HISTORY_WRITE_ENABLED: "true", SESSION_HISTORY_INSTRUCTOR_RECOVERY_ENABLED: "true" };
const ON = { ...FLAGS, SESSION_HISTORY_INSTRUCTOR_RECOVERY_MAX_SIZE: "100" };
const SECOND = "c0000000-0000-4000-8000-0000000005b1";
const OFF = "c0000000-0000-4000-8000-0000000005b2";
const OPERATOR = "c0000000-0000-4000-8000-0000000005b3";
const uuid = (n: number) => `d0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const STAFF: HistoryInstructorOption[] = [
  { userId: ADMIN, displayName: "Ana Admin", isActive: true, role: "ADMIN" },
  { userId: INSTRUCTOR, displayName: "Igor Instrutor", isActive: true, role: "INSTRUCTOR" },
  { userId: SECOND, displayName: "Bia Segunda", isActive: true, role: "INSTRUCTOR" },
  { userId: OFF, displayName: "Davi Desativado", isActive: false, role: "INSTRUCTOR" },
];

// --- Regras puras ---------------------------------------------------------------------

test("flag e limite: desligada por padrão, independente do lote de situação, 5 por lote", () => {
  assert.equal(isInstructorRecoveryEnabled({}), false);
  assert.equal(isInstructorRecoveryEnabled(FLAGS), true);
  assert.equal(isInstructorRecoveryEnabled({ ...FLAGS, SESSION_HISTORY_INSTRUCTOR_RECOVERY_ENABLED: undefined, SESSION_HISTORY_BATCH_ENABLED: "true" }), false);
  for (const name of Object.keys(FLAGS)) assert.equal(isInstructorRecoveryEnabled({ ...FLAGS, [name]: "" }), false, name);
  for (const value of [undefined, "", "0", "101", "x"]) assert.equal(recoveryLimit({ SESSION_HISTORY_INSTRUCTOR_RECOVERY_MAX_SIZE: value }), 5);
  assert.equal(recoveryLimit({ SESSION_HISTORY_BATCH_MAX_SIZE: "50" }), 5, "o limite da F4-A não muda o da F4-B");
  const env = source(".env.example");
  assert.match(env, /^# SESSION_HISTORY_INSTRUCTOR_RECOVERY_ENABLED=true$/m);
  assert.doesNotMatch(env, /^SESSION_HISTORY_INSTRUCTOR_RECOVERY/m);
});

test("grupos e sugestão: só o instrutor único é sugerido; administrador nunca; vínculo existente sai do lote", () => {
  const people = (...ids: string[]) => checkinPeople(ids.map((userId, n) => ({ userId, checkins: n + 1 })), STAFF);
  const cases: [string[], string, string[]][] = [
    [[INSTRUCTOR], "ONE", [INSTRUCTOR]],
    [[ADMIN, INSTRUCTOR], "ONE", [INSTRUCTOR]],
    [[INSTRUCTOR, SECOND], "MANY", []],
    [[ADMIN], "ADMIN_ONLY", []],
    [[OPERATOR], "ADMIN_ONLY", []],
    [[OFF], "ONE", []],
    [[], "NO_EVIDENCE", []],
  ];
  for (const [ids, group, suggested] of cases) {
    const found = recoveryGroupOf(0, people(...ids));
    assert.equal(found, group, ids.join());
    assert.deepEqual(suggestedInstructors(found, people(...ids)), suggested, ids.join());
    assert.equal(recoveryGroupOf(1, people(...ids)), "LINKED");
  }
  assert.deepEqual(["ONE", "MANY", "ADMIN_ONLY", "NO_EVIDENCE", "LINKED"].filter((g) => isRecoverable(g as never)), ["ONE", "MANY", "ADMIN_ONLY"]);
  assert.equal(people(OPERATOR)[0].selectable, false);
  assert.equal(people(OFF)[0].selectable, false, "conta desativada aparece, mas não pode ser vinculada");
});

test("listagem: filtro de instrutor vale para quem fez o check-in e para quem já está vinculado", () => {
  const row = (n: number, situation = "ENDED_WITH_PRESENCE", linked: string[] = []) =>
    ({ sessionId: uuid(n), situation, instructors: linked.map((userId) => ({ userId })) }) as unknown as HistoryRow;
  const rows = [row(1), row(1), row(2), row(3, "HELD", [SECOND]), row(4, "ENDED_PENDING"), row(5, "CANCELLED"), row(6, "IN_PROGRESS")];
  const checkins = new Map([[uuid(1), [{ userId: INSTRUCTOR, checkins: 2 }]], [uuid(2), [{ userId: ADMIN, checkins: 1 }]]]);
  assert.deepEqual(recoveryRows(rows, checkins, STAFF).map((item) => item.group), ["ONE", "ADMIN_ONLY", "LINKED", "NO_EVIDENCE"]);
  assert.deepEqual(recoveryRows(rows, checkins, STAFF, INSTRUCTOR).map((item) => item.row.sessionId), [uuid(1)]);
  assert.deepEqual(recoveryRows(rows, checkins, STAFF, SECOND).map((item) => item.row.sessionId), [uuid(3)]);
});

test("filtros: URL canônica de ida e volta, com instrutor e grupo; o detalhe volta para a tela", () => {
  const options = { bases: [{ slug: "lago-norte", id: uuid(1) }], experienceIds: [uuid(2)], instructorIds: [INSTRUCTOR] };
  const initial = parseRecoveryFilters({}, options);
  assert.deepEqual([initial.filters.group, initial.filters.history.period, initial.notices.length], ["ONE", "ALL", 0]);
  assert.equal(recoveryHref(initial.filters), "/admin/historico/recuperar-instrutores");
  for (const params of [
    { periodo: "mes", mes: "2026-10", base: "lago-norte", experiencia: uuid(2), instrutor: INSTRUCTOR, grupo: "varios-instrutores" },
    { periodo: "30dias", grupo: "so-administrador" },
    { periodo: "personalizado", de: "2026-09-18", grupo: "sem-evidencia" },
    { grupo: "com-instrutor", pagina: "2" },
  ]) {
    const { filters, notices } = parseRecoveryFilters(params, options);
    assert.deepEqual(notices, []);
    const href = recoveryHref(filters, { page: filters.history.page });
    assert.deepEqual(Object.fromEntries(new URL(href, "https://x.test").searchParams), params);
    assert.equal(safeHistoryReturnPath(href), href);
    assert.match(historyDetailHref(uuid(9), href), /voltar=%2Fadmin%2Fhistorico%2Frecuperar-instrutores/);
  }
  assert.deepEqual(parseRecoveryFilters({ grupo: "constructor" }, options).notices, ["INVALID_OPTION"]);
  assert.deepEqual(parseRecoveryFilters({ instrutor: SECOND }, options).notices, ["INVALID_OPTION"]);
  assert.equal(safeHistoryReturnPath("/admin/historico/recuperar-instrutores/x"), "/admin/historico");
});

test("corpo: confirmação explícita, ao menos um instrutor, sem repetição e só as chaves do contrato", () => {
  const item = { sessionId: uuid(1), expectedRevision: 0, instructorIds: [INSTRUCTOR] };
  assert.equal(parseRecoveryApplyBody({ confirmed: true, items: [item] }, 5).ok, true);
  for (const confirmed of [undefined, false, "true"]) assert.equal(parseRecoveryApplyBody({ confirmed, items: [item] }, 5).ok, false);
  for (const wrong of [
    { ...item, instructorIds: [] }, { ...item, instructorIds: ["x"] }, { ...item, instructorIds: [INSTRUCTOR, INSTRUCTOR.toUpperCase()] },
    { ...item, instructorIds: Array.from({ length: 11 }, (_, n) => uuid(n)) }, { ...item, expectedRevision: -1 }, { ...item, expectedRevision: null },
    { ...item, evidence: {} }, { ...item, reason: "x" }, { ...item, source: "MANUAL" }, null,
  ]) assert.equal(parseRecoveryApplyBody({ confirmed: true, items: [wrong] }, 5).ok, false, JSON.stringify(wrong));
  assert.equal(parseRecoveryApplyBody({ confirmed: true, items: [item, item] }, 5).ok, false);
  assert.equal(parseRecoveryApplyBody({ confirmed: true, items: Array.from({ length: 6 }, (_, n) => ({ ...item, sessionId: uuid(n) })) }, 5).ok, false);
  assert.equal(parseRecoveryApplyBody({ confirmed: true, items: [item], actorId: ADMIN }, 5).ok, false);
});

test("resposta perdida: a releitura compara os vínculos pedidos com os atuais", () => {
  const asked = [{ sessionId: uuid(1), expectedRevision: 0, instructorIds: [INSTRUCTOR, SECOND] }];
  assert.equal(recoverySavedState(asked, [{ sessionId: uuid(1), linkedIds: [SECOND, INSTRUCTOR] }]), "ALL");
  assert.equal(recoverySavedState(asked, [{ sessionId: uuid(1), linkedIds: [] }]), "NONE");
  assert.equal(recoverySavedState(asked, [{ sessionId: uuid(1), linkedIds: [SECOND] }]), "MIXED");
  assert.equal(recoverySavedState(asked, []), "MIXED");
});

test("check-ins: lê todas as páginas mesmo com corte do servidor; falha nunca vira 'sem evidência'", async () => {
  const data = Array.from({ length: 1205 }, (_, n) => ({ session_id: uuid(n % 2), checked_in_by: n === 0 ? null : n % 3 ? INSTRUCTOR : ADMIN }));
  const ranges: number[] = [];
  const reader = (cut: number, error: { message: string } | null = null) => {
    const query: Record<string, unknown> = {};
    for (const name of ["eq", "gt", "in", "order"]) query[name] = () => query;
    query.range = async (from: number, to: number) => { ranges.push(from); return { data: error ? null : data.slice(from, Math.min(to + 1, from + cut)), error }; };
    return { from: () => ({ select: () => query }) } as unknown as CheckinReader;
  };
  for (const cut of [1000, 400]) {
    const map = await fetchCheckins(reader(cut));
    assert.equal([...map.values()].flat().reduce((sum, item) => sum + item.checkins, 0), 1204, "sem perder nem repetir");
  }
  assert.ok(ranges.includes(400));
  await assert.rejects(fetchCheckins(reader(1000, { message: "x" })));
});

// --- Banco (PGlite) ------------------------------------------------------------------------

const db = await fullDatabase();
const fx = await rescheduleFixtures(async (sql, params = []) => (await db.query(sql, params)).rows as Row[]);
const { rows, one, call } = fx;
await rows(`insert into auth.users (id, email) values ($1::uuid, 'b1@teste.local'), ($2::uuid, 'b2@teste.local'), ($3::uuid, 'b3@teste.local') on conflict do nothing`, [SECOND, OFF, OPERATOR]);
await rows(
  `insert into public.admin_users (user_id, display_name, role, is_active) values
     ($1::uuid, 'Bia Segunda', 'INSTRUCTOR', true), ($2::uuid, 'Davi Desativado', 'INSTRUCTOR', true), ($3::uuid, 'Olga Operadora', 'OPERATOR', true) on conflict do nothing`, [SECOND, OFF, OPERATOR]);

const calls: string[] = [];
const sql = sqlRpc(db) as HistoryRpc;
const rpc: HistoryRpc = (name, args) => { calls.push(name); return sql(name, args); };
const checkins = async (ids: string[] = []) => {
  const map = new Map<string, { userId: string; checkins: number }[]>();
  for (const row of await rows(
    `select session_id::text as s, checked_in_by::text as u, count(*)::int as n from public.reservations
     where status = 'CONFIRMED' and checked_in_count > 0 and checked_in_by is not null and session_id = any($1::uuid[]) group by 1, 2`, [ids],
  )) map.set(row.s as string, [...(map.get(row.s as string) ?? []), { userId: row.u as string, checkins: row.n as number }]);
  return map;
};
const staff = async () => parseHistoryInstructorOptions(await rows(`select user_id::text, display_name, role::text, is_active from public.admin_users where role in ('ADMIN', 'INSTRUCTOR')`));
const deps = (userId = ADMIN, role = "ADMIN", env: Record<string, string> = ON, via = rpc): RecoveryHandlerDeps => ({ rpc: via, actor: { userId, role }, env, checkins, staff });

/** Turma encerrada com uma reserva por pessoa que fez check-in (null = sem check-in). */
async function ended(...by: (string | null)[]) {
  const session = await fx.makeSession(fx.IMERSAO.id as string, { price: fx.uniquePrice(), capacity: 24 }) as string;
  const bookings = [];
  for (let i = 0; i < by.length; i += 1) bookings.push(await fx.reserve(session, 2));
  await rows(`update public.sessions set starts_at = now() - interval '3 days' where id = $1::uuid`, [session]);
  for (const [i, user] of by.entries()) {
    if (!user) continue;
    await call(`public.admin_register_checkin($1::uuid, $2::uuid, 2, 'MANUAL', $3::uuid, true)`, [ADMIN, bookings[i].id, session]);
    await rows(`update public.reservations set checked_in_by = $2::uuid where id = $1::uuid`, [bookings[i].id, user]);
  }
  return session;
}
async function preview(ids: string[]) {
  const result = await handleRecoveryPreview(deps(), { sessionIds: ids });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.items as RecoveryPreviewItem[];
}
const choice = (item: RecoveryPreviewItem, instructorIds = item.suggested) => ({ sessionId: item.sessionId, expectedRevision: item.revision, instructorIds });
const apply = (items: unknown[], d = deps()) => handleRecoveryApply(d, { confirmed: true, items });
const links = (session: string) => rows(
  `select instructor_user_id::text as u, source, evidence, assigned_by::text as by, batch_id::text as batch, assignment_role as role from public.session_instructors where session_id = $1::uuid and removed_at is null order by 1`, [session]);
const totals = () => one(`select (select count(*)::int from public.session_instructors) as links, (select count(*)::int from public.admin_audit_log) as audit`);
const untouched = () => one(
  `select (select md5(string_agg(to_jsonb(r)::text, '|' order by r.id)) from public.reservations r) as reservations,
          (select md5(string_agg(to_jsonb(s)::text, '|' order by s.id)) from public.sessions s) as sessions,
          (select md5(coalesce(string_agg(to_jsonb(p)::text, '|' order by to_jsonb(p)::text), '')) from public.payment_events p) as payments,
          (select count(*)::int from public.session_operational_snapshots) as snapshots,
          (select count(*)::int from public.session_operational_records where outcome is not null) as outcomes`);

test("banco: prévia separa os grupos, não grava e não traz dado de cliente", async () => {
  const ids = [await ended(INSTRUCTOR, INSTRUCTOR, ADMIN), await ended(INSTRUCTOR, SECOND), await ended(ADMIN), await ended(null), uuid(404)];
  const before = await totals();
  const items = await preview(ids);
  assert.deepEqual(items.map((item) => [item.group, item.suggested, item.block]), [
    ["ONE", [INSTRUCTOR], null], ["MANY", [], null], ["ADMIN_ONLY", [], null], ["NO_EVIDENCE", [], "NO_EVIDENCE"], ["NO_EVIDENCE", [], "NOT_FOUND"],
  ]);
  assert.deepEqual(items[0].people.map((p) => [p.userId, p.kind, p.checkins]), [[INSTRUCTOR, "INSTRUCTOR", 2], [ADMIN, "ADMIN", 1]]);
  assert.deepEqual(await totals(), before);
  assert.doesNotMatch(JSON.stringify(items), /Cliente|holder|phone|\+55|@/);
});

test("banco: grava vários instrutores com origem, evidência, lote e auditoria; turma sem validação; nada mais muda", async () => {
  const [one1, many] = [await ended(INSTRUCTOR, INSTRUCTOR), await ended(INSTRUCTOR, ADMIN)];
  const items = await preview([one1, many]);
  const [before, rest] = [await totals(), await untouched()];
  const result = await apply([choice(items[0]), choice(items[1], [INSTRUCTOR, SECOND, ADMIN])]);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const batch = result.body.batchId;
  assert.deepEqual(await links(one1), [{ u: INSTRUCTOR, source: "BACKFILL", evidence: { kind: "CHECKIN_AUDIT", reference: "2 reservas com check-in", matchedBy: "check-in por instrutor" }, by: ADMIN, batch, role: null }]);
  const evidence = new Map((await links(many)).map((link) => [link.u, link.evidence as Record<string, string>]));
  assert.equal(evidence.size, 3);
  assert.equal(evidence.get(INSTRUCTOR)!.reference, "1 reserva com check-in");
  assert.equal(evidence.get(ADMIN)!.matchedBy, "check-in por administrador");
  assert.equal(evidence.get(SECOND)!.kind, "ADMIN_NOTE", "acrescentado pelo administrador não finge ter check-in");
  const audit = await rows(
    `select action, reason, metadata ->> 'source' as source, actor_user_id::text as actor from public.admin_audit_log where metadata ->> 'batchId' = $1`, [batch]);
  assert.equal(audit.length, 4);
  for (const entry of audit) assert.deepEqual(entry, { action: "SESSION_INSTRUCTOR_ADDED", reason: "Recuperação histórica por check-in", source: "BACKFILL", actor: ADMIN });
  const after = await totals();
  assert.deepEqual([(after.links as number) - (before.links as number), (after.audit as number) - (before.audit as number)], [4, 4]);
  assert.deepEqual(await untouched(), rest, "reservas, check-ins, turmas, pagamentos, fotografias e situações intactos");

  const again = await apply([choice(items[0])]);
  assert.equal(again.status, 409, "repetir não duplica");
  assert.deepEqual(await totals(), after);
});

test("banco: vínculo existente nunca é alterado nem removido, nem com a mesma pessoa e a revisão certa", async () => {
  const session = await ended(INSTRUCTOR);
  await call(`public.admin_session_instructors_set($1::uuid, $2::uuid, 0, $3::jsonb, null)`, [ADMIN, session, JSON.stringify([{ userId: SECOND, role: "LEAD" }])]);
  const [item] = await preview([session]);
  assert.deepEqual([item.group, item.block, item.linkedIds, item.suggested], ["LINKED", "ALREADY_LINKED", [SECOND], []]);
  const before = [await links(session), await totals()];
  for (const ids of [[INSTRUCTOR], [SECOND], [SECOND, INSTRUCTOR]]) assert.equal((await apply([choice(item, ids)])).status, 409, ids.join());
  assert.deepEqual([await links(session), await totals()], before);
});

test("banco: vínculo criado entre a conferência e a gravação recusa o lote inteiro e fica preservado", async () => {
  const [good, raced] = [await ended(INSTRUCTOR), await ended(INSTRUCTOR)];
  const items = await preview([good, raced]);
  let batchCalls = 0;
  const racing: HistoryRpc = async (name, args) => {
    if (name === "admin_session_instructors_batch") batchCalls += 1;
    if (batchCalls === 2) await call(`public.admin_session_instructors_set($1::uuid, $2::uuid, 0, $3::jsonb, null)`, [ADMIN, raced, JSON.stringify([{ userId: SECOND }])]);
    return sql(name, args);
  };
  const result = await apply(items.map((item) => choice(item)), deps(ADMIN, "ADMIN", ON, racing));
  assert.equal(batchCalls, 2);
  assert.equal(result.status, 409);
  assert.deepEqual((result.body.problems as RecoveryProblem[]).map((p) => p.sessionId), [raced]);
  assert.equal((await links(good)).length, 0);
  assert.deepEqual((await links(raced)).map((l) => [l.u, l.source]), [[SECOND, "MANUAL"]]);
});

test("banco: vínculo removido antes gera aviso; revisão antiga é recusada", async () => {
  const session = await ended(INSTRUCTOR);
  const [stale] = await preview([session]);
  await call(`public.admin_session_instructors_set($1::uuid, $2::uuid, 0, $3::jsonb, null)`, [ADMIN, session, JSON.stringify([{ userId: INSTRUCTOR }])]);
  await call(`public.admin_session_instructors_set($1::uuid, $2::uuid, 1, '[]'::jsonb, 'Não participou')`, [ADMIN, session]);
  assert.equal(stale.previouslyRemoved, false);
  const [item] = await preview([session]);
  assert.deepEqual([item.previouslyRemoved, item.block, item.revision], [true, null, 2]);
  assert.equal((await apply([choice(stale)])).status, 409);
  assert.equal((await apply([choice(item)])).status, 200);
});

test("banco: sem evidência e pessoa não elegível são recusadas; nada é gravado", async () => {
  const [none, some, off] = [await ended(null), await ended(INSTRUCTOR), await ended(OFF)];
  await rows(`update public.admin_users set is_active = false where user_id = $1::uuid`, [OFF]);
  const [n, s, o] = await preview([none, some, off]);
  assert.deepEqual([o.group, o.suggested, o.people[0].selectable], ["ONE", [], false]);
  const before = await totals();
  assert.equal((await apply([choice(n, [INSTRUCTOR])])).status, 422);
  for (const [item, user] of [[o, OFF], [s, OPERATOR], [s, uuid(1)]] as const) {
    const result = await apply([choice(item, [user])]);
    assert.equal(result.status, 409);
    assert.match((result.body.problems as RecoveryProblem[])[0].message, /não está ativo|não pode ser vinculado/);
  }
  assert.deepEqual(await totals(), before);
});

test("banco: flags e papéis fecham antes do banco; papel falsificado é recusado pelo banco", async () => {
  const [item] = await preview([await ended(INSTRUCTOR)]);
  const body = { confirmed: true, items: [choice(item)] };
  const before = calls.length;
  for (const name of Object.keys(FLAGS)) {
    assert.equal((await handleRecoveryPreview(deps(ADMIN, "ADMIN", { ...ON, [name]: "" }), { sessionIds: [item.sessionId] })).status, 404, name);
    assert.equal((await handleRecoveryApply(deps(ADMIN, "ADMIN", { ...ON, [name]: "" }), body)).status, 404, name);
  }
  for (const [user, role] of [[OPERATOR, "OPERATOR"], [INSTRUCTOR, "INSTRUCTOR"]]) assert.equal((await handleRecoveryApply(deps(user, role), body)).status, 403);
  assert.equal((await handleRecoveryApply(deps(), { ...body, confirmed: false })).status, 400);
  assert.equal((await handleRecoveryPreview(deps(ADMIN, "ADMIN", FLAGS), { sessionIds: Array.from({ length: 6 }, (_, n) => uuid(n)) })).status, 400, "limite padrão de 5");
  assert.equal(calls.length, before, "nenhuma chamada ao banco");
  assert.equal((await handleRecoveryApply(deps(OPERATOR, "ADMIN"), body)).status, 403);
  assert.equal((await handleRecoveryPreview(deps(INSTRUCTOR, "ADMIN"), { sessionIds: [item.sessionId] })).status, 403);
});

// --- Contratos de código ---------------------------------------------------------------------

test("código: portas antes da leitura, só a RPC de lote da F1, sem log e sem dado de cliente", () => {
  const page = source("app/admin/historico/recuperar-instrutores/page.tsx");
  const gate = page.indexOf("if (!isInstructorRecoveryEnabled() || !canWriteSessionHistory(context.profile.role)) notFound();");
  assert.ok(gate > page.indexOf("await requireAdmin()") && gate < page.indexOf("await searchParams"));
  const data = source("lib/admin/session-history-recovery-data.ts");
  assert.deepEqual([...data.matchAll(/rpc\("([a-z_]+)"/g)].map((m) => m[1]), ["admin_session_instructors_batch"]);
  assert.doesNotMatch(data, /\.(insert|update|upsert|delete)\(|outcome_batch/);
  assert.match(data, /\.select\("session_id, checked_in_by"\)/);
  const ui = source("components/admin/history/recovery-workbench.tsx");
  assert.match(ui, /const \[selected, setSelected\] = useState<string\[\]>\(\[\]\)/);
  assert.match(ui, /const \[confirmed, setConfirmed\] = useState\(false\)/);
  for (const file of ["lib/admin/session-history-recovery.ts", "lib/admin/session-history-recovery-data.ts", "lib/admin/session-history-recovery-handlers.ts", "app/admin/historico/recuperar-instrutores/page.tsx", "components/admin/history/recovery-workbench.tsx"]) {
    assert.doesNotMatch(source(file), /console\.|holderName|holderPhone|full_name|customer_/, file);
  }
  assert.doesNotMatch(ui, /recovery-(data|handlers)|supabase/);
});
