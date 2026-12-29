/**
 * Histórico de Experiências — F4-B em PostgreSQL real: recuperações
 * simultâneas, edição manual no meio do lote e um lote de 100 turmas.
 *
 * Como no PostgREST, cada chamada roda numa transação com `service_role` até o
 * COMMIT (os gatilhos adiados das fotografias rodam nele). Obrigatório no CI.
 */

import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { after, test } from "node:test";

import type { RecoveryPreviewItem } from "../lib/admin/session-history-recovery.ts";
import { handleRecoveryApply, handleRecoveryPreview, type RecoveryHandlerDeps } from "../lib/admin/session-history-recovery-handlers.ts";
import type { HistoryRpc } from "../lib/admin/session-history-data.ts";
import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";
import { sqlRpc } from "./support/sql-rpc.ts";

const ON = {
  SESSION_HISTORY_ADMIN_ENABLED: "true", SESSION_HISTORY_DETAIL_ENABLED: "true", SESSION_HISTORY_WRITE_ENABLED: "true",
  SESSION_HISTORY_INSTRUCTOR_RECOVERY_ENABLED: "true", SESSION_HISTORY_INSTRUCTOR_RECOVERY_MAX_SIZE: "100",
};

const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;
if (!database) {
  test("histórico F4-B: lotes simultâneos em PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => {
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
  const deps = (client: typeof a): RecoveryHandlerDeps => ({
    rpc: asPostgrest(client), actor: { userId: ADMIN, role: "ADMIN" }, env: ON,
    checkins: async (ids = []) => new Map(ids.map((id) => [id, [{ userId: INSTRUCTOR, checkins: 1 }]])),
    staff: async () => [{ userId: INSTRUCTOR, displayName: "Igor", isActive: true, role: "INSTRUCTOR" as const }],
  });

  let hour = 0;
  const ended = async (n: number) => {
    const from = hour;
    hour += n;
    return (await fx.rows(
      `insert into public.sessions (experience_id, starts_at, duration_minutes, price_cents, capacity, status)
       select $1::uuid, timestamptz '2026-01-01 12:00+00' + g * interval '2 hours', 90, 70000 + g, 12, 'CLOSED' from generate_series($2::int + 1, $3::int) g returning id::text as id`,
      [fx.IMERSAO.id, from, from + n])).map((row) => row.id as string);
  };
  async function bodyFor(ids: string[]) {
    const result = await handleRecoveryPreview(deps(a), { sessionIds: ids });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return { confirmed: true, items: (result.body.items as RecoveryPreviewItem[]).map((item) => ({ sessionId: item.sessionId, expectedRevision: item.revision, instructorIds: item.suggested })) };
  }
  const links = async (ids: string[]) => (await fx.rows(`select source, count(*)::int as n from public.session_instructors where session_id = any($1::uuid[]) and removed_at is null group by 1 order by 1`, [ids])).map((row) => [row.source, row.n]);

  test("dois lotes com turmas em comum, em ordem inversa: um grava inteiro, o outro nada; sem impasse nem duplicidade", async () => {
    const [x, y, z] = await ended(3);
    const [first, second] = [await bodyFor([x, y]), await bodyFor([z, y, x])];
    const results = await Promise.all([handleRecoveryApply(deps(a), first), handleRecoveryApply(deps(b), second)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409], JSON.stringify(results.map((r) => r.body)));
    assert.deepEqual(await links([x, y, z]), [["BACKFILL", results[0].status === 200 ? 2 : 3]]);
  });

  test("edição manual aberta durante o lote: o lote espera, é recusado inteiro e o vínculo manual fica", async () => {
    const [x, y] = await ended(2);
    const body = await bodyFor([x, y]);
    await c.query("begin");
    await c.query(`select public.admin_session_instructors_set($1::uuid, $2::uuid, 0, $3::jsonb, null)`, [ADMIN, y, JSON.stringify([{ userId: ADMIN }])]);
    const pending = handleRecoveryApply(deps(a), body);
    let waiting = false;
    for (let i = 0; i < 200 && !waiting; i += 1) {
      waiting = ((await setup.query(`select count(*)::int as n from pg_locks where not granted`)).rows[0] as { n: number }).n > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await c.query("commit");
    const result = await pending;
    assert.ok(waiting, "o lote esperou a edição manual");
    assert.equal(result.status, 409);
    assert.deepEqual(await links([x, y]), [["MANUAL", 1]]);
  });

  test("lote de 100 turmas numa transação, bem abaixo do limite de tempo", async (t) => {
    const ids = await ended(100);
    const body = await bodyFor(ids);
    const started = performance.now();
    const result = await handleRecoveryApply(deps(a), body);
    const ms = Math.round(performance.now() - started);
    t.diagnostic(`100 turmas: ${ms} ms`);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(await links(ids), [["BACKFILL", 100]]);
    assert.ok(ms < 8_000, `${ms} ms`);
  });
}
