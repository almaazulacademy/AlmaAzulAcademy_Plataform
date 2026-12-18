/**
 * Regressão do defeito de 18/12/2026: validar uma turma falhava em produção com
 * "permission denied for table session_operational_snapshots".
 *
 * Os gatilhos de totais da fotografia são adiados (rodam no COMMIT). Em produção
 * (PostgreSQL 17.6) eles rodam com o papel corrente no COMMIT — o service_role do
 * PostgREST, que não tem acesso direto às tabelas do histórico. O PGlite e o
 * PostgreSQL do CI usam o papel que enfileirou o evento, então um teste só de
 * comportamento passaria mesmo com o defeito. Por isso a regra é verificada no
 * catálogo: toda função de gatilho ADIADO das tabelas do histórico roda como o
 * dono (SECURITY DEFINER, search_path fixo). E o service_role continua sem acesso
 * direto às tabelas — a correção não afrouxa nada.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { fullDatabase } from "./support/full-database.ts";
import { ADMIN, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const HISTORY_TABLES = ["session_instructors", "session_operational_records", "session_operational_snapshots", "session_operational_snapshot_items"];

test("gatilhos adiados do histórico rodam como o dono (o COMMIT pode acontecer como service_role)", async () => {
  const db = await fullDatabase();
  const deferred = (await db.query<{ trigger: string; fn: string; definer: boolean; config: string[] | null }>(
    `select c.relname || '.' || t.tgname as trigger, p.proname as fn, p.prosecdef as definer, p.proconfig as config
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_proc p on p.oid = t.tgfoid
      where not t.tgisinternal and t.tgdeferrable and c.relnamespace = 'public'::regnamespace
        and c.relname = any($1::text[])
      order by 1`,
    [HISTORY_TABLES],
  )).rows;
  assert.deepEqual(
    deferred.map((row) => row.trigger),
    ["session_operational_snapshot_items.session_operational_snapshot_items_totals", "session_operational_snapshots.session_operational_snapshots_totals"],
    "os dois gatilhos de totais continuam existindo e adiados (a conferência não foi removida)",
  );
  for (const row of deferred) {
    assert.equal(row.definer, true, `${row.trigger}: ${row.fn} precisa ser SECURITY DEFINER`);
    assert.ok(row.config?.includes("search_path=public, pg_temp"), `${row.trigger}: search_path fixo, pg_temp por último`);
  }

  // Nenhum privilégio novo: service_role, anon e authenticated seguem sem acesso direto.
  const access = (await db.query<{ n: number }>(
    `select count(*)::int as n
       from unnest(array['service_role', 'anon', 'authenticated']) r
       cross join unnest($1::text[]) t
      where has_table_privilege(r, 'public.' || t, 'select, insert, update, delete')`,
    [HISTORY_TABLES],
  )).rows[0].n;
  assert.equal(access, 0);
  const fnAccess = (await db.query<{ n: number }>(
    `select count(*)::int as n from unnest(array['public', 'anon', 'authenticated', 'service_role']) r
      where has_function_privilege(case r when 'public' then 'anon' else r end, 'public.session_operational_snapshot_totals_check()', 'execute')`,
  )).rows[0].n;
  assert.equal(fnAccess, 0, "a função do gatilho não é executável por nenhum papel da API");
});

test("comportamento: validação como service_role grava; fotografia com totais inconsistentes continua recusada no COMMIT", async () => {
  const db = await fullDatabase();
  const fx = await rescheduleFixtures(async (sql, params = []) => (await db.query(sql, params)).rows as Row[]);
  const experienceId = (await fx.one(`select id from public.experiences where slug = 'imersao-paranoa'`)).id as string;
  const session = await fx.makeSession(experienceId, { price: fx.uniquePrice(), capacity: 24 });
  const a = await fx.reserve(session, 3);
  const b = await fx.reserve(session, 2);
  const extra = await fx.reserve(session, 1);
  await fx.rows(`update public.sessions set starts_at = now() - interval '5 days' where id = $1::uuid`, [session]);
  await fx.setStandby(extra.id); // fora da fotografia: não é mais CONFIRMED
  for (const booking of [a, b]) {
    await fx.call(`public.admin_register_checkin($1::uuid, $2::uuid, $3, 'MANUAL', $4::uuid, true)`, [ADMIN, booking.id, booking.quantity, session]);
  }
  const detail = await fx.call(`public.admin_session_history_detail($1::uuid, $2::uuid)`, [ADMIN, session]);
  const fingerprint = detail.live?.fingerprint ?? detail.live?.dataFingerprint ?? detail.currentFingerprint;
  assert.match(String(fingerprint), /^[0-9a-f]{32}$/);

  // Como o PostgREST: a transação inteira, até o COMMIT, como service_role.
  await db.exec("begin");
  await db.exec("set local role service_role");
  const recorded = (await db.query<{ r: { version: number } }>(
    `select public.admin_session_outcome_record($1::uuid, $2::uuid, 'HELD', null, 0, $3, null) as r`, [ADMIN, session, fingerprint],
  )).rows[0].r;
  await db.exec("commit");
  assert.equal(recorded.version, 1);
  const snapshot = await fx.one(
    `select id, confirmed_participants, present_participants from public.session_operational_snapshots where session_id = $1::uuid`, [session]);
  assert.deepEqual([snapshot.confirmed_participants, snapshot.present_participants], [5, 5]);

  // Regra de consistência intacta: um item a mais na fotografia é barrado no COMMIT.
  await db.exec("begin");
  let commitError = "";
  try {
    await db.query(
      `insert into public.session_operational_snapshot_items (snapshot_id, session_id, reservation_id, quantity, checked_in_count, checked_in_at, checkin_method)
       select $1::uuid, $2::uuid, r.id, r.quantity, null, null, null from public.reservations r where r.id = $3::uuid`,
      [snapshot.id, session, extra.id],
    );
    await db.exec("commit");
  } catch (error) {
    commitError = (error as Error).message;
    await db.exec("rollback").catch(() => {});
  }
  assert.match(commitError, /SNAPSHOT_TOTALS_MISMATCH/, "item a mais não entra");
  const after = await fx.one(`select count(*)::int as n from public.session_operational_snapshot_items where snapshot_id = $1::uuid`, [snapshot.id]);
  assert.equal(after.n, 2, "a fotografia continua com os 2 itens originais");
});
