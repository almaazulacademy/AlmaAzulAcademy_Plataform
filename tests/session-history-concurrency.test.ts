/**
 * Histórico de Experiências — concorrência, travas e bloqueios em PostgreSQL
 * real, uma conexão por trabalhador. Obrigatório no CI (`TEST_DATABASE_URL`).
 *
 * O PGlite tem uma conexão só e não mostra espera real por trava. Aqui cada
 * conexão é uma sessão independente do Postgres, com as travas de produção:
 * advisory locks do histórico, FOR UPDATE da pré-reserva, do pagamento e do
 * check-in, e as travas implícitas das FKs (FOR KEY SHARE).
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";

import type pg from "pg";

import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const INSTRUCTOR_B = "c0000000-0000-4000-8000-0000000000a2";

const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;
if (!database) {
  test("histórico de experiências: concorrência em PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => {
    assert.fail("No CI, TEST_DATABASE_URL é obrigatório.");
  });
} else {
  const setup = await database.connect();
  const pool = await Promise.all(Array.from({ length: 8 }, () => database.connect()));
  after(() => database.destroy());
  const fx = await rescheduleFixtures(async (sql, params = []) => (await setup.query(sql, params)).rows as Row[]);
  await fx.rows(`insert into auth.users (id, email) values ($1::uuid, 'b@teste.local') on conflict do nothing`, [INSTRUCTOR_B]);
  await fx.rows(`insert into public.admin_users (user_id, display_name, role, is_active) values ($1::uuid, 'Bruna Instrutora', 'INSTRUCTOR', true) on conflict do nothing`, [INSTRUCTOR_B]);

  const pids = await Promise.all(pool.map(async (client) => (await client.query(`select pg_backend_pid() as pid`)).rows[0].pid as number));

  async function ended(quantities: number[] = []) {
    const session = await fx.makeSession(fx.IMERSAO.id, { price: fx.uniquePrice(), capacity: 30 });
    const bookings = [];
    for (const quantity of quantities) bookings.push(await fx.reserve(session, quantity));
    await fx.rows(`update public.sessions set starts_at = now() - interval '1 day' where id = $1::uuid`, [session]);
    return { session, bookings };
  }

  async function value(client: pg.Client, expression: string, params: unknown[] = []) {
    return (await client.query(`select ${expression} as value`, params)).rows[0].value;
  }

  const setInstructors = (client: pg.Client, session: string, expected: number, instructors: unknown[], reason: string | null = null) =>
    value(client, `public.admin_session_instructors_set($1::uuid, $2::uuid, $3, $4::jsonb, $5)`, [ADMIN, session, expected, JSON.stringify(instructors), reason]);

  const instructorsBatch = (client: pg.Client, items: unknown[], dryRun: boolean) =>
    value(client, `public.admin_session_instructors_batch($1::uuid, $2::jsonb, $3, 'MANUAL', null)`, [ADMIN, JSON.stringify(items), dryRun]);

  const outcomeBatch = (client: pg.Client, items: unknown[], dryRun: boolean) =>
    value(client, `public.admin_session_outcome_batch($1::uuid, $2::jsonb, $3, null)`, [ADMIN, JSON.stringify(items), dryRun]);

  const recordOutcome = (client: pg.Client, session: string, outcome: string, reason: string | null, revision: number, fingerprint: string, revisionReason: string | null = null) =>
    value(client, `public.admin_session_outcome_record($1::uuid, $2::uuid, $3, $4, $5, $6, $7)`, [ADMIN, session, outcome, reason, revision, fingerprint, revisionReason]);

  const checkin = (client: pg.Client, reservation: string, count: number, session: string) =>
    value(client, `public.admin_register_checkin($1::uuid, $2::uuid, $3, 'MANUAL', $4::uuid, true)`, [ADMIN, reservation, count, session]);

  async function preview(session: string) {
    return (await outcomeBatch(setup, [{ sessionId: session }], true)).items[0];
  }

  function reasons(results: PromiseSettledResult<unknown>[]) {
    return results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason));
  }

  /** Espera a conexão `pid` ficar parada esperando uma trava (ou desiste em 5 s). */
  async function waitingOnLock(pid: number) {
    for (let i = 0; i < 100; i += 1) {
      const [row] = (await setup.query(`select wait_event_type from pg_stat_activity where pid = $1`, [pid])).rows;
      if (row?.wait_event_type === "Lock") return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  }

  /** Executa com limite de tempo: se a operação ficar bloqueada, falha em vez de travar o teste. */
  async function withTimeout<T>(client: pg.Client, run: () => Promise<T>) {
    await client.query(`set statement_timeout = '4s'`);
    try {
      return await run();
    } finally {
      await client.query(`reset statement_timeout`);
    }
  }

  async function snapshotsConsistent(session: string) {
    const rows = await fx.rows(
      `select s.id, s.confirmed_reservations, s.confirmed_participants, s.present_participants, s.registered_absences, s.participants_without_info,
              (select count(*)::int from public.session_operational_snapshot_items i where i.snapshot_id = s.id) as items,
              (select coalesce(sum(i.quantity), 0)::int from public.session_operational_snapshot_items i where i.snapshot_id = s.id) as quantity,
              (select coalesce(sum(i.checked_in_count), 0)::int from public.session_operational_snapshot_items i where i.snapshot_id = s.id) as present
       from public.session_operational_snapshots s where s.session_id = $1::uuid`,
      [session],
    );
    for (const row of rows) {
      assert.equal(row.items, row.confirmed_reservations);
      assert.equal(row.quantity, row.confirmed_participants);
      assert.equal(row.present, row.present_participants);
      assert.equal(row.confirmed_participants, row.present_participants + row.registered_absences + row.participants_without_info);
    }
    return rows;
  }

  test("8 edições simultâneas de instrutores com a mesma revisão: exatamente uma vence", async () => {
    for (let round = 0; round < 10; round += 1) {
      const { session } = await ended();
      const results = await Promise.allSettled(pool.map((client, n) => setInstructors(client, session, 0, [{ userId: n % 2 === 0 ? INSTRUCTOR : INSTRUCTOR_B }])));
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, JSON.stringify(reasons(results)));
      assert.ok(reasons(results).every((reason) => reason.includes("SESSION_INSTRUCTORS_CHANGED")), JSON.stringify(reasons(results)));
      const record = await fx.one(`select instructors_revision from public.session_operational_records where session_id = $1::uuid`, [session]);
      assert.equal(record.instructors_revision, 1);
      assert.equal((await fx.rows(`select 1 from public.session_instructors where session_id = $1::uuid and removed_at is null`, [session])).length, 1);
    }
  });

  test("8 validações simultâneas da mesma turma: uma fotografia só", async () => {
    for (let round = 0; round < 10; round += 1) {
      const { session, bookings } = await ended([2, 1]);
      await checkin(setup, bookings[0].id, 2, session);
      const seen = await preview(session);
      const results = await Promise.allSettled(pool.map((client) => recordOutcome(client, session, "HELD", null, seen.currentRevision, seen.currentFingerprint)));
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, JSON.stringify(reasons(results)));
      assert.ok(reasons(results).every((reason) => reason.includes("SESSION_OUTCOME_CHANGED")), JSON.stringify(reasons(results)));
      assert.equal((await snapshotsConsistent(session)).length, 1);
    }
  });

  test("8 edições simultâneas de observações: exatamente uma vence", async () => {
    for (let round = 0; round < 5; round += 1) {
      const { session } = await ended();
      const results = await Promise.allSettled(pool.map((client, n) => value(client, `public.admin_session_notes_update($1::uuid, $2::uuid, 0, $3)`, [ADMIN, session, `Nota ${n}`])));
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, JSON.stringify(reasons(results)));
      assert.ok(reasons(results).every((reason) => reason.includes("SESSION_NOTES_CHANGED")));
    }
  });

  test("lotes concorrentes com as turmas em ordem inversa: sem deadlock, um aplica e o outro é rejeitado inteiro", async () => {
    for (let round = 0; round < 5; round += 1) {
      const sessions = [];
      for (let i = 0; i < 20; i += 1) sessions.push((await ended()).session);
      const forward = sessions.map((sessionId) => ({ sessionId, expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] }));
      const backward = [...sessions].reverse().map((sessionId) => ({ sessionId, expectedRevision: 0, instructors: [{ userId: INSTRUCTOR_B }] }));
      const results = await Promise.allSettled([instructorsBatch(pool[0], forward, false), instructorsBatch(pool[1], backward, false)]);
      const refused = reasons(results);
      assert.ok(!refused.some((reason) => /deadlock/i.test(reason)), JSON.stringify(refused));
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, JSON.stringify(refused));
      assert.ok(refused[0].includes("BATCH_REJECTED"), JSON.stringify(refused));
      const linked = await fx.rows(
        `select instructor_user_id, count(*)::int as n from public.session_instructors where session_id = any($1::uuid[]) group by 1`,
        [sessions],
      );
      assert.equal(linked.length, 1, "só um dos lotes deixou vínculos");
      assert.equal(linked[0].n, 20);
    }
  });

  test("lotes de situação concorrentes em ordem inversa e com edição avulsa no meio: sem deadlock", async () => {
    for (let round = 0; round < 5; round += 1) {
      const sessions = [];
      for (let i = 0; i < 15; i += 1) sessions.push((await ended()).session);
      const dry = await outcomeBatch(setup, sessions.map((sessionId) => ({ sessionId })), true);
      const approve = dry.items.map((item: Row) => ({
        sessionId: item.sessionId, outcome: "NOT_HELD", notHeldReason: "NO_PARTICIPANTS",
        expectedRevision: item.currentRevision, expectedFingerprint: item.currentFingerprint,
      }));
      const middle = dry.items[7];
      const results = await Promise.allSettled([
        outcomeBatch(pool[0], approve, false),
        outcomeBatch(pool[1], [...approve].reverse(), false),
        recordOutcome(pool[2], middle.sessionId, "NOT_HELD", "WEATHER", middle.currentRevision, middle.currentFingerprint),
        instructorsBatch(pool[3], [...sessions].reverse().map((sessionId) => ({ sessionId, expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] })), false),
      ]);
      const refused = reasons(results);
      assert.ok(!refused.some((reason) => /deadlock/i.test(reason)), JSON.stringify(refused));
      assert.equal(results[3].status, "fulfilled", "instrutores e situação têm revisões independentes");
      const outcomeWinners = results.slice(0, 3).filter((r) => r.status === "fulfilled").length;
      assert.equal(outcomeWinners, 1, JSON.stringify(refused));
      const snaps = await fx.rows(`select session_id from public.session_operational_snapshots where session_id = any($1::uuid[])`, [sessions]);
      assert.ok(snaps.length === 15 || snaps.length === 1, `tudo ou nada: ${snaps.length}`);
      for (const session of sessions) await snapshotsConsistent(session);
    }
  });

  test("check-in concorrente com a fotografia: totais sempre coerentes, ou a validação é recusada", async () => {
    let accepted = 0;
    let refused = 0;
    for (let round = 0; round < 20; round += 1) {
      const { session, bookings } = await ended([2, 2, 1, 3]);
      const seen = await preview(session);
      const results = await Promise.allSettled([
        recordOutcome(pool[0], session, "HELD", null, seen.currentRevision, seen.currentFingerprint),
        checkin(pool[1], bookings[round % 4].id, 1, session),
        checkin(pool[2], bookings[(round + 1) % 4].id, 0, session),
      ]);
      assert.equal(results[1].status, "fulfilled", "o check-in nunca é recusado por causa do histórico");
      assert.equal(results[2].status, "fulfilled");
      const snaps = await snapshotsConsistent(session);
      if (results[0].status === "fulfilled") {
        accepted += 1;
        assert.equal(snaps.length, 1);
        // A fotografia é a do estado aprovado (antes dos check-ins concorrentes).
        assert.equal(snaps[0].present_participants, 0);
      } else {
        refused += 1;
        assert.match(String((results[0] as PromiseRejectedResult).reason), /SESSION_DATA_CHANGED/);
        assert.equal(snaps.length, 0);
      }
    }
    assert.equal(accepted + refused, 20);
  });

  test("check-in aberto durante a fotografia: a fotografia espera o commit e guarda o estado aprovado", async () => {
    const { session, bookings } = await ended([2, 1]);
    const seen = await preview(session);
    await pool[1].query("begin");
    await checkin(pool[1], bookings[0].id, 2, session);
    const pending = recordOutcome(pool[0], session, "HELD", null, seen.currentRevision, seen.currentFingerprint);
    assert.equal(await waitingOnLock(pids[0]), true, "a FK do item espera a reserva travada pelo check-in");
    await pool[1].query("commit");
    const result = await pending;
    assert.equal(result.version, 1);
    const [snap] = await snapshotsConsistent(session);
    assert.equal(snap.present_participants, 0);
    const detail = await value(setup, `public.admin_session_history_detail($1::uuid, $2::uuid)`, [ADMIN, session]);
    assert.equal(detail.dataChangedSinceValidation, true, "o detalhe mostra que a presença mudou depois");
  });

  test("travas: histórico de uma turma não bloqueia pré-reserva, pagamento nem check-in de outras turmas", async () => {
    const busy = await ended([2]);
    const other = await fx.makeSession(fx.IMERSAO.id, { price: fx.uniquePrice(), capacity: 30 });
    const otherBooking = await fx.reserve(other, 1);
    const otherEnded = await ended([1]);

    await pool[0].query("begin");
    await setInstructors(pool[0], busy.session, 0, [{ userId: INSTRUCTOR }]);
    const seen = await preview(busy.session);
    await recordOutcome(pool[0], busy.session, "HELD", null, seen.currentRevision, seen.currentFingerprint);
    try {
      // Pré-reserva e pagamento em outra turma.
      const pre = await withTimeout(pool[1], () => value(pool[1], `public.create_pre_reservation($1::uuid, 'Outra Turma', '55566677788', '+5561977776666', 'outra@teste.local', 1, null, gen_random_uuid())`, [other]));
      await withTimeout(pool[1], () => value(pool[1], `public.confirm_reservation_payment($1::uuid, 'INFINITEPAY', 'tx-outra', $2, '', '{}'::jsonb)`, [pre.reservationId, pre.totalCents]));
      // Check-in em outra turma, futura e encerrada.
      await withTimeout(pool[2], () => checkin(pool[2], otherBooking.id, 1, other));
      await withTimeout(pool[2], () => checkin(pool[2], otherEnded.bookings[0].id, 1, otherEnded.session));
      // Histórico de outra turma também não espera.
      await withTimeout(pool[3], () => setInstructors(pool[3], otherEnded.session, 0, [{ userId: INSTRUCTOR_B }]));
    } finally {
      await pool[0].query("commit");
    }
  });

  test("travas: na mesma turma, pré-reserva e check-in esperam só enquanto a transação do histórico está aberta", async () => {
    const future = await fx.makeSession(fx.IMERSAO.id, { price: fx.uniquePrice(), capacity: 30 });
    await pool[0].query("begin");
    await setInstructors(pool[0], future, 0, [{ userId: INSTRUCTOR }]);
    const booking = value(pool[1], `public.create_pre_reservation($1::uuid, 'Mesma Turma', '55566677799', '+5561977775555', 'mesma@teste.local', 1, null, gen_random_uuid())`, [future]);
    assert.equal(await waitingOnLock(pids[1]), true, "FOR UPDATE da turma espera a FOR KEY SHARE do vínculo");
    await pool[0].query("commit");
    const created = await booking;
    assert.ok(created.reservationId);

    // Validação aberta trava as reservas fotografadas só até o commit.
    const { session, bookings } = await ended([2]);
    const seen = await preview(session);
    await pool[0].query("begin");
    await recordOutcome(pool[0], session, "HELD", null, seen.currentRevision, seen.currentFingerprint);
    const late = checkin(pool[2], bookings[0].id, 2, session);
    assert.equal(await waitingOnLock(pids[2]), true);
    await pool[0].query("commit");
    assert.ok(await late);
    assert.equal((await fx.reservation(bookings[0].id)).checked_in_count, 2);
  });

  test("advisory lock: duas escritas na mesma turma se enfileiram; a segunda vê a revisão nova", async () => {
    const { session } = await ended();
    await pool[0].query("begin");
    await setInstructors(pool[0], session, 0, [{ userId: INSTRUCTOR }]);
    const second = setInstructors(pool[1], session, 0, [{ userId: INSTRUCTOR_B }]).then(() => "ok", (error) => String(error));
    assert.equal(await waitingOnLock(pids[1]), true);
    await pool[0].query("commit");
    assert.match(await second, /SESSION_INSTRUCTORS_CHANGED/);

    // Prévia não espera ninguém.
    await pool[0].query("begin");
    await setInstructors(pool[0], session, 1, []  , "Escala corrigida");
    try {
      const dry = await withTimeout(pool[1], () => instructorsBatch(pool[1], [{ sessionId: session, expectedRevision: 1, instructors: [] }], true));
      assert.equal(dry.canApply, true, "a prévia vê o último estado confirmado");
    } finally {
      await pool[0].query("commit");
    }
  });

  test("leitura concorrente com escrita: lista e detalhe não esperam travas do histórico", async () => {
    const { session } = await ended([1]);
    await pool[0].query("begin");
    await setInstructors(pool[0], session, 0, [{ userId: INSTRUCTOR }]);
    try {
      await withTimeout(pool[1], () => value(pool[1], `public.admin_session_history_list($1::uuid, '{}'::jsonb, 100, 0)`, [ADMIN]));
      const detail = await withTimeout(pool[1], () => value(pool[1], `public.admin_session_history_detail($1::uuid, $2::uuid)`, [ADMIN, session]));
      assert.equal(detail.instructors.length, 0, "a escrita ainda não confirmada não aparece");
    } finally {
      await pool[0].query("commit");
    }
  });
}
