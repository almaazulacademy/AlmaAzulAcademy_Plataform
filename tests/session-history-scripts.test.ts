/**
 * Histórico de Experiências — preflight, postcheck e rollback da F1, rodados de
 * verdade no PGlite: os mesmos arquivos que um dia serão colados no SQL Editor.
 * Nenhum teste fala com o Supabase de produção.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { PGlite } from "@electric-sql/pglite";

import { applyMigration, fullDatabase, migrationFiles } from "./support/full-database.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const MIGRATION = "202612110001_session_history_foundation.sql";
const TOTALS_FIX = "202612180001_session_history_totals_check_definer.sql";
const PREVIOUS = migrationFiles()[migrationFiles().indexOf(MIGRATION) - 1];
const read = (path: string) => readFileSync(new URL(`../supabase/${path}`, import.meta.url), "utf8");
const PREFLIGHT = read("diagnostics/session_history_foundation_preflight.sql");
const POSTCHECK = read("diagnostics/session_history_foundation_postcheck.sql");
const ROLLBACK = read("rollback/202612110001_session_history_foundation.rollback.sql");

/** Roda um diagnóstico numa transação somente leitura e devolve {check: {result, status}}. */
async function diagnose(db: PGlite, sql: string) {
  await db.exec("begin transaction read only");
  try {
    const result = await db.query(sql);
    return Object.fromEntries((result.rows as Row[]).map((r) => [r.check_name, { result: r.result, status: r.status }]));
  } finally {
    await db.exec("rollback");
  }
}

function withBaseline(preflight: Record<string, Row>) {
  return POSTCHECK
    .replace("COLE_AQUI_LINHA_DE_BASE_FUNCOES", preflight.LINHA_DE_BASE_FUNCOES.result)
    .replace("COLE_AQUI_LINHA_DE_BASE_TABELAS", preflight.LINHA_DE_BASE_TABELAS.result)
    .replace("COLE_AQUI_LINHA_DE_BASE_PRIVILEGIOS_E_RLS", preflight.LINHA_DE_BASE_PRIVILEGIOS_E_RLS.result)
    .replace("COLE_AQUI_LINHA_DE_BASE_GATILHOS_E_POLITICAS", preflight.LINHA_DE_BASE_GATILHOS_E_POLITICAS.result);
}

function failures(report: Record<string, Row>) {
  return Object.entries(report).filter(([, v]) => v.status !== "OK").map(([k, v]) => `${k}=${v.status} (${v.result})`);
}

async function count(db: PGlite, sql: string) {
  return Number(((await db.query(sql)).rows[0] as Row).n);
}

const NEW_OBJECTS = `
  select (select count(*) from pg_class where relnamespace = 'public'::regnamespace and relname in
            ('session_instructors', 'session_operational_records', 'session_operational_snapshots', 'session_operational_snapshot_items'))
       + (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and (proname like 'session\\_history\\_%'
            or proname like 'admin\\_session\\_%' or proname like 'session\\_instructor%' or proname like 'session\\_operational%')) as n`;

test("preflight só lê e passa antes da migration; postcheck passa depois, comparando com a linha de base", async () => {
  const db = await fullDatabase({ until: PREVIOUS });
  const before = await diagnose(db, PREFLIGHT);
  assert.equal(before.SESSION_HISTORY_PREFLIGHT_OK.status, "OK", JSON.stringify(failures(before)));
  // Este banco não é o de produção: a comparação com a F0 só pode dar ATENCAO.
  assert.deepEqual(failures(before), [`FUNCOES_PUBLIC_COMPARADAS_COM_F0=ATENCAO (${before.FUNCOES_PUBLIC_COMPARADAS_COM_F0.result})`]);

  await applyMigration(db, MIGRATION);
  const after = await diagnose(db, withBaseline(before));
  assert.deepEqual(failures(after), []);
  assert.equal(after.NOVO_FUNCOES_COM_A_DEFINICAO_DO_REPOSITORIO.result, "32 de 32");

  // Sem a linha de base colada, o postcheck não declara OK.
  const blind = await diagnose(db, POSTCHECK);
  assert.equal(blind.EXISTENTE_FUNCOES_IGUAIS_AO_PREFLIGHT.status, "PENDENTE");
  assert.equal(blind.SESSION_HISTORY_POSTCHECK_OK.status, "FALHOU");

  // Rodar o preflight de novo agora acusa os objetos já criados.
  const again = await diagnose(db, PREFLIGHT);
  assert.equal(again.TABELAS_NOVAS_AINDA_AUSENTES.status, "FALHOU");
  assert.equal(again.SESSION_HISTORY_PREFLIGHT_OK.status, "FALHOU");
  await db.close();
});

