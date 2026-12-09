/**
 * Backup lógico — ciclo completo em PostgreSQL real, só com dados fictícios.
 *
 * Banco de origem descartável (todas as migrations + o que o Supabase fornece
 * de fábrica, simulado) → backup.sh (pg_dump, age, destino local, conferência
 * do objeto, manifesto) → restore.sh num banco novo → comparação tabela a
 * tabela por impressão digital do conteúdo, mais funções, gatilhos, políticas e
 * permissões. Depois, as falhas: cada uma precisa terminar SEM manifesto ok.
 *
 * Obrigatório no CI (TEST_DATABASE_URL, pg_dump/pg_restore/psql 17 e age);
 * fora dele, pulado com aviso. Nunca aponta para o Supabase: realDatabaseUrl
 * recusa qualquer host que não seja local.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import pg from "pg";

import { BOOTSTRAP, realDatabase, realDatabaseUrl, type RealDatabase } from "./support/real-database.ts";

const SERVER = realDatabaseUrl();
const SCRIPTS = join(import.meta.dirname, "..", "scripts", "backup");
const tools = ["pg_dump", "pg_restore", "psql", "age", "age-keygen"].filter((t) => spawnSync("sh", ["-c", `command -v ${t}`]).status !== 0);
const skip = !SERVER ? "TEST_DATABASE_URL não definido — roda no CI" : tools.length ? `ferramentas ausentes: ${tools.join(", ")}` : false;

if (process.env.CI && skip) {
  test("backup lógico: ciclo completo", () => assert.fail(`No CI o ciclo de backup é obrigatório (${skip}).`));
}

// O que o Supabase tem de fábrica além do BOOTSTRAP comum: identidades, Storage
// e o registro nativo de migrations. Igual na origem e no destino (um projeto novo).
const SUPABASE_EXTRA = `
  create table auth.identities (id uuid primary key, user_id uuid references auth.users(id) on delete cascade, provider text not null);
  create schema storage;
  create table storage.buckets (id text primary key, name text not null, public boolean default false);
  create table storage.objects (id uuid primary key, bucket_id text references storage.buckets(id), name text, metadata jsonb);
  create schema supabase_migrations;
  create table supabase_migrations.schema_migrations (version text primary key, name text);
`;

type Run = { status: number; stdout: string; stderr: string; ms: number };
function sh(script: string, env: Record<string, string>): Run {
  const t0 = Date.now();
  const r = spawnSync("bash", [join(SCRIPTS, script)], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env } as unknown as NodeJS.ProcessEnv, encoding: "utf8" });
  return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - t0 };
}

async function emptyDatabase(server: string) {
  const name = `alma_azul_restore_${randomBytes(5).toString("hex")}`;
  const admin = new pg.Client({ connectionString: server });
  await admin.connect();
  await admin.query(`create database ${name}`);
  const url = new URL(server);
  url.pathname = `/${name}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  await client.query(BOOTSTRAP);
  await client.query(SUPABASE_EXTRA);
  return {
    url: url.toString(),
    client,
    async drop() {
      await client.end().catch(() => undefined);
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
    },
  };
}

/** Impressão digital do conteúdo de cada tabela (md5 das linhas ordenadas). */
async function fingerprints(client: pg.Client) {
  const { rows: tables } = await client.query(
    `select format('%I.%I', schemaname, tablename) as t from pg_tables
      where schemaname = 'public' or (schemaname, tablename) in (('auth','users'),('auth','identities'),('storage','buckets'),('storage','objects'),('supabase_migrations','schema_migrations'))
      order by 1`,
  );
  const out: Record<string, string> = {};
  for (const { t } of tables) {
    const { rows } = await client.query(`select count(*)::int as n, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h from ${t} x`);
    out[t] = `${rows[0].n}:${rows[0].h}`;
  }
  return out;
}

