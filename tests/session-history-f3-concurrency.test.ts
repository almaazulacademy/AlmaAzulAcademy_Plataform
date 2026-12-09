/**
 * Histórico de Experiências — F3: escritas simultâneas em PostgreSQL real.
 *
 * As funções das rotas (`session-history-handlers.ts`) chamadas ao mesmo tempo
 * por conexões independentes, com as travas de verdade da F1:
 *
 * - dois administradores salvando instrutores com a mesma revisão: um grava, o
 *   outro recebe 409 com o estado atual — nada é sobrescrito em silêncio;
 * - duas validações da mesma turma: uma fotografia só;
 * - validação enquanto um check-in está aberto: a validação espera, vê o dado
 *   novo e recusa (`SESSION_DATA_CHANGED`) sem gravar;
 * - duas edições da observação: uma vence, a outra recebe o texto atual.
 *
 * Obrigatório no CI (`TEST_DATABASE_URL`); fora dele, pulado com aviso.
 */

import assert from "node:assert/strict";
import { after, test } from "node:test";

import { fetchSessionHistoryDetail, type HistoryRpc } from "../lib/admin/session-history-data.ts";
import { handleInstructorsSet, handleNotesUpdate, handleOutcomeRecord, type HistoryHandlerDeps } from "../lib/admin/session-history-handlers.ts";
import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";
import { sqlRpc } from "./support/sql-rpc.ts";

const ON = { SESSION_HISTORY_ADMIN_ENABLED: "true", SESSION_HISTORY_DETAIL_ENABLED: "true", SESSION_HISTORY_WRITE_ENABLED: "true" };
const SECOND = "c0000000-0000-4000-8000-0000000000e2";

const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;
if (!database) {
  test("histórico F3: escritas simultâneas em PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => {
    assert.fail("No CI, TEST_DATABASE_URL é obrigatório.");
  });
} else {
  const setup = await database.connect();
  const [a, b, c] = await Promise.all([database.connect(), database.connect(), database.connect()]);
  after(() => database.destroy());
  const fx = await rescheduleFixtures(async (sql, params = []) => (await setup.query(sql, params)).rows as Row[]);
  await fx.rows(`insert into auth.users (id, email) values ($1::uuid, 'f3b@teste.local') on conflict do nothing`, [SECOND]);
  await fx.rows(`insert into public.admin_users (user_id, display_name, role, is_active) values ($1::uuid, 'Bia Segunda', 'INSTRUCTOR', true) on conflict do nothing`, [SECOND]);

  const deps = (client: typeof a): HistoryHandlerDeps => ({ rpc: sqlRpc(client) as HistoryRpc, actor: { userId: ADMIN, role: "ADMIN" }, env: ON });

  async function ended(quantities: number[]) {
    const session = await fx.makeSession(fx.IMERSAO.id as string, { price: fx.uniquePrice(), capacity: 30 });
    const bookings = [];
    for (const quantity of quantities) bookings.push(await fx.reserve(session, quantity));
    await fx.rows(`update public.sessions set starts_at = now() - interval '1 day' where id = $1::uuid`, [session]);
    return { session, bookings };
  }

  const snapshotCount = async (session: string) =>
    (await fx.rows(`select count(*)::int as n from public.session_operational_snapshots where session_id = $1::uuid`, [session]))[0].n;

  test("dois administradores, mesma revisão de instrutores: um grava, o outro recebe 409 com o estado atual", async () => {
    const { session } = await ended([1]);
    const results = await Promise.all([
      handleInstructorsSet(deps(a), session, { expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] }),
      handleInstructorsSet(deps(b), session, { expectedRevision: 0, instructors: [{ userId: SECOND }] }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    const winner = results.findIndex((r) => r.status === 200);
    const loser = results[1 - winner];
    assert.equal(loser.body.code, "SESSION_INSTRUCTORS_CHANGED");
    const state = loser.body.state as { instructors: { userId: string }[]; revisions: { instructors: number } };
    assert.deepEqual(state.instructors.map((i) => i.userId), [winner === 0 ? INSTRUCTOR : SECOND]);
    assert.equal(state.revisions.instructors, 1);
    const active = await fx.rows(`select instructor_user_id::text as id from public.session_instructors where session_id = $1::uuid and removed_at is null`, [session]);
    assert.equal(active.length, 1, "nenhum vínculo do perdedor");
  });

  test("duas validações simultâneas da mesma turma: uma fotografia só; a outra recebe o conflito", async () => {
    const { session } = await ended([2]);
    const seen = await fetchSessionHistoryDetail(sqlRpc(setup) as HistoryRpc, ADMIN, session);
    const body = { outcome: "HELD", expectedRevision: 0, expectedFingerprint: seen.live.fingerprint };
    const results = await Promise.all([
      handleOutcomeRecord(deps(a), session, body),
      handleOutcomeRecord(deps(b), session, { ...body, outcome: "NOT_HELD", notHeldReason: "WEATHER" }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    assert.equal(results.find((r) => r.status === 409)!.body.code, "SESSION_OUTCOME_CHANGED");
    assert.equal(await snapshotCount(session), 1);
  });

  test("validação durante um check-in aberto: espera, vê o dado novo e recusa sem gravar", async () => {
    const { session, bookings } = await ended([2, 2]);
    const seen = await fetchSessionHistoryDetail(sqlRpc(setup) as HistoryRpc, ADMIN, session);
    await c.query("begin");
    await c.query(`select public.admin_register_checkin($1::uuid, $2::uuid, 2, 'MANUAL', $3::uuid, true)`, [ADMIN, bookings[0].id, session]);
    const pending = handleOutcomeRecord(deps(a), session, { outcome: "HELD", expectedRevision: 0, expectedFingerprint: seen.live.fingerprint });
    // A validação fica esperando a trava da reserva (ordem reserva → turma).
    let waiting = false;
    for (let i = 0; i < 100 && !waiting; i += 1) {
      const locks = await setup.query(`select count(*)::int as n from pg_locks where not granted`);
      waiting = (locks.rows[0] as { n: number }).n > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await c.query("commit");
    assert.ok(waiting, "a validação esperou o check-in");
    const result = await pending;
    assert.equal(result.status, 409);
    assert.equal(result.body.code, "SESSION_DATA_CHANGED");
    assert.equal((result.body.state as { live: { presentParticipants: number } }).live.presentParticipants, 2);
    assert.equal(await snapshotCount(session), 0);
  });

  test("duas edições simultâneas da observação: uma vence; a outra recebe o texto atual", async () => {
    const { session } = await ended([1]);
    const results = await Promise.all([
      handleNotesUpdate(deps(a), session, { expectedRevision: 0, notes: "Primeiro texto" }),
      handleNotesUpdate(deps(b), session, { expectedRevision: 0, notes: "Segundo texto" }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    const saved = (await fx.rows(`select admin_notes from public.session_operational_records where session_id = $1::uuid`, [session]))[0].admin_notes;
    assert.equal((results.find((r) => r.status === 409)!.body.state as { adminNotes: string }).adminNotes, saved);
  });
}
