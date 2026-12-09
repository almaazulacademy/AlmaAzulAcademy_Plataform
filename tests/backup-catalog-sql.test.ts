/**
 * A impressão digital do manifesto (scripts/backup/catalog.sql) roda na
 * aplicação real, não contém dado de cliente e acusa mudança de privilégio,
 * de estrutura e de volume. Local, em PGlite.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fullDatabase } from "./support/full-database.ts";

const SQL = readFileSync(join(import.meta.dirname, "..", "scripts", "backup", "catalog.sql"), "utf8");
type Db = Awaited<ReturnType<typeof fullDatabase>>;
async function fingerprint(db: Db) {
  // O arquivo tem os SET de sessão antes da consulta: o último resultado é a consulta.
  const results = await db.exec(SQL);
  const rows = results[results.length - 1].rows as Record<string, unknown>[];
  return Object.fromEntries(rows.map((r) => [String(r.c), String(Object.values(r)[1])]));
}

test("12 categorias, cada uma md5|quantidade, sem texto de cliente", async () => {
  const db = await fullDatabase();
  const fp = await fingerprint(db);
  assert.deepEqual(Object.keys(fp).sort(), ["colunas", "conteudo", "funcoes", "gatilhos", "indices", "linhas", "politicas", "privilegios", "restricoes", "rls", "sequencias", "tipos"]);
  for (const [c, v] of Object.entries(fp)) assert.match(v, /^[0-9a-f]{32}\|\d+$/, c);
  assert.ok(Number(fp.funcoes.split("|")[1]) > 100 && Number(fp.privilegios.split("|")[1]) > 1000);
  assert.deepEqual(await fingerprint(db), fp, "determinística");
});

const cases: [string, string, string][] = [
  ["grant a anon", "grant select on public.session_instructors to anon", "privilegios"],
  ["execute para PUBLIC", "grant execute on function public.admin_session_history_detail(uuid, uuid) to public", "privilegios"],
  ["FORCE RLS", "alter table public.bases force row level security", "rls"],
  ["security definer desligado", "alter function public.admin_session_history_detail(uuid, uuid) security invoker", "funcoes"],
  ["search_path", "alter function public.admin_session_history_detail(uuid, uuid) set search_path = pg_temp", "funcoes"],
  ["restrição não validada", "alter table public.reservations add constraint t_nv check (quantity > 0) not valid", "restricoes"],
  ["gatilho desligado", "alter table public.reservations disable trigger all", "gatilhos"],
  ["usuário a mais em auth.users (só volume)", "insert into auth.users (id, email) values (gen_random_uuid(), 'fp@exemplo.test')", "linhas"],
];
for (const [label, sql, cat] of cases) {
  test(`acusa: ${label}`, async () => {
    const db = await fullDatabase();
    const before = await fingerprint(db);
    await db.exec(sql);
    const after = await fingerprint(db);
    assert.notEqual(after[cat], before[cat], `${cat} precisava mudar`);
  });
}

test("acusa: valor alterado sem mudar contagens (só o conteúdo muda)", async () => {
  const db = await fullDatabase();
  await db.exec(`insert into auth.users (id, email) values ('00000000-0000-4000-8000-00000000f001', 'a@exemplo.test')`);
  const before = await fingerprint(db);
  await db.exec(`update auth.users set email = 'b@exemplo.test' where id = '00000000-0000-4000-8000-00000000f001'`);
  const after = await fingerprint(db);
  assert.notEqual(after.conteudo, before.conteudo);
  assert.equal(after.linhas, before.linhas, "as contagens sozinhas não perceberiam");
  assert.doesNotMatch(JSON.stringify(after), /exemplo\.test/, "nenhum valor sai na impressão digital");
});
