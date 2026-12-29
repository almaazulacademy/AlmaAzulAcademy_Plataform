/**
 * Histórico de Experiências — F4-C em PostgreSQL real: recuperações
 * simultâneas, edição manual no meio do lote.
 *
 * Como no PostgREST, cada chamada roda numa transação com `service_role` até o
 * COMMIT (os gatilhos adiados das fotografias rodam nele). Obrigatório no CI.
 */

import assert from "node:assert/strict";
import { after, test } from "node:test";

import type { RecoveryPreviewItem } from "../lib/admin/session-history-recovery.ts";
import type { RecoveryHandlerDeps } from "../lib/admin/session-history-recovery-handlers.ts";
import { handleSheetApply, handleSheetPreview } from "../lib/admin/session-history-sheet-handlers.ts";
import type { SheetEntry } from "../lib/admin/session-history-sheet.ts";
import type { HistoryRpc } from "../lib/admin/session-history-data.ts";
import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";
import { sqlRpc } from "./support/sql-rpc.ts";

const ON = {
  SESSION_HISTORY_ADMIN_ENABLED: "true", SESSION_HISTORY_DETAIL_ENABLED: "true", SESSION_HISTORY_WRITE_ENABLED: "true",
  SESSION_HISTORY_INSTRUCTOR_RECOVERY_ENABLED: "true", SESSION_HISTORY_INSTRUCTOR_SHEET_ENABLED: "true", SESSION_HISTORY_INSTRUCTOR_SHEET_MAX_SIZE: "100",
};

const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;
if (!database) {
  test("histórico F4-C: lotes simultâneos em PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => {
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

  // Uma Imersão por dia, com uma reserva confirmada, e a linha correspondente na planilha.
  let day = 0;
  const ended = async (n: number) => {
    const ids: string[] = [];
    const entries: SheetEntry[] = [];
    for (let i = 0; i < n; i += 1) {
      day += 1;
      const id = await fx.makeSession(fx.IMERSAO.id as string, { price: fx.uniquePrice(), capacity: 24 }) as string;
      await fx.reserve(id, 1);
      const [{ date }] = await fx.rows(
        `update public.sessions set starts_at = timestamptz '2026-01-01 12:00+00' + $2::int * interval '1 day' where id = $1::uuid returning to_char(starts_at, 'YYYY-MM-DD') as date`, [id, day]);
      ids.push(id);
      entries.push({ row: day, date: date as string, instructor: "Igor", type: "I", quantity: 1 });
    }
    return { ids, entries };
  };
  async function bodyFor(ids: string[], entries: SheetEntry[]) {
    const result = await handleSheetPreview(deps(a), { entries, sessionIds: ids });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const items = (result.body.items as RecoveryPreviewItem[]).map((item) => ({ sessionId: item.sessionId, expectedRevision: item.revision, instructorIds: item.suggested }));
    assert.ok(items.every((item) => item.instructorIds.length === 1));
    return { confirmed: true, entries, items };
  }
  const links = async (ids: string[]) => (await fx.rows(`select source, count(*)::int as n from public.session_instructors where session_id = any($1::uuid[]) and removed_at is null group by 1 order by 1`, [ids])).map((row) => [row.source, row.n]);

  test("dois lotes da planilha com turmas em comum, em ordem inversa: um grava inteiro, o outro nada", async () => {
    const { ids: [x, y, z], entries } = await ended(3);
    const [first, second] = [await bodyFor([x, y], entries), await bodyFor([z, y, x], entries)];
    const results = await Promise.all([handleSheetApply(deps(a), first), handleSheetApply(deps(b), second)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409], JSON.stringify(results.map((r) => r.body)));
    assert.deepEqual(await links([x, y, z]), [["BACKFILL", results[0].status === 200 ? 2 : 3]]);
  });

  test("edição manual aberta durante o lote da planilha: o lote espera, é recusado inteiro e o vínculo manual fica", async () => {
    const { ids: [x, y], entries } = await ended(2);
    const body = await bodyFor([x, y], entries);
    await c.query("begin");
    await c.query(`select public.admin_session_instructors_set($1::uuid, $2::uuid, 0, $3::jsonb, null)`, [ADMIN, y, JSON.stringify([{ userId: ADMIN }])]);
    const pending = handleSheetApply(deps(a), body);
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
}