/** Estrutura que precisa voltar igual: funções, gatilhos, políticas, permissões, restrições. */
async function structure(client: pg.Client) {
  const { rows } = await client.query(`select
    (select md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc) || p.prosecdef::text || coalesce(array_to_string(p.proacl, ','), ''), ',' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public') as funcoes,
    (select md5(string_agg(c.relname || ':' || t.tgname || ':' || pg_get_triggerdef(t.oid), ',' order by c.relname, t.tgname)) from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and not t.tgisinternal) as gatilhos,
    (select md5(coalesce(string_agg(tablename || ':' || policyname || ':' || cmd || ':' || coalesce(qual, '') || ':' || coalesce(with_check, ''), ',' order by tablename, policyname), '')) from pg_policies where schemaname = 'public') as politicas,
    (select md5(string_agg(c.relname || ':' || c.relrowsecurity::text || ':' || coalesce(array_to_string(c.relacl, ','), ''), ',' order by c.relname)) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'v', 'S')) as tabelas_rls_grants,
    (select md5(string_agg(conrelid::regclass::text || ':' || conname || ':' || pg_get_constraintdef(oid), ',' order by conrelid::regclass::text, conname)) from pg_constraint where connamespace = 'public'::regnamespace) as restricoes,
    (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public') as n_funcoes`);
  return rows[0];
}

/** Dados fictícios representativos: equipe, turmas, reservas, histórico e auditoria. */
async function seed(client: pg.Client) {
  const { rows: [exp] } = await client.query(`select id from public.experiences order by id limit 1`);
  const admin = "00000000-0000-4000-8000-0000000000a1";
  const instructor = "00000000-0000-4000-8000-0000000000b1";
  await client.query(`insert into auth.users (id, email) values ($1, 'admin@exemplo.test'), ($2, 'instrutora@exemplo.test')`, [admin, instructor]);
  await client.query(`insert into auth.identities (id, user_id, provider) values (gen_random_uuid(), $1, 'email'), (gen_random_uuid(), $2, 'email')`, [admin, instructor]);
  await client.query(`insert into public.admin_users (user_id, display_name, role, is_active) values ($1, 'Admin Fictício', 'ADMIN', true), ($2, 'Instrutora Fictícia', 'INSTRUCTOR', true)`, [admin, instructor]);
  await client.query(`insert into storage.buckets (id, name) values ('ficticio', 'ficticio')`);
  await client.query(`insert into storage.objects (id, bucket_id, name, metadata) values (gen_random_uuid(), 'ficticio', 'a/b.png', '{"size": 10}')`);
  await client.query(`insert into supabase_migrations.schema_migrations values ('20260101000000', 'ficticia')`);
  await client.query(
    `insert into public.sessions (id, experience_id, starts_at, capacity)
     select ('00000000-0000-4000-9000-' || lpad(g::text, 12, '0'))::uuid, $1, now() - (g || ' days')::interval, 60 from generate_series(1, 120) g`,
    [exp.id],
  );
  await client.query(
    `insert into public.reservations (id, public_code, experience_id, session_id, status, full_name, email, quantity)
     select gen_random_uuid(), 'F' || lpad(g::text, 6, '0'), $1, ('00000000-0000-4000-9000-' || lpad((1 + g % 120)::text, 12, '0'))::uuid,
            (array['CONFIRMED','CANCELLED','EXPIRED'])[1 + g % 3]::public.reservation_status, 'Cliente Fictício ' || g, 'cliente' || g || '@exemplo.test', 1 + g % 3
       from generate_series(1, 3000) g`,
    [exp.id],
  );
  // Escrita real da F1 (vínculo + auditoria), não um insert direto.
  const set = await client.query(
    `select public.admin_session_instructors_set($1::uuid, '00000000-0000-4000-9000-000000000005'::uuid, 0, $2::jsonb, null) as r`,
    [admin, JSON.stringify([{ userId: instructor, role: "LEAD" }])],
  );
  assert.ok(set.rows[0].r, "vínculo fictício gravado pela RPC da F1");
  await client.query(`analyze`);
}

const cleanup: (() => Promise<void>)[] = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn().catch(() => undefined);
});

