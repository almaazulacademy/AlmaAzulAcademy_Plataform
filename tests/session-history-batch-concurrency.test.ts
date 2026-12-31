/**
 * Histórico de Experiências — F4-A em PostgreSQL real: lotes simultâneos,
 * check-in aberto durante o lote e um lote de 100 turmas.
 *
 * Como no PostgREST, cada chamada roda numa transação com `service_role` até o
 * COMMIT (os gatilhos adiados das fotografias rodam nele). Obrigatório no CI.
 */

import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { after, test } from "node:test";

import type { BatchPreviewItem } from "../lib/admin/session-history-batch.ts";
import { handleBatchApply, handleBatchPreview, type BatchHandlerDeps } from "../lib/admin/session-history-batch-handlers.ts";
import type { HistoryRpc } from "../lib/admin/session-history-data.ts";
import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { ADMIN, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";
import { sqlRpc } from "./support/sql-rpc.ts";

const ON = {
  SESSION_HISTORY_ADMIN_ENABLED: "true", SESSION_HISTORY_DETAIL_ENABLED: "true", SESSION_HISTORY_WRITE_ENABLED: "true",
  SESSION_HISTORY_BATCH_ENABLED: "true", SESSION_HISTORY_BATCH_MAX_SIZE: "100",
};

const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;
if (!database) {
  test("histórico F4-A: lotes simultâneos em PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => {
    assert.fail("No CI, TEST_DATABASE_URL é obrigatório.");
  });
} else {
  const setup = await database.connect();
  const [a, b, c] = await Promise.all([database.connect(), database.connect(), database.connect()]);
  after(() => database.destroy());
  const fx = await rescheduleFixtures(async (sql, params = []) => (await setup.query(sql, params)).rows as Row[]);

  const asPostgrest = (client: typeof a): HistoryRpc => async (name, args) => {
    await client.query("begin");
    await client.query("set local role service_role");
    const result = await sqlRpc(client)(name, args);
    if (result.error) {
      await client.query("rollback");
      return result;
    }
    try {
      await client.query("commit");
      return result;
    } catch (error) {
      return { data: null, error: { message: (error as Error).message } };
    }
  };
  const deps = (client: typeof a): BatchHandlerDeps => ({ rpc: asPostgrest(client), actor: { userId: ADMIN, role: "ADMIN" }, env: ON, cancelledCounts: async () => new Map() });

  async function held(quantity = 2) {
    const session = await fx.makeSession(fx.IMERSAO.id as string, { price: fx.uniquePrice(), capacity: 24 });
    const booking = await fx.reserve(session, quantity);
    await fx.rows(`update public.sessions set starts_at = now() - interval '2 days' where id = $1::uuid`, [session]);
    await fx.call(`public.admin_register_checkin($1::uuid, $2::uuid, $3, 'MANUAL', $4::uuid, true)`, [ADMIN, booking.id, quantity, session]);
    return { session: session as string, booking };
  }
  async function bodyFor(ids: string[]) {
    const result = await handleBatchPreview(deps(a), { sessionIds: ids });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return {
      confirmed: true,
      items: (result.body.items as BatchPreviewItem[]).map((item) => ({ sessionId: item.sessionId, outcome: item.outcome, notHeldReason: item.suggestedReason, expectedFingerprint: item.fingerprint })),
    };
  }
  const snapshots = async (ids: string[]) => (await fx.rows(`select count(*)::int as n from public.session_operational_snapshots where session_id = any($1::uuid[])`, [ids]))[0].n;

  test("dois lotes com turmas em comum, em ordem inversa: um grava inteiro, o outro nada; sem impasse", async () => {
    const [x, y, z] = [await held(), await held(), await held()];
    const first = await bodyFor([x.session, y.session]);
    const second = await bodyFor([z.session, y.session, x.session]);
    const results = await Promise.all([handleBatchApply(deps(a), first), handleBatchApply(deps(b), second)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409], JSON.stringify(results.map((r) => r.body)));
    assert.equal(await snapshots([x.session, y.session, z.session]), results[0].status === 200 ? 2 : 3);
  });

  test("check-in aberto durante o lote: o lote espera, vê o dado novo e recusa tudo", async () => {
    const [x, y] = [await held(), await held()];
    const body = await bodyFor([x.session, y.session]);
    await c.query("begin");
    await c.query(`select public.admin_register_checkin($1::uuid, $2::uuid, 1, 'MANUAL', $3::uuid, true)`, [ADMIN, y.booking.id, y.session]);
    const pending = handleBatchApply(deps(a), body);
    let waiting = false;
    for (let i = 0; i < 200 && !waiting; i += 1) {
      waiting = ((await setup.query(`select count(*)::int as n from pg_locks where not granted`)).rows[0] as { n: number }).n > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await c.query("commit");
    const result = await pending;
    assert.ok(waiting, "o lote esperou o check-in");
    assert.equal(result.status, 409);
    assert.equal(await snapshots([x.session, y.session]), 0);
  });

  test("lote de 100 turmas: grava todas numa transação, bem abaixo do limite de tempo", async (t) => {
    const ids: string[] = [];
    for (let i = 0; i < 50; i += 1) ids.push((await held()).session);
    const empty = await fx.rows(
      `insert into public.sessions (experience_id, starts_at, duration_minutes, price_cents, capacity, status)
       select $1::uuid, timestamptz '2026-01-01 12:00+00' + g * interval '2 hours', 90, 70000 + g, 12, 'CLOSED' from generate_series(1, 50) g returning id::text as id`, [fx.IMERSAO.id]);
    ids.push(...empty.map((row) => row.id as string));
    const body = await bodyFor(ids);
    const started = performance.now();
    const result = await handleBatchApply(deps(a), body);
    const ms = Math.round(performance.now() - started);
    t.diagnostic(`100 turmas: ${ms} ms`);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.saved, 100);
    assert.equal(await snapshots(ids), 100);
    assert.ok(ms < 8_000, `${ms} ms`);
  });
}