test("postcheck acusa mudança inesperada em objeto existente e objeto estranho com nome do histórico", async () => {
  const db = await fullDatabase({ until: PREVIOUS });
  const before = await diagnose(db, PREFLIGHT);
  await applyMigration(db, MIGRATION);
  await db.exec(`
    grant execute on function public.is_active_admin(uuid) to anon;
    alter table public.bases add column history_probe text;
    create function public.session_history_extra() returns int language sql as $$ select 1 $$;
    create or replace function public.session_history_lock_key(p_session_id uuid) returns bigint language sql immutable
      set search_path = public as $$ select 1::bigint $$;
  `);
  const after = await diagnose(db, withBaseline(before));
  assert.equal(after.EXISTENTE_FUNCOES_IGUAIS_AO_PREFLIGHT.status, "FALHOU");
  assert.equal(after.EXISTENTE_TABELAS_IGUAIS_AO_PREFLIGHT.status, "FALHOU");
  assert.equal(after.INESPERADO_FUNCOES_COM_NOME_DO_HISTORICO.status, "FALHOU");
  assert.match(after.NOVO_FUNCOES_COM_A_DEFINICAO_DO_REPOSITORIO.result, /session_history_lock_key/);
  assert.equal(after.SESSION_HISTORY_POSTCHECK_OK.status, "FALHOU");
  await db.close();
});

test("rollback recusa quando há histórico registrado e não remove nada", async () => {
  const db = await fullDatabase();
  const admin = "c0000000-0000-4000-8000-0000000000f1";
  await db.exec(`insert into auth.users (id, email) values ('${admin}', 'rb@teste.local');
                 insert into public.admin_users (user_id, display_name, role, is_active) values ('${admin}', 'Admin Rollback', 'ADMIN', true);`);
  const session = ((await db.query(`select id from public.sessions order by starts_at limit 1`)).rows[0] as Row).id;
  await db.query(`select public.admin_session_notes_update($1::uuid, $2::uuid, 0, 'Observação de teste')`, [admin, session]);
  const objects = await count(db, NEW_OBJECTS);

  await assert.rejects(db.exec(ROLLBACK), /SESSION_HISTORY_ROLLBACK_REFUSED/);
  await db.exec("rollback");
  assert.equal(await count(db, NEW_OBJECTS), objects, "nada foi removido");
  assert.equal(await count(db, `select count(*) as n from public.session_operational_records`), 1);
  await db.close();
});

test("rollback sem dados remove só os objetos da F1, volta à linha de base e é idempotente", async () => {
  const db = await fullDatabase({ until: PREVIOUS });
  const before = await diagnose(db, PREFLIGHT);
  await applyMigration(db, MIGRATION);
  const audits = await count(db, `select count(*) as n from public.admin_audit_log`);

  await db.exec(ROLLBACK);
  assert.equal(await count(db, NEW_OBJECTS), 0);
  const restored = await diagnose(db, PREFLIGHT);
  for (const key of ["LINHA_DE_BASE_FUNCOES", "LINHA_DE_BASE_TABELAS", "LINHA_DE_BASE_PRIVILEGIOS_E_RLS", "LINHA_DE_BASE_GATILHOS_E_POLITICAS"]) {
    assert.equal(restored[key].result, before[key].result, key);
  }
  assert.equal(restored.SESSION_HISTORY_PREFLIGHT_OK.status, "OK");
  assert.equal(await count(db, `select count(*) as n from public.admin_audit_log`), audits);

  await db.exec(ROLLBACK); // de novo: sem erro
  // E a migration volta a aplicar limpa.
  await applyMigration(db, MIGRATION);
  assert.deepEqual(failures(await diagnose(db, withBaseline(before))), []);
  await db.close();
});

test("migration reaplicada sobre ela mesma não muda nada", async () => {
  const db = await fullDatabase();
  const before = await diagnose(db, PREFLIGHT.replace(/and p\.oid not in \(select oid from new_functions\)/, "").replace(/and c\.table_name not in \(select name from new_tables\)/, "").replace(/and c\.relname not in \(select name from new_tables\)/, ""));
  await applyMigration(db, MIGRATION);
  // Reaplicar a F1 recria as funções com create or replace; a correção de 18/12
  // (conferência de totais como dono) é reaplicada junto, como numa reinstalação.
  await applyMigration(db, TOTALS_FIX);
  const after = await diagnose(db, PREFLIGHT.replace(/and p\.oid not in \(select oid from new_functions\)/, "").replace(/and c\.table_name not in \(select name from new_tables\)/, "").replace(/and c\.relname not in \(select name from new_tables\)/, ""));
  for (const key of ["LINHA_DE_BASE_FUNCOES", "LINHA_DE_BASE_TABELAS", "LINHA_DE_BASE_PRIVILEGIOS_E_RLS", "LINHA_DE_BASE_GATILHOS_E_POLITICAS"]) {
    assert.equal(after[key].result, before[key].result, key);
  }
  await db.close();
});
