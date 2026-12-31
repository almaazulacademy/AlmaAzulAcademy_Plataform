/**
 * Histórico de Experiências — F4-A (validação em lote).
 *
 * Regras puras (flag, limite, grupos, URL, corpo, avisos) e, de ponta a ponta,
 * as funções das rotas contra a RPC de lote da F1 num Postgres em memória.
 * Nenhum teste fala com produção; nomes e telefones são fictícios.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { historyDetailHref, safeHistoryReturnPath } from "../lib/admin/session-history-detail.ts";
import type { HistoryRow } from "../lib/admin/session-history.ts";
import {
  BATCH_DEFAULT_LIMIT,
  batchGroupOf,
  batchHref,
  batchSavedState,
  batchWarnings,
  groupBatchRows,
  historyBatchLimit,
  isSessionHistoryBatchEnabled,
  parseBatchApplyBody,
  parseBatchFilters,
  parseBatchPreviewBody,
  pendingGroup,
  type BatchPreviewItem,
  type BatchProblem,
} from "../lib/admin/session-history-batch.ts";
import { fetchBatchRows, fetchCancelledCounts, type CancelledReader } from "../lib/admin/session-history-batch-data.ts";
import { handleBatchApply, handleBatchPreview, type BatchHandlerDeps } from "../lib/admin/session-history-batch-handlers.ts";
import type { HistoryRpc } from "../lib/admin/session-history-data.ts";
import { fullDatabase } from "./support/full-database.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";
import { sqlRpc } from "./support/sql-rpc.ts";

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const FLAGS = { SESSION_HISTORY_ADMIN_ENABLED: "true", SESSION_HISTORY_DETAIL_ENABLED: "true", SESSION_HISTORY_WRITE_ENABLED: "true", SESSION_HISTORY_BATCH_ENABLED: "true" };
const ON = { ...FLAGS, SESSION_HISTORY_BATCH_MAX_SIZE: "100" };
const OPERATOR = "c0000000-0000-4000-8000-0000000004a1";
const uuid = (n: number) => `d0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const FINGERPRINT = "a".repeat(32);

// --- Regras puras ----------------------------------------------------------------

test("flag: desligada por padrão; exige as três anteriores e o valor exato", () => {
  assert.equal(isSessionHistoryBatchEnabled({}), false);
  assert.equal(isSessionHistoryBatchEnabled(FLAGS), true);
  for (const name of Object.keys(FLAGS)) assert.equal(isSessionHistoryBatchEnabled({ ...FLAGS, [name]: undefined }), false, name);
  for (const value of ["1", "on", "yes", ""]) assert.equal(isSessionHistoryBatchEnabled({ ...FLAGS, SESSION_HISTORY_BATCH_ENABLED: value }), false, value);
  const env = source(".env.example");
  assert.match(env, /^# SESSION_HISTORY_BATCH_ENABLED=true$/m);
  assert.doesNotMatch(env, /^SESSION_HISTORY_BATCH/m);
});

test("tamanho do lote: 5 por padrão; configuração inválida nunca aumenta o limite", () => {
  assert.equal(BATCH_DEFAULT_LIMIT, 5);
  for (const value of [undefined, "", "0", "101", "-1", "5.5", "abc", "1000"]) assert.equal(historyBatchLimit({ SESSION_HISTORY_BATCH_MAX_SIZE: value }), 5, String(value));
  assert.equal(historyBatchLimit({ SESSION_HISTORY_BATCH_MAX_SIZE: "100" }), 100);
});

test("grupos: presença, sem reservas, reservas sem presença e validadas; sem duplicar turma", () => {
  assert.equal(pendingGroup({ confirmedReservations: 2, presentParticipants: 1 }), "WITH_PRESENCE");
  assert.equal(pendingGroup({ confirmedReservations: 0, presentParticipants: 0 }), "WITHOUT_BOOKINGS");
  assert.equal(pendingGroup({ confirmedReservations: 3, presentParticipants: 0 }), "WITHOUT_PRESENCE");
  const row = (n: number, situation: string, confirmedReservations: number, presentParticipants: number) =>
    ({ sessionId: uuid(n), situation, live: { confirmedReservations, presentParticipants } }) as unknown as HistoryRow;
  assert.equal(batchGroupOf(row(1, "HELD", 1, 1)), "VALIDATED");
  assert.equal(batchGroupOf(row(1, "NOT_HELD", 0, 0)), "VALIDATED");
  for (const situation of ["CANCELLED", "IN_PROGRESS", "SCHEDULED"]) assert.equal(batchGroupOf(row(1, situation, 0, 0)), null);
  const groups = groupBatchRows([row(1, "ENDED_WITH_PRESENCE", 1, 1), row(1, "ENDED_WITH_PRESENCE", 1, 1), row(2, "ENDED_PENDING", 0, 0), row(3, "ENDED_PENDING", 2, 0)]);
  assert.deepEqual(Object.values(groups).map((items) => items.length), [1, 1, 1, 0]);
});

test("filtros: todo o histórico por padrão; URL canônica de ida e volta; opção desconhecida é ignorada com aviso", () => {
  const options = { bases: [{ slug: "lago-norte", id: uuid(1) }], experienceIds: [uuid(2)] };
  const initial = parseBatchFilters({}, options);
  assert.equal(initial.filters.history.period, "ALL");
  assert.equal(initial.filters.group, "WITH_PRESENCE");
  assert.deepEqual(initial.notices, []);
  assert.equal(batchHref(initial.filters), "/admin/historico/validar-lote");

  for (const params of [
    { periodo: "mes", mes: "2026-08", base: "lago-norte", experiencia: uuid(2), grupo: "sem-reservas" },
    { periodo: "personalizado", de: "2026-08-01", ate: "2026-08-19", grupo: "sem-presenca" },
    { periodo: "30dias", grupo: "validadas" },
  ]) {
    const { filters, notices } = parseBatchFilters(params, options);
    assert.deepEqual(notices, []);
    const href = batchHref(filters);
    assert.deepEqual(Object.fromEntries(new URL(href, "https://x.test").searchParams), params);
    // O detalhe volta exatamente para esta tela.
    assert.equal(safeHistoryReturnPath(href), href);
    assert.match(historyDetailHref(uuid(9), href), /\?voltar=%2Fadmin%2Fhistorico%2Fvalidar-lote/);
  }
  assert.equal(batchHref(initial.filters, { page: 3 }), "/admin/historico/validar-lote?pagina=3");
  for (const grupo of ["xyz", "constructor", "__proto__"]) {
    const bad = parseBatchFilters({ grupo }, options);
    assert.equal(bad.filters.group, "WITH_PRESENCE");
    assert.deepEqual(bad.notices, ["INVALID_OPTION"]);
  }
  for (const path of ["/admin/historico/validar-lote/x", "/admin/historico/validar-lotes", "//admin/historico/validar-lote", "/admin/cupons"]) assert.equal(safeHistoryReturnPath(path), "/admin/historico", path);
});

test("corpo: só as chaves do contrato, sem repetição, dentro do limite e com confirmação explícita", () => {
  const item = { sessionId: uuid(1), outcome: "HELD", notHeldReason: null, expectedFingerprint: FINGERPRINT };
  assert.equal(parseBatchApplyBody({ confirmed: true, items: [item] }, 5).ok, true);
  for (const confirmed of [undefined, false, "true", 1]) assert.equal(parseBatchApplyBody({ confirmed, items: [item] }, 5).ok, false);
  for (const bad of [
    { ...item, outcome: "MAYBE" }, { ...item, outcome: "NOT_HELD" }, { ...item, outcome: "NOT_HELD", notHeldReason: "X" },
    { ...item, notHeldReason: "WEATHER" }, { ...item, expectedFingerprint: "x" }, { ...item, sessionId: "1" },
    { ...item, expectedRevision: 3 }, { ...item, revisionReason: "troca" }, null,
  ]) assert.equal(parseBatchApplyBody({ confirmed: true, items: [bad] }, 5).ok, false, JSON.stringify(bad));
  assert.equal(parseBatchApplyBody({ confirmed: true, items: [item], actorId: ADMIN }, 5).ok, false);
  assert.equal(parseBatchApplyBody({ confirmed: true, items: [item, { ...item, sessionId: uuid(1).toUpperCase() }] }, 5).ok, false, "repetida");
  const many = Array.from({ length: 6 }, (_, n) => uuid(n));
  assert.deepEqual(parseBatchPreviewBody({ sessionIds: many }, 5), { ok: false, message: "Cada lote pode ter no máximo 5 experiências." });
  assert.equal(parseBatchPreviewBody({ sessionIds: many }, 6).ok, true);
  assert.equal(parseBatchPreviewBody({ sessionIds: [] }, 5).ok, false);
});

test("avisos: transferidas, reagendadas, canceladas e presença incompleta; sem registro nunca vira ausência", () => {
  const live = { capacity: 24, confirmedReservations: 2, confirmedParticipants: 5, presentParticipants: 3, registeredAbsences: 0, participantsWithoutInfo: 2 };
  assert.deepEqual(batchWarnings(live, { moved: 0, standby: 0, awaiting: 0, cancelled: 0 }), ["2 participantes sem registro de presença. Ficam como \"sem informação\", não como ausência."]);
  assert.equal(batchWarnings({ ...live, participantsWithoutInfo: 0 }, { moved: 1, standby: 1, awaiting: 1, cancelled: 2 }).length, 4);
});

test("resposta perdida: a releitura diz se o lote foi gravado, não foi, ou não dá para saber", () => {
  const asked = [{ sessionId: uuid(1), outcome: "HELD" as const }, { sessionId: uuid(2), outcome: "NOT_HELD" as const }];
  assert.equal(batchSavedState(asked, asked.map((i) => ({ sessionId: i.sessionId, currentOutcome: i.outcome }))), "ALL");
  assert.equal(batchSavedState(asked, asked.map((i) => ({ sessionId: i.sessionId, currentOutcome: null }))), "NONE");
  assert.equal(batchSavedState(asked, [{ sessionId: uuid(1), currentOutcome: "HELD" }]), "MIXED");
});

test("canceladas: conta por turma; falha ou resposta cortada interrompe a prévia, nunca some com o aviso", async () => {
  const reader = (data: unknown, error: { message: string } | null = null) =>
    ({ from: () => ({ select: () => ({ eq: () => ({ in: async () => ({ data, error }) }) }) }) }) as CancelledReader;
  assert.deepEqual([...await fetchCancelledCounts(reader([{ session_id: "a" }, { session_id: "a" }, { session_id: "b" }]), ["a", "b"])], [["a", 2], ["b", 1]]);
  await assert.rejects(fetchCancelledCounts(reader(null, { message: "x" }), ["a"]));
  await assert.rejects(fetchCancelledCounts(reader(Array.from({ length: 1000 }, () => ({ session_id: "a" }))), ["a"]));
});

// --- Banco (PGlite) -----------------------------------------------------------------

const db = await fullDatabase();
const fx = await rescheduleFixtures(async (sql, params = []) => (await db.query(sql, params)).rows as Row[]);
const { rows, one, call } = fx;
await rows(`insert into auth.users (id, email) values ($1::uuid, 'opf4@teste.local') on conflict do nothing`, [OPERATOR]);
await rows(`insert into public.admin_users (user_id, display_name, role, is_active) values ($1::uuid, 'Olga Operadora', 'OPERATOR', true) on conflict do nothing`, [OPERATOR]);

const calls: string[] = [];
const sql = sqlRpc(db) as HistoryRpc;
const rpc: HistoryRpc = (name, args) => { calls.push(name); return sql(name, args); };
const cancelledCounts = async (ids: string[]) => new Map((await rows(
  `select session_id::text as id, count(*)::int as n from public.reservations where status = 'CANCELLED' and session_id = any($1::uuid[]) group by 1`, [ids],
)).map((row) => [row.id as string, row.n as number]));
const deps = (userId = ADMIN, role = "ADMIN", env: Record<string, string> = ON, via = rpc): BatchHandlerDeps => ({ rpc: via, actor: { userId, role }, env, cancelledCounts });

async function ended(quantities: number[], present: (number | null)[] = [], days = 3) {
  const session = await fx.makeSession(fx.IMERSAO.id as string, { price: fx.uniquePrice(), capacity: 24 });
  const bookings = [];
  for (const quantity of quantities) bookings.push(await fx.reserve(session, quantity));
  await rows(`update public.sessions set starts_at = now() - make_interval(days => $2::int) where id = $1::uuid`, [session, days]);
  for (const [index, count] of present.entries()) {
    if (count !== null) await call(`public.admin_register_checkin($1::uuid, $2::uuid, $3, 'MANUAL', $4::uuid, true)`, [ADMIN, bookings[index].id, count, session]);
  }
  return { session: session as string, bookings };
}

async function preview(sessionIds: string[]) {
  const result = await handleBatchPreview(deps(), { sessionIds });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.items as BatchPreviewItem[];
}
const choice = (item: BatchPreviewItem, outcome = item.outcome, notHeldReason: string | null = outcome === "NOT_HELD" ? item.suggestedReason ?? "WEATHER" : null) =>
  ({ sessionId: item.sessionId, outcome, notHeldReason, expectedFingerprint: item.fingerprint });
const totals = async () => one(
  `select (select count(*)::int from public.session_operational_snapshots) as snapshots,
          (select count(*)::int from public.session_operational_records) as records,
          (select count(*)::int from public.admin_audit_log) as audit`);
const commercial = async () => one(
  `select (select md5(string_agg(to_jsonb(r)::text, '|' order by r.id)) from public.reservations r) as reservations,
          (select md5(string_agg(to_jsonb(s)::text, '|' order by s.id)) from public.sessions s) as sessions,
          (select md5(coalesce(string_agg(to_jsonb(p)::text, '|' order by to_jsonb(p)::text), '')) from public.payment_events p) as payments,
          (select md5(coalesce(string_agg(to_jsonb(p)::text, '|' order by to_jsonb(p)::text), '')) from public.payment_refunds p) as refunds`);

test("banco: prévia separa os grupos, sugere sem gravar e não traz dado de cliente", async () => {
  const held = await ended([2, 3], [2, null]);
  const empty = await ended([]);
  const unknown = await ended([4]);
  const before = await totals();
  const items = await preview([held.session, empty.session, unknown.session, uuid(404)]);
  assert.deepEqual(items.map((item) => [item.outcome, item.suggestedReason, item.block]), [
    ["HELD", null, null], ["NOT_HELD", "NO_PARTICIPANTS", null], [null, null, "INDIVIDUAL_ONLY"], [null, null, "NOT_FOUND"],
  ]);
  assert.match(items[0].warnings.join(), /3 participantes sem registro/);
  assert.equal(items[0].live!.registeredAbsences, 0, "sem check-in não é ausência");
  assert.deepEqual(await totals(), before, "prévia não grava");
  assert.doesNotMatch(JSON.stringify(items), /Cliente|holder|phone|\+55|@/);
});

test("banco: reserva cancelada ou em Stand-by gera aviso e o motivo deixa de vir preenchido", async () => {
  const cancelled = await ended([2]);
  await rows(`update public.reservations set status = 'CANCELLED' where id = $1::uuid`, [cancelled.bookings[0].id]);
  const session = await fx.makeSession(fx.IMERSAO.id as string, { price: fx.uniquePrice(), capacity: 24 });
  const booking = await fx.reserve(session, 2);
  await fx.setStandby(booking.id);
  await rows(`update public.sessions set starts_at = now() - interval '3 days' where id = $1::uuid`, [session]);
  const [a, b] = await preview([cancelled.session, session as string]);
  assert.deepEqual([a.outcome, a.suggestedReason, a.warnings], ["NOT_HELD", null, ["1 reserva cancelada."]]);
  assert.equal(b.suggestedReason, null);
  assert.match(b.warnings.join(), /Stand-by/);
  assert.match(b.warnings.join(), /reagendamento/);
});

test("banco: grava o lote com o mesmo batchId, uma fotografia e uma auditoria por turma; nada comercial muda", async () => {
  const held = await ended([2, 1], [2, 0]);
  const empty = await ended([]);
  const items = await preview([held.session, empty.session]);
  const [before, untouched] = [await totals(), await commercial()];
  const result = await handleBatchApply(deps(), { confirmed: true, items: items.map((item) => choice(item)) });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.saved, 2);
  const after = await totals();
  assert.deepEqual([after.snapshots as number - (before.snapshots as number), after.audit as number - (before.audit as number)], [2, 2]);
  assert.deepEqual(await commercial(), untouched, "reservas, turmas e pagamentos intactos");
  const saved = await rows(
    `select s.session_id::text as id, s.outcome, s.not_held_reason as reason, s.batch_id::text as batch, s.confirmed_participants as confirmed, s.present_participants as present,
            s.registered_absences as absent, (select count(*)::int from public.session_operational_snapshot_items i where i.snapshot_id = s.id) as items
     from public.session_operational_snapshots s where s.session_id = any($1::uuid[])`, [[held.session, empty.session]]);
  const byId = new Map(saved.map((row) => [row.id, row]));
  assert.deepEqual(byId.get(held.session), { id: held.session, outcome: "HELD", reason: null, batch: result.body.batchId, confirmed: 3, present: 2, absent: 1, items: 2 });
  assert.deepEqual(byId.get(empty.session), { id: empty.session, outcome: "NOT_HELD", reason: "NO_PARTICIPANTS", batch: result.body.batchId, confirmed: 0, present: 0, absent: 0, items: 0 });

  // Repetir o mesmo pedido: recusado, sem fotografia a mais.
  const again = await handleBatchApply(deps(), { confirmed: true, items: items.map((item) => choice(item)) });
  assert.equal(again.status, 409);
  assert.equal((again.body.problems as BatchProblem[]).length, 2);
  assert.deepEqual(await totals(), after);
  const reread = await preview([held.session, empty.session]);
  assert.deepEqual(reread.map((item) => [item.currentOutcome, item.block]), [["HELD", "ALREADY_VALIDATED"], ["NOT_HELD", "ALREADY_VALIDATED"]]);
});

test("banco: tudo ou nada — uma turma que mudou impede o lote inteiro e é apontada", async () => {
  const good = await ended([2], [2]);
  const changed = await ended([3], [3]);
  const items = await preview([good.session, changed.session]);
  await rows(`update public.reservations set checked_in_count = 1 where id = $1::uuid`, [changed.bookings[0].id]);
  const before = await totals();
  const result = await handleBatchApply(deps(), { confirmed: true, items: items.map((item) => choice(item)) });
  assert.equal(result.status, 409);
  assert.deepEqual((result.body.problems as BatchProblem[]).map((p) => p.sessionId), [changed.session]);
  assert.deepEqual(await totals(), before, "nem a turma boa foi gravada");
});

test("banco: mudança entre o ensaio e a gravação também recusa tudo, com a turma apontada", async () => {
  const good = await ended([2], [2]);
  const changed = await ended([2], [2]);
  const items = await preview([good.session, changed.session]);
  const before = await totals();
  let batchCalls = 0;
  const racing: HistoryRpc = async (name, args) => {
    batchCalls += 1;
    if (batchCalls === 2) await rows(`update public.reservations set checked_in_count = 1 where id = $1::uuid`, [changed.bookings[0].id]);
    return sql(name, args);
  };
  const result = await handleBatchApply(deps(ADMIN, "ADMIN", ON, racing), { confirmed: true, items: items.map((item) => choice(item)) });
  assert.equal(batchCalls, 2);
  assert.equal(result.status, 409);
  assert.deepEqual((result.body.problems as BatchProblem[]).map((p) => p.sessionId), [changed.session]);
  assert.deepEqual(await totals(), before);
});

test("banco: o servidor recusa no lote reservas sem presença e situação contrária às evidências", async () => {
  const unknown = await ended([4]);
  const held = await ended([2], [2]);
  const empty = await ended([]);
  const [u, h, e] = await preview([unknown.session, held.session, empty.session]);
  const before = await totals();
  for (const forged of [choice(u, "HELD"), choice(u, "NOT_HELD", "WEATHER"), choice(h, "NOT_HELD", "WEATHER"), choice(e, "HELD")]) {
    const result = await handleBatchApply(deps(), { confirmed: true, items: [forged] });
    assert.equal(result.status, 422, JSON.stringify(forged));
    assert.equal((result.body.problems as BatchProblem[])[0].sessionId, forged.sessionId);
  }
  assert.deepEqual(await totals(), before);
});

test("banco: flags e papéis fecham antes do banco; papel falsificado é recusado pelo banco", async () => {
  const { session } = await ended([1], [1]);
  const [item] = await preview([session]);
  const body = { confirmed: true, items: [choice(item)] };
  const before = calls.length;
  for (const name of Object.keys(FLAGS)) {
    const env = { ...ON, [name]: "" };
    assert.equal((await handleBatchPreview(deps(ADMIN, "ADMIN", env), { sessionIds: [session] })).status, 404, name);
    assert.equal((await handleBatchApply(deps(ADMIN, "ADMIN", env), body)).status, 404, name);
  }
  for (const [user, role] of [[OPERATOR, "OPERATOR"], [INSTRUCTOR, "INSTRUCTOR"]]) assert.equal((await handleBatchApply(deps(user, role), body)).status, 403);
  assert.equal((await handleBatchApply(deps(), { ...body, confirmed: false })).status, 400);
  assert.equal(calls.length, before, "nenhuma chamada ao banco");
  assert.equal((await handleBatchApply(deps(OPERATOR, "ADMIN"), body)).status, 403);
  assert.equal((await handleBatchPreview(deps(INSTRUCTOR, "ADMIN"), { sessionIds: [session] })).status, 403);
});

test("banco: limite padrão de 5 vale no servidor", async () => {
  const ids = Array.from({ length: 6 }, (_, n) => uuid(n));
  const result = await handleBatchPreview(deps(ADMIN, "ADMIN", FLAGS), { sessionIds: ids });
  assert.equal(result.status, 400);
});

test("banco: leitura percorre todas as páginas e alcança turmas anteriores a 19/08", async () => {
  const old = await ended([]);
  await rows(`update public.sessions set starts_at = '2026-08-06 12:00+00' where id = $1::uuid`, [old.session]);
  await rows(
    `insert into public.sessions (experience_id, starts_at, duration_minutes, price_cents, capacity, status)
     select $1::uuid, timestamptz '2025-01-01 12:00+00' + g * interval '1 day', 90, 10000 + g, 12, 'CLOSED' from generate_series(1, 230) g`, [fx.IMERSAO.id]);
  const { rows: found, truncated } = await fetchBatchRows(rpc, ADMIN, { scope: "ENDED" });
  const total = (await one(`select count(*)::int as n from public.sessions where starts_at + make_interval(mins => duration_minutes) <= now()`)).n;
  assert.equal(truncated, false);
  assert.equal(found.length, total);
  assert.equal(new Set(found.map((row) => row.sessionId)).size, total, "nenhuma repetida ou perdida entre páginas");
  assert.ok(groupBatchRows(found).WITHOUT_BOOKINGS.some((row) => row.sessionId === old.session));
});

// --- Contratos de código ---------------------------------------------------------------

test("código: portas antes da leitura, só a RPC de lote da F1, sem log, nada começa marcado", () => {
  const page = source("app/admin/historico/validar-lote/page.tsx");
  const gate = page.indexOf("if (!isSessionHistoryBatchEnabled() || !canWriteSessionHistory(context.profile.role)) notFound();");
  assert.ok(page.indexOf("await requireAdmin()") < gate && gate < page.indexOf("await searchParams"));
  assert.match(page, /export const dynamic = "force-dynamic";/);
  const data = source("lib/admin/session-history-batch-data.ts");
  assert.deepEqual([...data.matchAll(/rpc\("([a-z_]+)"/g)].map((m) => m[1]), ["admin_session_outcome_batch"]);
  assert.doesNotMatch(data, /\.(insert|update|upsert|delete)\(|instructors_batch/);
  const ui = source("components/admin/history/batch-workbench.tsx");
  assert.match(ui, /useState<string\[\]>\(\[\]\)/);
  assert.match(ui, /const \[confirmed, setConfirmed\] = useState\(false\)/);
  assert.doesNotMatch(ui, /session-history-batch-(data|handlers)|supabase/);
  for (const file of ["lib/admin/session-history-batch.ts", "lib/admin/session-history-batch-data.ts", "lib/admin/session-history-batch-handlers.ts", "app/admin/historico/validar-lote/page.tsx"]) {
    assert.doesNotMatch(source(file), /console\.|holderName|holderPhone/, file);
  }
  assert.match(source("app/admin/historico/page.tsx"), /canValidateBatch = isSessionHistoryBatchEnabled\(\) && canWriteSessionHistory/);
});