test("backup lógico: ciclo completo, falhas e restauração seletiva (dados fictícios)", { skip }, async (t) => {
  const source: RealDatabase = await realDatabase(SERVER!);
  cleanup.push(() => source.destroy());
  const src = await source.connect();
  await src.query(SUPABASE_EXTRA);
  await seed(src);

  const dir = mkdtempSync(join(tmpdir(), "alma-backup-"));
  const keyFile = join(dir, "chave-privada.txt");
  execFileSync("age-keygen", ["-o", keyFile], { stdio: "ignore" });
  const recipient = readFileSync(keyFile, "utf8").match(/public key: (age1\w+)/)![1];
  const dest = `file://${join(dir, "destino")}`;
  const base = { SOURCE_DB_URL: source.url, AGE_RECIPIENT: recipient, BACKUP_DEST: dest, RUN_ID: "teste" };
  const objects = () => (existsSync(join(dir, "destino")) ? readdirSync(join(dir, "destino")).sort() : []);

  // 1. Backup completo.
  const backup = sh("backup.sh", base);
  assert.equal(backup.status, 0, backup.stderr);
  const manifestName = objects().find((f) => f.endsWith(".manifest.json"))!;
  const manifest = JSON.parse(readFileSync(join(dir, "destino", manifestName), "utf8"));
  assert.equal(manifest.status, "ok");
  assert.match(manifest.sha256, /^[0-9a-f]{64}$/);
  assert.ok(manifest.indice.tabelas_com_dados >= 40, "todas as tabelas de public + auth/storage com dados no índice");
  for (const out of [backup.stdout, backup.stderr]) {
    assert.doesNotMatch(out, /Cliente Fictício|exemplo\.test|postgres:\/\/|AGE-SECRET-KEY/, "nada de dado pessoal, conexão ou chave na saída");
  }
  assert.doesNotMatch(readFileSync(join(dir, "destino", manifest.objeto)).subarray(0, 200).toString("latin1"), /PGDMP/, "o objeto armazenado está cifrado");
  const name = manifest.nome;

  // 2. Restauração completa num banco novo e comparação.
  const target = await emptyDatabase(SERVER!);
  cleanup.push(() => target.drop());
  const restore = sh("restore.sh", { BACKUP_DEST: dest, BACKUP_NAME: name, AGE_IDENTITY_FILE: keyFile, TARGET_DB_URL: target.url });
  assert.equal(restore.status, 0, restore.stderr);
  assert.match(restore.stdout, /restricoes_nao_validadas=0/);
  assert.deepEqual(await fingerprints(target.client), await fingerprints(src), "conteúdo idêntico, tabela a tabela");
  assert.deepEqual(await structure(target.client), await structure(src), "funções, gatilhos, políticas, permissões e restrições idênticos");

  // 3. Fluxo administrativo no banco restaurado: a RPC da F1 lê e escreve.
  const admin = "00000000-0000-4000-8000-0000000000a1";
  const detail = await target.client.query(`select public.admin_session_history_detail($1::uuid, '00000000-0000-4000-9000-000000000005'::uuid) as d`, [admin]);
  assert.equal(detail.rows[0].d.instructors.length, 1, "vínculo restaurado aparece no detalhe");
  const write = await target.client.query(`select public.admin_session_notes_update($1::uuid, '00000000-0000-4000-9000-000000000005'::uuid, 0, 'nota fictícia') as r`, [admin]).catch((e: Error) => ({ error: e }));
  assert.ok(!("error" in write), "escrita administrativa funciona no banco restaurado");

  t.diagnostic(`tempos: exportação+cifra+envio+conferência ${backup.ms} ms · restauração completa ${restore.ms} ms · dump ${manifest.bytes_dump} B · cifrado ${manifest.bytes_cifrado} B`);

  // 4. Restauração seletiva: dados apagados por engano voltam sem tocar no resto.
  await target.client.query(`delete from public.admin_audit_log`);
  const partial = await emptyDatabase(SERVER!);
  cleanup.push(() => partial.drop());
  const full2 = sh("restore.sh", { BACKUP_DEST: dest, BACKUP_NAME: name, AGE_IDENTITY_FILE: keyFile, TARGET_DB_URL: partial.url });
  assert.equal(full2.status, 0, full2.stderr);
  await partial.client.query(`alter table public.admin_audit_log disable trigger user`).catch(() => undefined);
  await partial.client.query(`delete from public.admin_audit_log`);
  await partial.client.query(`alter table public.admin_audit_log enable trigger user`).catch(() => undefined);
  const selective = sh("restore.sh", { BACKUP_DEST: dest, BACKUP_NAME: name, AGE_IDENTITY_FILE: keyFile, TARGET_DB_URL: partial.url, RESTORE_SCOPE: "selecao", RESTORE_TABLES: "public.admin_audit_log" });
  assert.equal(selective.status, 0, selective.stderr);
  assert.deepEqual((await fingerprints(partial.client))["public.admin_audit_log"], (await fingerprints(src))["public.admin_audit_log"]);

  // 5. Falhas na geração: nenhuma deixa manifesto nem objeto para trás.
  const before = objects();
  const failures: [string, Record<string, string>, RegExp][] = [
    ["origem inacessível", { ...base, SOURCE_DB_URL: source.url.replace(/\/[^/]+$/, "/nao_existe") }, /etapa=exportacao/],
    ["tabela obrigatória ausente", { ...base, REQUIRED_TABLES: "public.reservations public.tabela_inexistente" }, /tabela_inexistente/],
    ["dump pequeno demais", { ...base, MIN_DUMP_BYTES: "999999999" }, /pequeno demais/],
    ["chave pública inválida", { ...base, AGE_RECIPIENT: "age1invalida" }, /etapa=criptografia/],
    ["objeto corrompido no envio", { ...base, BACKUP_TEST_FAULT: "corromper_envio" }, /não confere/],
  ];
  for (const [label, env, expected] of failures) {
    const run = sh("backup.sh", env);
    assert.notEqual(run.status, 0, `${label}: precisa falhar`);
    assert.match(run.stderr, expected, label);
    assert.match(run.stderr, /BACKUP_FALHOU|inválid|precisa/, label);
    assert.deepEqual(objects(), before, `${label}: nada novo fica no destino`);
  }

  // 6. Recusas da restauração.
  const tampered = `file://${join(dir, "adulterado")}`;
  execFileSync("cp", ["-R", join(dir, "destino"), join(dir, "adulterado")]);
  appendFileSync(join(dir, "adulterado", manifest.objeto), "x");
  const wrongKey = join(dir, "outra-chave.txt");
  execFileSync("age-keygen", ["-o", wrongKey], { stdio: "ignore" });
  const notOk = `file://${join(dir, "incompleto")}`;
  execFileSync("cp", ["-R", join(dir, "destino"), join(dir, "incompleto")]);
  writeFileSync(join(dir, "incompleto", manifestName), JSON.stringify({ ...manifest, status: "falhou" }));
  const refusals: [string, Record<string, string>, number][] = [
    ["objeto adulterado", { BACKUP_DEST: tampered, TARGET_DB_URL: target.url }, 5],
    ["chave errada", { BACKUP_DEST: dest, TARGET_DB_URL: target.url, AGE_IDENTITY_FILE: wrongKey }, 6],
    ["manifesto sem ok", { BACKUP_DEST: notOk, TARGET_DB_URL: target.url }, 4],
    ["produção", { BACKUP_DEST: dest, TARGET_DB_URL: "postgres://postgres.obnfszwagiknpjbeccjo:x@aws-0-sa-east-1.pooler.supabase.com:5432/postgres" }, 3],
    ["outro Supabase sem confirmação", { BACKUP_DEST: dest, TARGET_DB_URL: "postgres://postgres:x@db.outroprojeto.supabase.co:5432/postgres" }, 3],
  ];
  for (const [label, env, code] of refusals) {
    const run = sh("restore.sh", { BACKUP_NAME: name, AGE_IDENTITY_FILE: keyFile, ...env });
    assert.equal(run.status, code, `${label}: ${run.stderr}`);
  }
});
