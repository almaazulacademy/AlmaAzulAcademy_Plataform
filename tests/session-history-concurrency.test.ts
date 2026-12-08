/**
 * Histórico de Experiências — concorrência, travas e bloqueios em PostgreSQL
 * real, uma conexão por trabalhador. Obrigatório no CI (`TEST_DATABASE_URL`).
 *
 * O PGlite tem uma conexão só e não mostra espera real por trava. Aqui cada
 * conexão é uma sessão independente do Postgres, com as travas de produção:
 * advisory locks do histórico, FOR UPDATE da pré-reserva, do pagamento, do
 * estorno, da troca de turma e do check-in, e as FOR KEY SHARE do histórico.
 *
 * Sincronização: quando um teste precisa que uma conexão esteja esperando uma
 * trava, ele confere em `pg_locks` que a trava pedida ainda não foi concedida —
 * e qual é o tipo dela — antes de seguir. Nenhuma asserção depende de tempo; o
 * prazo só limita quanto o teste espera antes de falhar.
 *
 * Pagamentos: os fluxos reais da plataforma (`confirm_reservation_payment`,
 * `reconcile_reservation_payment`, `admin_confirm_reservation`,
 * `admin_record_payment_refund`), num banco descartável. Nenhuma transação
 * financeira real e nenhuma conexão com produção.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test, { after, afterEach } from "node:test";

import type pg from "pg";

import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const INSTRUCTOR_B = "c0000000-0000-4000-8000-0000000000a2";
const ROW_WAIT = ["transactionid", "tuple"];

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

  // Se um teste falhar com uma transação aberta, fecha todas juntas (a que segura a
  // trava e a que espera por ela) para a falha não contaminar os testes seguintes.
  afterEach(() => Promise.all(pool.map((client) => client.query("rollback").catch(() => undefined))));

  const pids = await Promise.all(pool.map(async (client) => (await client.query(`select pg_backend_pid() as pid`)).rows[0].pid as number));

  // --- Cenários --------------------------------------------------------------

  let pendingSequence = 0;

  /** Pré-reserva pelo caminho real (a turma precisa estar no futuro). */
  async function pending(session: string, client: pg.Client = setup) {
    pendingSequence += 1;
    const n = pendingSequence;
    return value(client, `public.create_pre_reservation($1::uuid, 'Pagamento Pendente', $2, $3, $4, 1, null, gen_random_uuid())`,
      [session, String(71_000_000_000 + n), `+55619${String(60_000_000 + n)}`, `pendente${n}@teste.local`]) as Promise<{ reservationId: string; totalCents: number }>;
  }

  /** Turma encerrada com reservas confirmadas e pré-reservas ainda sem pagamento. */
  async function ended(quantities: number[] = [], pendingCount = 0, price = fx.uniquePrice()) {
    const session = await fx.makeSession(fx.IMERSAO.id, { price, capacity: 30 });
    const bookings = [];
    for (const quantity of quantities) bookings.push(await fx.reserve(session, quantity));
    const pre = [];
    for (let i = 0; i < pendingCount; i += 1) pre.push(await pending(session));
    await fx.rows(`update public.sessions set starts_at = now() - interval '1 day' where id = $1::uuid`, [session]);
    return { session, bookings, pending: pre, price };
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

  // Pagamentos e operações que travam reserva → turma (fluxos reais).
  const autoConfirm = (client: pg.Client, reservation: string, cents: number, tx: string) =>
    value(client, `public.confirm_reservation_payment($1::uuid, 'INFINITEPAY', $2, $3, '', '{}'::jsonb)`, [reservation, tx, cents]);
  const reconcile = (client: pg.Client, reservation: string, cents: number, tx: string) =>
    value(client, `public.reconcile_reservation_payment($1::uuid, 'INFINITEPAY', $2, $3, '', '{}'::jsonb)`, [reservation, tx, cents]);
  const manualConfirm = (client: pg.Client, reservation: string) =>
    value(client, `public.admin_confirm_reservation($1::uuid, $2::uuid, 'Pix conferido no extrato')`, [ADMIN, reservation]);
  const refund = (client: pg.Client, reservation: string, tx: string) =>
    value(client, `public.admin_record_payment_refund($1::uuid, $2::uuid, $3, 1000, 1000, now(), 'teste de concorrência', 'extrato conferido', gen_random_uuid())`, [ADMIN, reservation, tx]);
  const changeSession = (client: pg.Client, reservation: string, target: string) =>
    value(client, `public.admin_change_reservation_session($1::uuid, $2::uuid, $3::uuid, 'Cliente pediu outra data')`, [ADMIN, reservation, target]);

  async function preview(session: string) {
    return (await outcomeBatch(setup, [{ sessionId: session }], true)).items[0];
  }

  function reasons(results: PromiseSettledResult<unknown>[]) {
    return results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason));
  }

  const settle = <T>(promise: Promise<T>) => promise.then((v) => ({ ok: true as const, value: v }), (e) => ({ ok: false as const, error: String(e) }));

  /**
   * Espera a conexão `pid` ficar parada numa trava não concedida e devolve o
   * tipo dela (`advisory`, `transactionid`, `tuple`…). Null se em 5 s não houver
   * espera — o que, nos testes que pedem espera, é falha.
   */
  async function waitFor(pid: number) {
    for (let i = 0; i < 250; i += 1) {
      const [row] = (await setup.query(`select locktype from pg_locks where pid = $1 and not granted limit 1`, [pid])).rows;
      if (row) return row.locktype as string;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return null;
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
      `select s.id, s.data_fingerprint, s.confirmed_reservations, s.confirmed_participants, s.present_participants, s.registered_absences, s.participants_without_info,
              (select count(*)::int from public.session_operational_snapshot_items i where i.snapshot_id = s.id) as items,
              (select coalesce(sum(i.quantity), 0)::int from public.session_operational_snapshot_items i where i.snapshot_id = s.id) as quantity,
              (select coalesce(sum(i.checked_in_count), 0)::int from public.session_operational_snapshot_items i where i.snapshot_id = s.id) as present
       from public.session_operational_snapshots s where s.session_id = $1::uuid order by s.version_number`,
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

  async function paymentEvents(reservation: string) {
    return (await fx.rows(`select event_type from public.payment_events where reservation_id = $1::uuid order by event_type`, [reservation])).map((r) => r.event_type as string);
  }

  async function occupancy(session: string) {
    return fx.one(
      `select s.capacity, coalesce(sum(r.quantity) filter (where r.status = 'CONFIRMED'), 0)::int as confirmed
       from public.sessions s left join public.reservations r on r.session_id = s.id where s.id = $1::uuid group by s.id`,
      [session],
    );
  }

  // --- Disputa entre escritas do histórico --------------------------------------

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

  test("advisory lock: a segunda escrita na mesma turma espera a trava do histórico e depois vê a revisão nova", async () => {
    const { session } = await ended();
    await pool[0].query("begin");
    await setInstructors(pool[0], session, 0, [{ userId: INSTRUCTOR }]);
    const second = settle(setInstructors(pool[1], session, 0, [{ userId: INSTRUCTOR_B }]));
    assert.equal(await waitFor(pids[1]), "advisory", "espera exatamente a trava do histórico");
    await pool[0].query("commit");
    const result = await second;
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.error, /SESSION_INSTRUCTORS_CHANGED/);
  });

  // A versão anterior deste teste mandava `instructors: []` sem `reason` e
  // esperava `canApply: true`. Isso nunca podia valer: a lista vazia remove o
  // instrutor confirmado, e remoção sem motivo é sempre recusada pela prévia
  // (REMOVAL_REASON_REQUIRED) — com ou sem transação concorrente. O que o teste
  // quer provar é visibilidade: a prévia vê só o estado confirmado, não espera a
  // escrita aberta e não toma trava. É isso que fica conferido agora.
  test("prévia durante escrita aberta: vê só o estado confirmado, não espera e não trava nada", async () => {
    const { session } = await ended();
    await setInstructors(setup, session, 0, [{ userId: INSTRUCTOR }]); // confirmado: revisão 1, INSTRUCTOR ativo
    await pool[0].query("begin");
    await setInstructors(pool[0], session, 1, [{ userId: INSTRUCTOR_B }], "Escala corrigida"); // pendente: revisão 2
    try {
      await pool[1].query("begin");
      const dry = await instructorsBatch(pool[1], [{ sessionId: session, expectedRevision: 1, instructors: [], reason: "Escala corrigida" }], true);
      const noReason = await instructorsBatch(pool[1], [{ sessionId: session, expectedRevision: 1, instructors: [] }], true);
      const xid = await value(pool[1], `pg_current_xact_id_if_assigned()::text`);
      const advisory = await value(pool[1], `(select count(*)::int from pg_locks where pid = pg_backend_pid() and locktype = 'advisory')`);
      await pool[1].query("commit");

      // As duas prévias responderam com a escrita ainda aberta: não esperaram a trava.
      assert.equal(dry.items[0].currentRevision, 1, "vê a revisão confirmada, não a pendente");
      assert.equal(dry.items[0].conflict, false);
      assert.deepEqual(dry.items[0].remove, [{ userId: INSTRUCTOR }], "INSTRUCTOR continua ativo no estado confirmado");
      assert.deepEqual(dry.items[0].add, [], "INSTRUCTOR_B só existe na transação aberta");
      assert.equal(dry.canApply, true);
      assert.deepEqual(noReason.problems, [{ sessionId: session, conflict: false, currentRevision: 1, errors: ["REMOVAL_REASON_REQUIRED"] }],
        "sem motivo, o problema é a remoção sem motivo — não visibilidade nem conflito");
      assert.equal(xid, null, "a prévia não escreveu nem travou linha");
      assert.equal(advisory, 0, "a prévia não tomou advisory lock");
    } finally {
      await pool[0].query("commit");
    }
    // Depois do commit, a mesma prévia passa a ver a revisão 2 e acusa conflito.
    const stale = await instructorsBatch(setup, [{ sessionId: session, expectedRevision: 1, instructors: [], reason: "Escala corrigida" }], true);
    assert.equal(stale.items[0].currentRevision, 2);
    assert.equal(stale.items[0].conflict, true);
    assert.equal(stale.canApply, false);
  });

  test("leituras durante escrita aberta: lista, detalhe e prévias não esperam e não abrem transação de escrita", async () => {
    const { session } = await ended([1]);
    await pool[0].query("begin");
    await setInstructors(pool[0], session, 0, [{ userId: INSTRUCTOR }]);
    const seen = await preview(session);
    await recordOutcome(pool[0], session, "HELD", null, seen.currentRevision, seen.currentFingerprint);
    try {
      await pool[1].query("begin");
      await value(pool[1], `public.admin_session_history_list($1::uuid, '{}'::jsonb, 100, 0)`, [ADMIN]);
      const detail = await value(pool[1], `public.admin_session_history_detail($1::uuid, $2::uuid)`, [ADMIN, session]);
      await outcomeBatch(pool[1], [{ sessionId: session }], true);
      assert.equal(detail.instructors.length, 0, "a escrita ainda não confirmada não aparece");
      assert.equal(detail.snapshots.length, 0);
      assert.equal(await value(pool[1], `pg_current_xact_id_if_assigned()::text`), null);
      await pool[1].query("commit");
    } finally {
      await pool[0].query("commit");
    }
  });

  // --- Check-in ---------------------------------------------------------------------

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
        assert.equal(snaps[0].data_fingerprint, seen.currentFingerprint, "a fotografia é a do estado aprovado");
        assert.equal(snaps[0].present_participants, 0);
      } else {
        refused += 1;
        assert.match(String((results[0] as PromiseRejectedResult).reason), /SESSION_DATA_CHANGED/);
        assert.equal(snaps.length, 0);
      }
    }
    assert.equal(accepted + refused, 20);
  });

  test("check-in aberto antes da validação: a validação espera a reserva e recusa o estado que mudou", async () => {
    const { session, bookings } = await ended([2, 1]);
    const seen = await preview(session);
    await pool[1].query("begin");
    await checkin(pool[1], bookings[0].id, 2, session);
    const validation = settle(recordOutcome(pool[0], session, "HELD", null, seen.currentRevision, seen.currentFingerprint));
    assert.ok(ROW_WAIT.includes(String(await waitFor(pids[0]))), "espera a reserva travada pelo check-in");
    await pool[1].query("commit");
    const result = await validation;
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.error, /SESSION_DATA_CHANGED/, "não fotografa um estado diferente do aprovado");
    assert.equal((await snapshotsConsistent(session)).length, 0);
    assert.equal((await fx.reservation(bookings[0].id)).checked_in_count, 2, "o check-in vale");

    const fresh = await preview(session);
    await recordOutcome(setup, session, "HELD", null, fresh.currentRevision, fresh.currentFingerprint);
    const [snap] = await snapshotsConsistent(session);
    assert.equal(snap.present_participants, 2);
  });

  test("validação aberta: check-in de reserva fotografada espera só até o commit", async () => {
    const { session, bookings } = await ended([2]);
    const seen = await preview(session);
    await pool[0].query("begin");
    await recordOutcome(pool[0], session, "HELD", null, seen.currentRevision, seen.currentFingerprint);
    const late = settle(checkin(pool[2], bookings[0].id, 2, session));
    assert.ok(ROW_WAIT.includes(String(await waitFor(pids[2]))));
    await pool[0].query("commit");
    assert.equal((await late).ok, true);
    assert.equal((await fx.reservation(bookings[0].id)).checked_in_count, 2);
    const [snap] = await snapshotsConsistent(session);
    assert.equal(snap.present_participants, 0, "a fotografia preserva o estado validado");
  });

  // --- Ordem das travas ---------------------------------------------------------------

  // Estorno, troca de turma, confirmação manual e reconciliação travam a reserva
  // e depois a turma. A validação precisa seguir a mesma ordem; se travasse a
  // turma antes (como faria a FK da fotografia sozinha), os dois lados se
  // esperariam: deadlock.
  test("ordem das travas: a validação espera a reserva sem segurar a turma (sem deadlock com reserva → turma)", async () => {
    for (let round = 0; round < 3; round += 1) {
      const { session, bookings } = await ended([2]);
      const seen = await preview(session);
      await pool[1].query("begin");
      // 1º passo do estorno e da troca de turma: a reserva com FOR UPDATE.
      await pool[1].query(`select 1 from public.reservations where id = $1::uuid for update`, [bookings[0].id]);
      const validation = settle(recordOutcome(pool[0], session, "HELD", null, seen.currentRevision, seen.currentFingerprint));
      assert.ok(ROW_WAIT.includes(String(await waitFor(pids[0]))));
      // 2º passo: a turma com FOR UPDATE. Não pode esperar a validação.
      await pool[1].query(`set local lock_timeout = '3s'`);
      await pool[1].query(`select 1 from public.sessions where id = $1::uuid for update`, [session]);
      await pool[1].query("commit");
      const result = await validation;
      assert.equal(result.ok, true, result.ok ? "" : result.error);
      assert.equal((await snapshotsConsistent(session)).length, 1);
    }
  });

  test("validação concorrente com estorno, troca de turma e check-in reais da mesma turma: sem deadlock", async () => {
    for (let round = 0; round < 10; round += 1) {
      const price = fx.uniquePrice();
      const target = await fx.makeSession(fx.IMERSAO.id, { price, capacity: 30, startsIn: "20 days" });
      const { session, bookings } = await ended([2, 1, 1], 0, price);
      const seen = await preview(session);
      const results = await Promise.allSettled([
        recordOutcome(pool[0], session, "HELD", null, seen.currentRevision, seen.currentFingerprint),
        refund(pool[1], bookings[0].id, `tx-${bookings[0].cpf}`),
        changeSession(pool[2], bookings[1].id, target),
        checkin(pool[3], bookings[2].id, 1, session),
        outcomeBatch(pool[4], [{ sessionId: session }], true),
      ]);
      const refused = reasons(results);
      assert.ok(!refused.some((reason) => /deadlock/i.test(reason)), JSON.stringify(refused));
      assert.deepEqual(results.slice(1).map((r) => r.status), ["fulfilled", "fulfilled", "fulfilled", "fulfilled"], JSON.stringify(refused));
      const snaps = await snapshotsConsistent(session);
      if (results[0].status === "fulfilled") assert.equal(snaps[0].data_fingerprint, seen.currentFingerprint);
      else assert.match(refused[0], /SESSION_DATA_CHANGED/);
    }
  });

  // --- Pagamentos -----------------------------------------------------------------------

  test("pagamento iniciado antes da validação: o pagamento vale, a validação espera e recusa a prévia vencida", async () => {
    const { session, bookings, pending: [late] } = await ended([2], 1);
    const before = await occupancy(session);
    const seen = await preview(session);
    await pool[1].query("begin");
    assert.equal(await manualConfirm(pool[1], late.reservationId), true);
    const validation = settle(recordOutcome(pool[0], session, "HELD", null, seen.currentRevision, seen.currentFingerprint));
    assert.ok(ROW_WAIT.includes(String(await waitFor(pids[0]))), "a validação espera a turma travada pelo pagamento");
    await pool[1].query("commit");
    const result = await validation;
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.error, /SESSION_DATA_CHANGED/);
    assert.equal((await snapshotsConsistent(session)).length, 0);

    assert.equal((await fx.reservation(late.reservationId)).status, "CONFIRMED");
    assert.deepEqual(await paymentEvents(late.reservationId), ["PAYMENT_CONFIRMED_MANUAL"], "um pagamento, sem duplicidade");
    assert.deepEqual(await occupancy(session), { capacity: before.capacity, confirmed: before.confirmed + 1 });

    const fresh = await preview(session);
    await recordOutcome(setup, session, "HELD", null, fresh.currentRevision, fresh.currentFingerprint);
    const [snap] = await snapshotsConsistent(session);
    assert.equal(snap.confirmed_reservations, 2, "a nova validação inclui o pagamento");
    assert.equal(snap.confirmed_participants, bookings[0].quantity + 1);
  });

  test("pagamento iniciado durante a fotografia: espera o commit e vale; a fotografia fica com o estado aprovado", async () => {
    const { session, pending: [manual, reconciled, automatic] } = await ended([2], 3);
    const control = await ended([2], 2); // mesma situação, sem histórico
    const seen = await preview(session);
    await pool[0].query("begin");
    await recordOutcome(pool[0], session, "HELD", null, seen.currentRevision, seen.currentFingerprint);

    const manualResult = settle(manualConfirm(pool[1], manual.reservationId));
    const reconcileResult = settle(reconcile(pool[2], reconciled.reservationId, reconciled.totalCents, `tx-r-${reconciled.reservationId}`));
    assert.ok(ROW_WAIT.includes(String(await waitFor(pids[1]))), "a confirmação manual espera a turma");
    assert.ok(ROW_WAIT.includes(String(await waitFor(pids[2]))), "a reconciliação espera a turma");
    // A confirmação automática lê a turma com FOR SHARE: compatível, não espera.
    const automaticResult = await withTimeout(pool[3], () => autoConfirm(pool[3], automatic.reservationId, automatic.totalCents, `tx-a-${automatic.reservationId}`));
    await pool[0].query("commit");

    assert.deepEqual(await manualResult, { ok: true, value: true });
    assert.deepEqual(await reconcileResult, { ok: true, value: "SESSION_STARTED" });
    assert.equal(automaticResult, false);
    // Na turma sem histórico, o resultado dos fluxos automáticos é o mesmo: a recusa é a regra
    // de pagamento depois do início, não efeito do histórico.
    assert.equal(await reconcile(setup, control.pending[0].reservationId, control.pending[0].totalCents, `tx-rc-${control.session}`), "SESSION_STARTED");
    assert.equal(await autoConfirm(setup, control.pending[1].reservationId, control.pending[1].totalCents, `tx-ac-${control.session}`), false);

    assert.deepEqual(await paymentEvents(manual.reservationId), ["PAYMENT_CONFIRMED_MANUAL"]);
    assert.deepEqual(await paymentEvents(reconciled.reservationId), ["PAYMENT_AFTER_SESSION_START"]);
    assert.deepEqual(await paymentEvents(automatic.reservationId), []);
    const [snap] = await snapshotsConsistent(session);
    assert.equal(snap.data_fingerprint, seen.currentFingerprint);
    assert.equal(snap.confirmed_reservations, 1, "o pagamento posterior não entra na fotografia");
    const detail = await value(setup, `public.admin_session_history_detail($1::uuid, $2::uuid)`, [ADMIN, session]);
    assert.equal(detail.dataChangedSinceValidation, true);
    assert.equal(detail.live.confirmedReservations, 2);
  });

  test("pagamento entre a prévia e a confirmação: prévia vencida recusada; fotografia preservada depois", async () => {
    const { session, pending: [first, second] } = await ended([1], 2);
    const seen = await preview(session);
    assert.equal(await manualConfirm(pool[1], first.reservationId), true);
    await assert.rejects(recordOutcome(pool[0], session, "HELD", null, seen.currentRevision, seen.currentFingerprint), /SESSION_DATA_CHANGED/);
    assert.equal((await snapshotsConsistent(session)).length, 0);

    const fresh = await preview(session);
    assert.equal(fresh.live.confirmedReservations, 2);
    await recordOutcome(pool[0], session, "HELD", null, fresh.currentRevision, fresh.currentFingerprint);
    const [v1] = await snapshotsConsistent(session);
    const itemsBefore = await fx.rows(`select reservation_id, quantity, checked_in_count from public.session_operational_snapshot_items where snapshot_id = $1::uuid order by 1`, [v1.id]);

    // Confirmação posterior: a fotografia não muda; o detalhe mostra a diferença.
    assert.equal(await manualConfirm(pool[2], second.reservationId), true);
    const [stillV1] = await snapshotsConsistent(session);
    assert.deepEqual(stillV1, v1);
    assert.deepEqual(await fx.rows(`select reservation_id, quantity, checked_in_count from public.session_operational_snapshot_items where snapshot_id = $1::uuid order by 1`, [v1.id]), itemsBefore);
    const detail = await value(setup, `public.admin_session_history_detail($1::uuid, $2::uuid)`, [ADMIN, session]);
    assert.equal(detail.dataChangedSinceValidation, true);

    // Uma revisão explícita fotografa o estado novo, encadeada à anterior.
    const again = await preview(session);
    await recordOutcome(setup, session, "HELD", null, again.currentRevision, again.currentFingerprint, "Pagamento confirmado depois da validação");
    const chain = await snapshotsConsistent(session);
    assert.deepEqual(chain.map((s) => s.confirmed_reservations), [2, 3]);
    assert.deepEqual(await paymentEvents(second.reservationId), ["PAYMENT_CONFIRMED_MANUAL"]);
  });

  test("pagamentos concorrentes com um lote de validações: sem deadlock, sem perda, tudo ou nada", async (t) => {
    let applied = 0;
    let rejected = 0;
    for (let round = 0; round < 5; round += 1) {
      const sessions = [];
      for (let i = 0; i < 8; i += 1) sessions.push(await ended([1], 1));
      const before = await Promise.all(sessions.map((s) => occupancy(s.session)));
      const dry = await outcomeBatch(setup, sessions.map((s) => ({ sessionId: s.session })), true);
      const approve = dry.items.map((item: Row) => ({
        sessionId: item.sessionId, outcome: "HELD", expectedRevision: item.currentRevision, expectedFingerprint: item.currentFingerprint,
      }));
      const results = await Promise.allSettled([
        outcomeBatch(pool[0], round % 2 === 0 ? approve : [...approve].reverse(), false),
        ...sessions.slice(0, 6).map((s, i) => manualConfirm(pool[i + 1], s.pending[0].reservationId)),
        autoConfirm(pool[7], sessions[6].pending[0].reservationId, sessions[6].pending[0].totalCents, `tx-lote-${round}`),
      ]);
      const refused = reasons(results);
      assert.ok(!refused.some((reason) => /deadlock/i.test(reason)), JSON.stringify(refused));
      assert.deepEqual(results.slice(1, 7).map((r) => (r.status === "fulfilled" ? r.value : r.reason)), [true, true, true, true, true, true], "nenhum pagamento recusado");
      assert.deepEqual(results[7], { status: "fulfilled", value: false }, "automático depois do início: recusa da regra de pagamento");

      const snapshots = await fx.rows(`select session_id, data_fingerprint from public.session_operational_snapshots where session_id = any($1::uuid[])`, [sessions.map((s) => s.session)]);
      if (results[0].status === "fulfilled") {
        applied += 1;
        assert.equal(snapshots.length, 8);
        for (const item of approve) {
          assert.equal(snapshots.find((s) => s.session_id === item.sessionId)?.data_fingerprint, item.expectedFingerprint, "fotografia = estado aprovado");
        }
      } else {
        rejected += 1;
        assert.match(refused[0], /BATCH_REJECTED|SESSION_DATA_CHANGED/);
        assert.equal(snapshots.length, 0, "lote rejeitado não grava nada");
      }
      for (const [i, s] of sessions.entries()) {
        await snapshotsConsistent(s.session);
        const after = await occupancy(s.session);
        assert.equal(after.capacity, before[i].capacity, "capacidade intocada");
        assert.equal(after.confirmed, before[i].confirmed + (i < 6 ? 1 : 0), "vagas: só os pagamentos confirmados ocupam");
        assert.deepEqual(await paymentEvents(s.pending[0].reservationId), i < 6 ? ["PAYMENT_CONFIRMED_MANUAL"] : []);
      }
    }
    t.diagnostic(`lote × pagamentos: ${applied} lote(s) aplicado(s), ${rejected} rejeitado(s) por prévia vencida`);
  });

  test("turmas futuras: vínculo de instrutor não bloqueia confirmação automática e espera só a pré-reserva", async () => {
    const future = await fx.makeSession(fx.IMERSAO.id, { price: fx.uniquePrice(), capacity: 30 });
    const pre = await pending(future);
    await pool[0].query("begin");
    await setInstructors(pool[0], future, 0, [{ userId: INSTRUCTOR }]);
    try {
      // Webhook/retorno: FOR SHARE na turma, compatível com a FOR KEY SHARE do histórico.
      assert.equal(await withTimeout(pool[1], () => autoConfirm(pool[1], pre.reservationId, pre.totalCents, `tx-fut-${future}`)), true);
    } finally {
      await pool[0].query("commit");
    }
    assert.deepEqual(await paymentEvents(pre.reservationId), ["PAYMENT_CONFIRMED"]);
  });

  test("travas: histórico de uma turma não bloqueia pré-reserva, pagamento nem check-in de outras turmas", async () => {
    const busy = await ended([2]);
    const other = await fx.makeSession(fx.IMERSAO.id, { price: fx.uniquePrice(), capacity: 30 });
    const otherBooking = await fx.reserve(other, 1);
    const otherEnded = await ended([1], 1);

    await pool[0].query("begin");
    await setInstructors(pool[0], busy.session, 0, [{ userId: INSTRUCTOR }]);
    const seen = await preview(busy.session);
    await recordOutcome(pool[0], busy.session, "HELD", null, seen.currentRevision, seen.currentFingerprint);
    try {
      const pre = await withTimeout(pool[1], () => pending(other, pool[1]));
      assert.equal(await withTimeout(pool[1], () => autoConfirm(pool[1], pre.reservationId, pre.totalCents, `tx-outra-${other}`)), true);
      assert.equal(await withTimeout(pool[1], () => manualConfirm(pool[1], otherEnded.pending[0].reservationId)), true);
      await withTimeout(pool[2], () => checkin(pool[2], otherBooking.id, 1, other));
      await withTimeout(pool[2], () => checkin(pool[2], otherEnded.bookings[0].id, 1, otherEnded.session));
      await withTimeout(pool[3], () => setInstructors(pool[3], otherEnded.session, 0, [{ userId: INSTRUCTOR_B }]));
    } finally {
      await pool[0].query("commit");
    }
  });

  test("travas: na mesma turma, a pré-reserva espera só enquanto a escrita do histórico está aberta", async () => {
    const future = await fx.makeSession(fx.IMERSAO.id, { price: fx.uniquePrice(), capacity: 30 });
    await pool[0].query("begin");
    await setInstructors(pool[0], future, 0, [{ userId: INSTRUCTOR }]);
    const booking = settle(pending(future, pool[1]));
    assert.ok(ROW_WAIT.includes(String(await waitFor(pids[1]))), "FOR UPDATE da turma espera a FOR KEY SHARE do histórico");
    await pool[0].query("commit");
    const created = await booking;
    assert.equal(created.ok, true);
  });

  // --- Medições com lotes de 100 -----------------------------------------------------

  test("lote de 100 turmas futuras (instrutores) com reservas e pagamentos acontecendo: medição", async (t) => {
    const sessions: string[] = [];
    for (let i = 0; i < 100; i += 1) sessions.push(await fx.makeSession(fx.IMERSAO.id, { price: fx.uniquePrice(), capacity: 30 }));

    async function bookAndPay(client: pg.Client, session: string) {
      const started = performance.now();
      const pre = await pending(session, client);
      const paid = await autoConfirm(client, pre.reservationId, pre.totalCents, `tx-m-${pre.reservationId}`);
      assert.equal(paid, true);
      return performance.now() - started;
    }
    const baseline = [];
    for (let i = 0; i < 9; i += 1) baseline.push(await bookAndPay(pool[1 + (i % 3)], sessions[(i * 11) % 100]));

    const items = sessions.map((sessionId) => ({ sessionId, expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }, { userId: INSTRUCTOR_B, role: "ASSISTANT" }] }));
    let done = false;
    const started = performance.now();
    const batch = instructorsBatch(pool[0], items, false).finally(() => { done = true; });
    const latencies: number[] = [];
    await Promise.all([1, 2, 3].map(async (worker) => {
      let i = worker;
      while (!done || latencies.length < 9) {
        latencies.push(await bookAndPay(pool[worker], sessions[(i * 7) % 100]));
        i += 3;
        if (latencies.length > 60) break;
      }
    }));
    const applied = await batch;
    const batchMs = performance.now() - started;
    assert.equal(applied.items.length, 100);
    const max = Math.max(...latencies);
    t.diagnostic(`lote de 100 (instrutores): ${batchMs.toFixed(0)} ms; reserva+pagamento: base máx ${Math.max(...baseline).toFixed(0)} ms, durante o lote máx ${max.toFixed(0)} ms em ${latencies.length} operações`);
    assert.ok(max < batchMs + 2_000, "a espera de uma reserva fica limitada à duração do lote");
    assert.ok(batchMs < 15_000, `lote de 100 lento demais: ${batchMs} ms`);
  });

  test("lote de 100 turmas encerradas (situação): duração e efeito sobre check-ins", async (t) => {
    async function prepare() {
      const list = [];
      for (let i = 0; i < 100; i += 1) list.push(await ended([1]));
      const dryStarted = performance.now();
      const dry = await outcomeBatch(setup, list.map((s) => ({ sessionId: s.session })), true);
      const dryMs = performance.now() - dryStarted;
      const approve = dry.items.map((item: Row) => ({ sessionId: item.sessionId, outcome: "HELD", expectedRevision: item.currentRevision, expectedFingerprint: item.currentFingerprint }));
      return { list, approve, dryMs };
    }

    // Sem concorrência.
    const quiet = await prepare();
    const quietStarted = performance.now();
    const quietResult = await outcomeBatch(pool[0], quiet.approve, false);
    const quietMs = performance.now() - quietStarted;
    assert.equal(quietResult.items.length, 100);

    // Com check-ins em turmas do lote e em outras turmas.
    const busy = await prepare();
    const outside = [];
    for (let i = 0; i < 6; i += 1) outside.push(await ended([1]));
    let done = false;
    const started = performance.now();
    const batch = settle(outcomeBatch(pool[0], busy.approve, false)).finally(() => { done = true; });
    const inside: number[] = [];
    const elsewhere: number[] = [];
    await Promise.all([
      (async () => {
        for (let i = 0; i < 6 && (!done || i < 3); i += 1) {
          const s = busy.list[i * 15];
          const t0 = performance.now();
          await checkin(pool[1], s.bookings[0].id, 1, s.session);
          inside.push(performance.now() - t0);
        }
      })(),
      (async () => {
        for (const s of outside) {
          const t0 = performance.now();
          await withTimeout(pool[2], () => checkin(pool[2], s.bookings[0].id, 1, s.session));
          elsewhere.push(performance.now() - t0);
        }
      })(),
    ]);
    const result = await batch;
    const busyMs = performance.now() - started;
    const snapshots = await fx.rows(`select count(*)::int as n from public.session_operational_snapshots where session_id = any($1::uuid[])`, [busy.list.map((s) => s.session)]);
    if (result.ok) assert.equal(snapshots[0].n, 100);
    else {
      assert.match(result.error, /BATCH_REJECTED|SESSION_DATA_CHANGED/);
      assert.equal(snapshots[0].n, 0);
    }
    for (const s of busy.list) await snapshotsConsistent(s.session);
    t.diagnostic(`lote de 100 (situação): prévia ${quiet.dryMs.toFixed(0)} ms, confirmação sem concorrência ${quietMs.toFixed(0)} ms; com check-ins ${busyMs.toFixed(0)} ms (${result.ok ? "aplicado" : "rejeitado: prévia vencida"}); check-in em turma do lote máx ${Math.max(...inside).toFixed(0)} ms, em outra turma máx ${Math.max(...elsewhere).toFixed(0)} ms`);
    assert.ok(quietMs < 15_000, `lote de 100 lento demais: ${quietMs} ms`);
  });
}
