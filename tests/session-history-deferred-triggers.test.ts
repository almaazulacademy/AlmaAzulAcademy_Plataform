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
    assert.ok(row.config?.includes("search_path=public"), `${row.trigger}: search_path fixo`);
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

test("a conferência de totais continua barrando fotografia inconsistente, agora como dono", async () => {
  const db = await fullDatabase();
  const fn = (await db.query<{ src: string }>(`select prosrc as src from pg_proc where proname = 'session_operational_snapshot_totals_check'`)).rows[0].src;
  assert.match(fn, /SNAPSHOT_TOTALS_MISMATCH/, "mesma regra, só muda o papel de execução");
});
