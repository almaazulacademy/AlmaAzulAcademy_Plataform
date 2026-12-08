/**
 * Histórico de Experiências — F2: desempenho da listagem em PostgreSQL real,
 * com volume bem acima do de produção (363 turmas em 08/12/2026). Obrigatório
 * no CI (`TEST_DATABASE_URL`, contêiner descartável); nunca em produção.
 *
 * Mede a chamada que a página faz — uma RPC por página, lista e KPIs juntos —
 * no início, no meio e no fim da paginação, e com filtros. Os limites são
 * folgas para detectar regressão grosseira (varredura por linha, N+1), não
 * metas de latência.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test, { after } from "node:test";

import { fetchSessionHistoryPage, type HistoryRpc } from "../lib/admin/session-history-data.ts";
import { historyIndicators } from "../lib/admin/session-history.ts";
import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const SESSIONS = 20_000;
const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;

if (!database) {
  test("histórico de experiências: volume em PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => {
    assert.fail("No CI, TEST_DATABASE_URL é obrigatório.");
  });
} else {
  const client = await database.connect();
  after(() => database.destroy());
  const fx = await rescheduleFixtures(async (sql, params = []) => (await client.query(sql, params)).rows as Row[]);

  // Turmas de hora em hora a partir de 01/01/2022: 20 mil terminam em abril de
  // 2024, todas no passado. Uma reserva real como modelo; o volume é clonado dela (2 por turma, metade com check-in).
  const template = await fx.makeSession(fx.IMERSAO.id, { price: fx.uniquePrice(), capacity: 20 });
  const sample = await fx.reserve(template, 2);
  await client.query(
    `insert into public.sessions (experience_id, starts_at, duration_minutes, price_cents, capacity, status)
     select $1::uuid, timestamptz '2022-01-01 12:00+00' + (g * interval '60 minutes'), 90, 9900 + g, 12, 'CLOSED'
     from generate_series(1, $2::int) g`,
    [fx.IMERSAO.id, SESSIONS],
  );
  const columns = (await client.query(
    `select string_agg(quote_ident(column_name), ', ' order by ordinal_position) as list from information_schema.columns
     where table_schema = 'public' and table_name = 'reservations' and is_generated = 'NEVER'`,
  )).rows[0].list as string;
  await client.query(
    `insert into public.reservations (${columns})
     select ${columns.split(", ").map((c) => `(c.rec).${c}`).join(", ")}
     from (
       select jsonb_populate_record(null::public.reservations, to_jsonb(r) || jsonb_build_object(
         'id', gen_random_uuid(), 'session_id', s.id, 'public_code', 'VOL' || lpad((row_number() over ())::text, 8, '0') || k,
         'idempotency_key', gen_random_uuid(), 'checkin_token', null,
         'checked_in_count', case when k = 1 then 2 else null end)) as rec
       from public.reservations r
       cross join (select id from public.sessions where price_cents between 9901 and 9900 + $2::int) s
       cross join generate_series(1, 2) k
       where r.id = $1::uuid
     ) c`,
    [sample.id, SESSIONS],
  );
  // Vínculo de instrutor em 1 de cada 3 turmas (direto na tabela: é só carga de teste).
  await client.query(
    `insert into public.session_instructors (session_id, instructor_user_id, display_name_snapshot, assigned_by, source)
     select id, $1::uuid, 'Instrutor Teste', $2::uuid, 'MANUAL' from public.sessions
     where price_cents between 9901 and 9900 + $3::int and price_cents % 3 = 0`,
    [INSTRUCTOR, ADMIN, SESSIONS],
  );
  await client.query("analyze");

  let calls = 0;
  const rpc: HistoryRpc = async (name, args) => {
    calls += 1;
    try {
      const result = await client.query(`select public.${name}($1::uuid, $2::jsonb, $3, $4) as value`, [args.p_actor_id, JSON.stringify(args.p_filters), args.p_limit, args.p_offset]);
      return { data: result.rows[0].value, error: null };
    } catch (error) {
      return { data: null, error: { message: (error as Error).message } };
    }
  };

  async function timed(filters: Record<string, string | boolean>, limit: number, offset: number) {
    const started = performance.now();
    const page = await fetchSessionHistoryPage(rpc, ADMIN, { filters, limit, offset });
    return { page, ms: Math.round(performance.now() - started) };
  }

  test(`volume: ${SESSIONS.toLocaleString("pt-BR")} turmas e ${(SESSIONS * 2).toLocaleString("pt-BR")} reservas — uma chamada por página`, async (t) => {
    const all = { scope: "ENDED" };
    // KPIs do recorte inteiro com uma linha só: o custo dos indicadores quase sem o da página.
    const kpisOnly = await timed(all, 1, 0);
    const first = await timed(all, 100, 0);
    const middle = await timed(all, 100, Math.floor(SESSIONS / 2));
    const last = await timed(all, 100, SESSIONS - 50);
    const month = await timed({ scope: "ENDED", month: "2023-06" }, 25, 0);
    const combined = await timed({ scope: "ENDED", month: "2023-06", instructorId: INSTRUCTOR, situation: "ENDED_WITH_PRESENCE" }, 25, 0);
    const without = await timed({ scope: "ENDED", withoutInstructor: true }, 25, 0);
    const byInstructor = await timed({ scope: "ENDED", instructorId: INSTRUCTOR }, 25, 0);

    const timings = { indicadores: kpisOnly.ms, início: first.ms, meio: middle.ms, fim: last.ms, mês: month.ms, semInstrutor: without.ms, instrutor: byInstructor.ms, combinados: combined.ms };
    t.diagnostic(`PostgreSQL real, ${first.page.total} turmas encerradas: ${JSON.stringify(timings)} ms`);

    assert.equal(calls, 8, "uma chamada ao banco por página, nenhuma por linha");
    assert.deepEqual(kpisOnly.page.kpis, first.page.kpis);
    assert.ok(first.page.total >= SESSIONS, `total ${first.page.total}`);
    assert.ok(month.page.total >= 700 && month.page.total <= 720, `junho/2023 tem ~720 turmas: ${month.page.total}`);
    assert.ok(combined.page.total > 0 && combined.page.total < month.page.total, "filtros combinados restringem");
    assert.equal(first.page.rows.length, 100);
    assert.ok(last.page.rows.length >= 50);
    assert.deepEqual(middle.page.kpis, first.page.kpis, "KPIs do recorte inteiro em qualquer página");
    const k = historyIndicators(first.page.kpis);
    assert.ok(k.presentParticipants >= SESSIONS * 2);
    assert.ok(k.participantsWithoutInfo >= SESSIONS * 2);
    assert.ok(without.page.total > 0 && byInstructor.page.total > 0);
    assert.equal(without.page.total + byInstructor.page.total, first.page.total, "com e sem instrutor somam o recorte");

    for (const [name, ms] of Object.entries(timings)) assert.ok(ms < 10_000, `${name}: ${ms} ms`);
  });
}
