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
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import pg from "pg";

import { planRetention } from "../scripts/backup/retention.mjs";
import { aclsEqualToDefault, catalog, catalogDiff, reparsedChecks, sameIgnoringParens, unexplainedAclDiffs } from "./support/catalog.ts";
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
export const SUPABASE_EXTRA = `
  create table auth.identities (id uuid primary key, user_id uuid references auth.users(id) on delete cascade, provider text not null);
  create schema storage;
  create table storage.buckets (id text primary key, name text not null, public boolean default false);
  create table storage.objects (id uuid primary key, bucket_id text references storage.buckets(id), name text, metadata jsonb);
  create schema supabase_migrations;
  create table supabase_migrations.schema_migrations (version text primary key, name text);
`;

type Run = { status: number; stdout: string; stderr: string; ms: number };
function shAsync(script: string, env: Record<string, string>): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn("bash", [join(SCRIPTS, script)], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env } as unknown as NodeJS.ProcessEnv });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status: status ?? -1, stdout, stderr, ms: 0 }));
  });
}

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
  // Só o que um projeto Supabase novo já tem — NENHUMA migration da aplicação.
  await client.query(BOOTSTRAP);
  await client.query(SUPABASE_EXTRA);
  const code = randomBytes(12).toString("hex");
  await client.query(`create schema restauracao_autorizada; create table restauracao_autorizada.alvo (codigo text not null, criado_em timestamptz default now()); insert into restauracao_autorizada.alvo (codigo) values ('${code}')`);
  return {
    code,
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
export async function fingerprints(client: Pick<pg.Client, "query">) {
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

/** Toda referência de public para auth.users aponta para um usuário existente. */
async function authOrphans(client: pg.Client) {
  const { rows } = await client.query(`select conrelid::regclass::text as t, a.attname as c from pg_constraint k
      join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
     where k.contype = 'f' and k.confrelid = 'auth.users'::regclass and k.connamespace = 'public'::regnamespace`);
  let orphans = 0;
  for (const { t, c } of rows) {
    const r = await client.query(`select count(*)::int as n from ${t} x where x.${c} is not null and not exists (select 1 from auth.users u where u.id = x.${c})`);
    orphans += r.rows[0].n;
  }
  return { fks: rows.length, orphans };
}

/** Dados fictícios representativos: equipe, turmas, reservas, histórico e auditoria. */
export async function seed(client: Pick<pg.Client, "query">) {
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
    `insert into public.sessions (id, experience_id, starts_at, duration_minutes, price_cents, capacity, status)
     select ('00000000-0000-4000-9000-' || lpad(g::text, 12, '0'))::uuid, $1, now() - (g || ' days')::interval, 90, 7000, 60, 'OPEN' from generate_series(1, 120) g`,
    [exp.id],
  );
  await client.query(
    `insert into public.reservations (id, public_code, idempotency_key, experience_id, session_id, status, full_name, cpf_hash, cpf_last4, phone, email, quantity, unit_price_cents, expires_at)
     select gen_random_uuid(), 'F' || lpad(g::text, 6, '0'), gen_random_uuid(), $1, ('00000000-0000-4000-9000-' || lpad((1 + g % 120)::text, 12, '0'))::uuid,
            (array['CONFIRMED','CANCELLED','EXPIRED'])[1 + g % 3]::public.reservation_status, 'Cliente Fictício ' || g, md5('cpf' || g), lpad((g % 10000)::text, 4, '0'), '+55619900' || lpad(g::text, 5, '0'),
            'cliente' || g || '@exemplo.test', 1 + g % 3, 7000, now() + interval '1 day'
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
  assert.match(recipient, /^age1pq1/, "chave fictícia pós-quântica, como a real (age 1.3+)");
  const dest = `file://${join(dir, "destino")}`;
  const base = { SOURCE_DB_URL: source.url, AGE_RECIPIENT: recipient, BACKUP_DEST: dest, RUN_ID: "teste" };
  const objects = () => (existsSync(join(dir, "destino")) ? (readdirSync(join(dir, "destino"), { recursive: true }) as string[]).filter((f) => /\.(age|json|partial)$/.test(f)).sort() : []);

  // 1. Backup completo.
  const backup = sh("backup.sh", base);
  assert.equal(backup.status, 0, backup.stderr);
  const manifestName = objects().find((f) => f.endsWith(".manifest.json"))!;
  const manifest = JSON.parse(readFileSync(join(dir, "destino", manifestName), "utf8"));
  assert.equal(manifest.status, "ok");
  assert.match(manifest.sha256, /^[0-9a-f]{64}$/);
  assert.match(manifestName, /^diario\/alma-azul-diario-\d{8}T\d{6}Z-teste\.manifest\.json$/, "o manifesto fica no prefixo protegido pelo bucket lock");
  assert.match(manifest.objeto, /^diario\/alma-azul-diario-.*\.dump\.age$/, "o objeto cifrado também");
  assert.deepEqual(objects(), [manifest.objeto, manifestName].sort(), "só os dois objetos, sem sobra de envio parcial");
  const nTables = (await src.query(`select count(*)::int as n from pg_tables where schemaname = 'public'`)).rows[0].n;
  assert.equal(manifest.indice.tabelas_com_dados, nTables + 5, "toda tabela de public + as 5 de auth/storage/migrations no índice");
  for (const out of [backup.stdout, backup.stderr]) {
    assert.doesNotMatch(out, /Cliente Fictício|exemplo\.test|postgres:\/\/|AGE-SECRET-KEY/, "nada de dado pessoal, conexão ou chave na saída");
  }
  assert.doesNotMatch(readFileSync(join(dir, "destino", manifest.objeto)).subarray(0, 200).toString("latin1"), /PGDMP/, "o objeto armazenado está cifrado");
  const name = manifest.nome;

  // 2. Restauração completa num banco novo e comparação.
  const target = await emptyDatabase(SERVER!);
  cleanup.push(() => target.drop());
  assert.equal((await target.client.query(`select count(*)::int as n from pg_tables where schemaname = 'public'`)).rows[0].n, 0, "o destino começa sem nenhuma tabela da aplicação");
  // Como num projeto Supabase (homologação de 09/12): privilégios padrão que
  // dariam TRUNCATE/REFERENCES/TRIGGER a anon e authenticated em toda tabela
  // nova, e uma restrição NOT VALID da plataforma fora de public.
  await target.client.query(`
    alter default privileges in schema public grant truncate, references, trigger on tables to anon, authenticated;
    alter default privileges in schema public grant usage, select, update on sequences to anon, authenticated;
    create schema realtime_simulado; create table realtime_simulado.messages (x int);
    alter table realtime_simulado.messages add constraint plataforma_not_valid check (x > 0) not valid;`);
  const restore = sh("restore.sh", { BACKUP_DEST: dest, BACKUP_NAME: name, AGE_IDENTITY_FILE: keyFile, TARGET_DB_URL: target.url, RESTORE_TARGET_CODE: target.code });
  assert.equal(restore.status, 0, restore.stderr);
  assert.match(restore.stdout, /restricoes_nao_validadas=0/);
  // Conferência contra o manifesto (a mesma do teste mensal manual) e o
  // registro de recuperação que a retenção exige.
  assert.equal(Object.keys(manifest.catalogo).length, 12, "o manifesto traz a impressão digital do snapshot");
  assert.match(restore.stdout, /conferencia: dados_contagens=ok dados_conteudo=ok estrutura=ok permissoes=ok integridade=ok funcional=ok divergentes=nenhuma/);
  const record = JSON.parse(restore.stdout.match(/registro_recuperacao=(\{.*\})/)![1]);
  assert.equal(record.result, "ok");
  assert.equal(record.sha256, manifest.sha256);
  assert.equal(record.backupName, name);
  const planned = planRetention([{ name, label: "diario", status: "ok", finishedAt: manifest.fim, sha256: manifest.sha256 }], { now: new Date(Date.parse(manifest.fim) + 60_000), recoveries: [{ ...record, scriptsVersion: /^[0-9a-f]{7,40}$/.test(record.scriptsVersion) ? record.scriptsVersion : "0000000" }] });
  assert.equal(planned.reason, "ok", "o registro produzido pela restauração é aceito como evidência");
  assert.equal(planned.provenRecoverable, name);
  assert.deepEqual(await fingerprints(target.client), await fingerprints(src), "conteúdo idêntico, tabela a tabela");
  const [catSource, catTarget] = [await catalog(src), await catalog(target.client)];
  // (a) ACL bruta: NULL e ACL explícita igual a acldefault() são a mesma
  // permissão. Toda diferença precisa ser desse tipo, provado objeto a objeto;
  // o resto falha. Os privilégios efetivos são comparados à parte, abaixo.
  const aclNaoExplicada = unexplainedAclDiffs(catSource.acl_bruta, catTarget.acl_bruta, await aclsEqualToDefault(src), await aclsEqualToDefault(target.client));
  assert.deepEqual(aclNaoExplicada, [], "toda diferença de ACL bruta é padrão explícito × NULL");
  // (b) CHECK: a restauração relê a definição pelo parser, que achata AND
  // aninhado. Reproduz a releitura na origem (transação desfeita) e exige que
  // dê exatamente o texto restaurado, com os mesmos termos fora os parênteses.
  const soNaOrigem = catSource.restricoes.filter((x) => !catTarget.restricoes.includes(x));
  const relidas = await reparsedChecks(src, soNaOrigem);
  for (const { antes, depois } of relidas.values()) assert.ok(sameIgnoringParens(antes, depois), `só parênteses mudam: ${antes} → ${depois}`);
  const restricoesOrigem = catSource.restricoes.map((item) => (relidas.has(item) ? item.replace(relidas.get(item)!.antes, relidas.get(item)!.depois) : item)).sort();
  t.diagnostic(`restricoes_relidas=${relidas.size} acl_padrao_explicito_vs_null=${(catalogDiff(catSource, catTarget, 1000).acl_bruta?.soNaOrigem.length ?? 0)}`);
  const rest = catalogDiff({ ...catSource, restricoes: restricoesOrigem }, catTarget);
  delete rest.acl_bruta; // já provada em (a)
  assert.deepEqual(rest, {}, "funções (definição, security definer, search_path, dono), privilégios efetivos (PUBLIC, anon, authenticated, service_role…), RLS e FORCE, políticas e papéis, restrições e validação, sequências e valores, índices, gatilhos, colunas, tipos, visões e dependências externas idênticos");
  for (const name of ["funcoes", "privilegios_funcoes", "privilegios_tabelas", "rls", "politicas", "restricoes", "sequencias", "indices", "gatilhos", "tipos"]) {
    assert.ok(catTarget[name].length > 0, `categoria ${name} não pode estar vazia no restaurado`);
  }
  t.diagnostic(`catalogo: ${Object.entries(catTarget).map(([k, v]) => `${k}=${v.length}`).join(" ")}`);
  const [orphans, orphansSource] = [await authOrphans(target.client), await authOrphans(src)];
  assert.ok(orphansSource.fks > 0, "a origem tem FKs para auth.users");
  assert.equal(orphans.fks, orphansSource.fks, "todas as FKs para auth.users voltaram");
  assert.equal(orphans.orphans, 0, "nenhuma referência a usuário inexistente");
  assert.ok(catTarget.dependencias_externas.some((d) => /^(column \w+ of )?table auth\.users <- /.test(d)), "a dependência de public para auth.users está no catálogo comparado");

  // 3. Fluxo administrativo no banco restaurado: a RPC da F1 lê e escreve.
  const admin = "00000000-0000-4000-8000-0000000000a1";
  const detail = await target.client.query(`select public.admin_session_history_detail($1::uuid, '00000000-0000-4000-9000-000000000005'::uuid) as d`, [admin]);
  assert.equal(detail.rows[0].d.instructors.length, 1, "vínculo restaurado aparece no detalhe");
  const write = await target.client.query(`select public.admin_session_notes_update($1::uuid, '00000000-0000-4000-9000-000000000005'::uuid, 0, 'nota fictícia') as r`, [admin]).catch((e: Error) => ({ error: e }));
  assert.ok(!("error" in write), "escrita administrativa funciona no banco restaurado");

  t.diagnostic(`tempos: exportação+cifra+envio+conferência ${backup.ms} ms · restauração completa ${restore.ms} ms · dump public ${manifest.bytes_dump_public} B · cifrado ${manifest.bytes_cifrado} B`);

  // 4. Restauração seletiva: dados apagados por engano voltam sem tocar no resto.
  await target.client.query(`delete from public.admin_audit_log`);
  const partial = await emptyDatabase(SERVER!);
  cleanup.push(() => partial.drop());
  const full2 = sh("restore.sh", { BACKUP_DEST: dest, BACKUP_NAME: name, AGE_IDENTITY_FILE: keyFile, TARGET_DB_URL: partial.url, RESTORE_TARGET_CODE: partial.code });
  assert.equal(full2.status, 0, full2.stderr);
  await partial.client.query(`alter table public.admin_audit_log disable trigger user`).catch(() => undefined);
  await partial.client.query(`delete from public.admin_audit_log`);
  await partial.client.query(`alter table public.admin_audit_log enable trigger user`).catch(() => undefined);
  const selective = sh("restore.sh", { BACKUP_DEST: dest, BACKUP_NAME: name, AGE_IDENTITY_FILE: keyFile, TARGET_DB_URL: partial.url, RESTORE_TARGET_CODE: partial.code, RESTORE_SCOPE: "selecao", RESTORE_TABLES: "public.admin_audit_log" });
  assert.equal(selective.status, 0, selective.stderr);
  assert.deepEqual((await fingerprints(partial.client))["public.admin_audit_log"], (await fingerprints(src))["public.admin_audit_log"]);

  // 5. Falhas na geração: nenhuma deixa manifesto nem objeto para trás.
  const before = objects();
  const failures: [string, Record<string, string>, RegExp][] = [
    ["origem inacessível", { ...base, SOURCE_DB_URL: source.url.replace(/\/[^/]+$/, "/nao_existe") }, /GUARDA_CRON[\s\S]*etapa=guarda_cron/],
    ["tabela obrigatória ausente", { ...base, REQUIRED_TABLES: "public.reservations public.tabela_inexistente" }, /tabela_inexistente/],
    ["dump pequeno demais", { ...base, MIN_DUMP_BYTES: "999999999" }, /pequeno demais/],
    ["chave pública inválida", { ...base, AGE_RECIPIENT: "age1invalida" }, /etapa=criptografia/],
    ["objeto corrompido no envio", { ...base, BACKUP_TEST_FAULT: "corromper_envio" }, /não confere/],
    ["sessão do snapshot encerrada antes do 2º dump", { ...base, BACKUP_TEST_FAULT: "encerrar_snapshot" }, /etapa=exportacao[\s\S]*categoria=snapshot_invalido/],
  ];
  for (const [label, env, expected] of failures) {
    const run = sh("backup.sh", env);
    assert.notEqual(run.status, 0, `${label}: precisa falhar`);
    assert.match(run.stderr, expected, label);
    assert.match(run.stderr, /BACKUP_FALHOU|GUARDA_|inválid|precisa/, label);
    assert.doesNotMatch(run.stderr, /FATAL|ERROR:|pg_dump:|pg_restore:|psql:|age:|postgres:\/\//, `${label}: só mensagens do script, nada do texto das ferramentas`);
    assert.deepEqual(objects(), before, `${label}: nada novo fica no destino`);
  }

  // 5b. Guardas: cron da credencial, consumo indeterminado, bloqueio e alerta.
  // Nenhuma apaga nada; as que param saem antes de qualquer envio.
  const usage = () => objects().reduce((n, f) => n + statSync(join(dir, "destino", f)).size, 0);
  await src.query(`insert into cron.job (jobid, jobname, schedule, command) values (99, 'persistencia', '* * * * *', 'select 1')`);
  const cronRun = sh("backup.sh", base);
  assert.equal(cronRun.status, 10, cronRun.stderr);
  assert.match(cronRun.stderr, /GUARDA_CRON/);
  assert.deepEqual(objects(), before, "guarda de cron: nada enviado");
  await src.query(`delete from cron.job where jobid = 99`);

  const undetermined = sh("backup.sh", { ...base, BACKUP_TEST_FAULT: "consumo_indeterminado" });
  assert.equal(undetermined.status, 11, undetermined.stderr);
  assert.match(undetermined.stderr, /consumo do destino indeterminado/);
  assert.deepEqual(objects(), before, "consumo indeterminado: nada enviado, nada apagado");

  const blocked = sh("backup.sh", { ...base, BACKUP_LIMITE_BLOQUEIO_BYTES: String(usage() + 1) });
  assert.equal(blocked.status, 12, blocked.stderr);
  assert.match(blocked.stderr, /bloqueado[\s\S]*backups existentes preservados/);
  assert.deepEqual(objects(), before, "bloqueio: backups existentes intactos e nada novo");

  // Já acima do limite: para ANTES do snapshot e da exportação. Prova: um
  // pg_dump espião à frente no PATH registraria qualquer chamada.
  const spyDir = mkdtempSync(join(tmpdir(), "alma-espiao-"));
  const spyMark = join(spyDir, "pg_dump_chamado");
  writeFileSync(join(spyDir, "pg_dump"), `#!/bin/sh\ntouch "${spyMark}"\nexit 1\n`, { mode: 0o755 });
  const preBlocked = sh("backup.sh", { ...base, PATH: `${spyDir}:${process.env.PATH ?? ""}`, BACKUP_LIMITE_BLOQUEIO_BYTES: String(Math.max(usage() - 1, 0)) });
  assert.equal(preBlocked.status, 12, preBlocked.stderr);
  assert.match(preBlocked.stderr, /já passa de[\s\S]*antes do snapshot e da exportação/);
  assert.doesNotMatch(preBlocked.stdout, /guardas_ok/, "não passou das guardas, logo nenhum snapshot foi aberto");
  assert.equal(existsSync(spyMark), false, "pg_dump nunca foi chamado");
  assert.deepEqual(objects(), before);
  // Controle do espião: sem bloqueio ele É chamado (a prova acima não é vazia).
  const spied = sh("backup.sh", { ...base, PATH: `${spyDir}:${process.env.PATH ?? ""}` });
  assert.notEqual(spied.status, 0);
  assert.equal(existsSync(spyMark), true, "o espião registra a exportação quando ela começa");
  assert.deepEqual(objects(), before);

  // Alerta (5 GB, aqui 1 byte) não impede o backup e sinaliza ao workflow.
  const alertDir = mkdtempSync(join(tmpdir(), "alma-alerta-"));
  const ghOutput = join(alertDir, "github_output");
  const alerted = sh("backup.sh", { ...base, BACKUP_DEST: `file://${join(alertDir, "destino")}`, BACKUP_LIMITE_ALERTA_BYTES: "1", GITHUB_OUTPUT: ghOutput, RUN_ID: "alerta" });
  assert.equal(alerted.status, 0, alerted.stderr);
  assert.match(alerted.stdout, /ALERTA_ARMAZENAMENTO consumo=0 novo=\d+/);
  assert.match(readFileSync(ghOutput, "utf8"), /^alerta_armazenamento=1$/m);

  // Execuções simultâneas: nomes distintos, nenhuma sobrescreve a outra, e as
  // duas passam pelas guardas. O limite com folga de uma só execução é
  // garantido pelo workflow (concurrency: backup-producao, sem cancelar).
  const concDir = mkdtempSync(join(tmpdir(), "alma-simultaneo-"));
  const concEnv = (id: string) => ({ ...base, BACKUP_DEST: `file://${join(concDir, "destino")}`, RUN_ID: id });
  const [c1, c2] = await Promise.all([shAsync("backup.sh", concEnv("simultaneo-1")), shAsync("backup.sh", concEnv("simultaneo-2"))]);
  assert.equal(c1.status, 0, c1.stderr);
  assert.equal(c2.status, 0, c2.stderr);
  const concObjects = (readdirSync(join(concDir, "destino"), { recursive: true }) as string[]).filter((f) => /\.(age|json)$/.test(f));
  assert.equal(concObjects.length, 4, "dois backups completos, cada um com objeto e manifesto");

  // 6. Recusas da restauração.
  const tampered = `file://${join(dir, "adulterado")}`;
  execFileSync("cp", ["-R", join(dir, "destino"), join(dir, "adulterado")]);
  appendFileSync(join(dir, "adulterado", manifest.objeto), "x");
  const wrongKey = join(dir, "outra-chave.txt");
  execFileSync("age-keygen", ["-o", wrongKey], { stdio: "ignore" });
  const notOk = `file://${join(dir, "incompleto")}`;
  execFileSync("cp", ["-R", join(dir, "destino"), join(dir, "incompleto")]);
  writeFileSync(join(dir, "incompleto", manifestName), JSON.stringify({ ...manifest, status: "falhou" }));
  // Destinos "novos" para as recusas que passam da conferência do destino.
  // 6. Consistência do snapshot: grava e confirma na origem ENTRE os dois dumps
  // (public já exportado, auth/storage ainda não). O backup precisa sair com
  // o estado do início — o segundo dump não pode enxergar o que foi confirmado.
  const pause = join(dir, "pausa");
  const destSnap = `file://${join(dir, "destino-snapshot")}`;
  const usersBefore = (await src.query(`select count(*)::int as n from auth.users`)).rows[0].n;
  const storageBefore = (await src.query(`select count(*)::int as n from storage.objects`)).rows[0].n;
  const child = spawn("bash", [join(SCRIPTS, "backup.sh")], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...base, BACKUP_DEST: destSnap, RUN_ID: "snap", BACKUP_TEST_PAUSE: pause } as unknown as NodeJS.ProcessEnv,
  });
  let childErr = "";
  child.stderr.on("data", (d) => (childErr += d));
  const exited = new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? -1)));
  for (let i = 0; i < 600 && !existsSync(`${pause}.pronto`); i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.ok(existsSync(`${pause}.pronto`), `o backup chegou ao intervalo entre os dumps: ${childErr}`);
  await src.query(`insert into auth.users (id, email) values ('00000000-0000-4000-8000-00000000c0c0', 'concorrente@exemplo.test')`);
  await src.query(`delete from storage.objects`);
  assert.equal((await src.query(`select count(*)::int as n from auth.users`)).rows[0].n, usersBefore + 1, "a gravação concorrente foi confirmada");
  writeFileSync(`${pause}.continuar`, "");
  assert.equal(await exited, 0, childErr);
  const snapManifestFile = (readdirSync(join(dir, "destino-snapshot"), { recursive: true }) as string[]).find((f) => f.endsWith(".manifest.json"))!;
  const snapManifest = JSON.parse(readFileSync(join(dir, "destino-snapshot", snapManifestFile), "utf8"));
  assert.equal(snapManifest.snapshot_compartilhado, true);
  const snapTarget = await emptyDatabase(SERVER!);
  cleanup.push(() => snapTarget.drop());
  const snapRestore = sh("restore.sh", { BACKUP_DEST: destSnap, BACKUP_NAME: snapManifest.nome, AGE_IDENTITY_FILE: keyFile, TARGET_DB_URL: snapTarget.url, RESTORE_TARGET_CODE: snapTarget.code });
  assert.equal(snapRestore.status, 0, snapRestore.stderr);
  assert.equal((await snapTarget.client.query(`select count(*)::int as n from auth.users`)).rows[0].n, usersBefore, "o 2º dump não vê o usuário confirmado depois do snapshot");
  assert.equal((await snapTarget.client.query(`select count(*)::int as n from storage.objects`)).rows[0].n, storageBefore, "nem a exclusão confirmada depois");
  assert.equal((await authOrphans(snapTarget.client)).orphans, 0, "os dois dumps formam um estado coerente");
  t.diagnostic(`snapshot: usuarios_origem_agora=${usersBefore + 1} usuarios_no_backup=${usersBefore} storage_origem_agora=0 storage_no_backup=${storageBefore}`);
  await src.query(`delete from auth.users where id = '00000000-0000-4000-8000-00000000c0c0'`);

  // 7. Restauração que NÃO confere com o manifesto: falha e registra "falhou".
  const divergent = `file://${join(dir, "divergente")}`;
  execFileSync("cp", ["-R", join(dir, "destino"), join(dir, "divergente")]);
  writeFileSync(join(dir, "divergente", manifestName), JSON.stringify({ ...manifest, catalogo: { ...manifest.catalogo, privilegios: "0".repeat(32) + "|1" } }));
  const divTarget = await emptyDatabase(SERVER!);
  cleanup.push(() => divTarget.drop());
  const divRun = sh("restore.sh", { BACKUP_DEST: divergent, BACKUP_NAME: name, AGE_IDENTITY_FILE: keyFile, TARGET_DB_URL: divTarget.url, RESTORE_TARGET_CODE: divTarget.code });
  assert.equal(divRun.status, 8, divRun.stderr);
  assert.match(divRun.stdout, /permissoes=falhou/);
  assert.match(divRun.stdout, /dados_conteudo=ok/, "só a categoria adulterada falha");
  const divRecord = JSON.parse(divRun.stdout.match(/registro_recuperacao=(\{.*\})/)![1]);
  assert.equal(divRecord.result, "falhou");
  assert.deepEqual(planRetention([{ name, label: "diario", status: "ok", finishedAt: manifest.fim, sha256: manifest.sha256 }], { now: new Date(Date.parse(manifest.fim) + 60_000), recoveries: [divRecord] }).delete, []);

  // 8. Interrupção no meio da restauração (destino sem auth.identities): sai
  // com erro, registra "interrompida" com a etapa, e a retenção bloqueia.
  const broken = await emptyDatabase(SERVER!);
  cleanup.push(() => broken.drop());
  await broken.client.query(`drop table auth.identities`);
  const recFile = join(dir, "recuperacoes.jsonl");
  const brokenRun = sh("restore.sh", { BACKUP_DEST: dest, BACKUP_NAME: name, AGE_IDENTITY_FILE: keyFile, TARGET_DB_URL: broken.url, RESTORE_TARGET_CODE: broken.code, RECOVERY_RECORD_FILE: recFile });
  assert.notEqual(brokenRun.status, 0);
  const brokenRecord = JSON.parse(readFileSync(recFile, "utf8").trim().split("\n").pop()!);
  assert.equal(brokenRecord.result, "interrompida");
  assert.equal(brokenRecord.stage, "restauracao");
  assert.equal(brokenRecord.checks.funcional, "nao_verificado");
  assert.deepEqual(planRetention([{ name, label: "diario", status: "ok", finishedAt: manifest.fim, sha256: manifest.sha256 }], { now: new Date(Date.parse(manifest.fim) + 60_000), recoveries: [record, brokenRecord] }).delete, []);
  assert.equal((await broken.client.query(`select count(*)::int as n from pg_tables where schemaname = 'public'`)).rows[0].n, 0, "transação única: nada ficou pela metade");

  // 9. Manifesto sem a impressão digital completa: recusado antes de restaurar.
  const noCatalog = `file://${join(dir, "sem-catalogo")}`;
  execFileSync("cp", ["-R", join(dir, "destino"), join(dir, "sem-catalogo")]);
  const partialCatalog = { ...manifest.catalogo };
  delete partialCatalog.conteudo;
  writeFileSync(join(dir, "sem-catalogo", manifestName), JSON.stringify({ ...manifest, catalogo: partialCatalog }));
  const noCatTarget = await emptyDatabase(SERVER!);
  cleanup.push(() => noCatTarget.drop());
  const noCatRun = sh("restore.sh", { BACKUP_DEST: noCatalog, BACKUP_NAME: name, AGE_IDENTITY_FILE: keyFile, TARGET_DB_URL: noCatTarget.url, RESTORE_TARGET_CODE: noCatTarget.code });
  assert.equal(noCatRun.status, 4, noCatRun.stderr);
  assert.match(noCatRun.stderr, /impressão digital completa/);

  const fresh = await emptyDatabase(SERVER!);
  cleanup.push(() => fresh.drop());
  // Um banco com cara de produção: a aplicação instalada, com usuários — e até com a marca.
  await src.query(`create schema restauracao_autorizada; create table restauracao_autorizada.alvo (codigo text not null); insert into restauracao_autorizada.alvo values ('codigo-de-producao-123')`);
  const refusals: [string, Record<string, string>, number][] = [
    ["objeto adulterado", { BACKUP_DEST: tampered, TARGET_DB_URL: fresh.url, RESTORE_TARGET_CODE: fresh.code }, 5],
    ["chave errada", { BACKUP_DEST: dest, TARGET_DB_URL: fresh.url, RESTORE_TARGET_CODE: fresh.code, AGE_IDENTITY_FILE: wrongKey }, 6],
    ["manifesto sem ok", { BACKUP_DEST: notOk, TARGET_DB_URL: fresh.url, RESTORE_TARGET_CODE: fresh.code }, 4],
    ["URL de produção", { BACKUP_DEST: dest, TARGET_DB_URL: "postgres://postgres.obnfszwagiknpjbeccjo:x@aws-0-sa-east-1.pooler.supabase.com:5432/postgres", RESTORE_TARGET_CODE: fresh.code }, 3],
    ["sem código", { BACKUP_DEST: dest, TARGET_DB_URL: fresh.url }, 3],
    ["código errado", { BACKUP_DEST: dest, TARGET_DB_URL: fresh.url, RESTORE_TARGET_CODE: "codigo-errado-0000000" }, 3],
    ["banco sem marca (como a produção)", { BACKUP_DEST: dest, TARGET_DB_URL: target.url.replace(/\/[^/]+$/, "/postgres"), RESTORE_TARGET_CODE: fresh.code }, 3],
    ["banco com a aplicação e usuários, mesmo com marca", { BACKUP_DEST: dest, TARGET_DB_URL: source.url, RESTORE_TARGET_CODE: "codigo-de-producao-123" }, 3],
    ["nome fora do padrão (caminho)", { BACKUP_DEST: dest, TARGET_DB_URL: fresh.url, RESTORE_TARGET_CODE: fresh.code, BACKUP_NAME: "../diario/alma-azul-diario-x" }, 4],
    ["seleção em tabela com dados", { BACKUP_DEST: dest, TARGET_DB_URL: target.url, RESTORE_TARGET_CODE: target.code, RESTORE_SCOPE: "selecao", RESTORE_TABLES: "public.reservations" }, 7],
  ];
  for (const [label, env, code] of refusals) {
    const run = sh("restore.sh", { BACKUP_NAME: name, AGE_IDENTITY_FILE: keyFile, ...env });
    assert.equal(run.status, code, `${label}: ${run.stderr}`);
    assert.doesNotMatch(run.stderr, /Cliente Fictício|exemplo\.test|postgres:\/\//, `${label}: erro mascarado`);
    assert.match(run.stdout, /registro_recuperacao=\{.*"result":"recusada"/, `${label}: a recusa também gera registro`);
  }
  assert.equal((await fresh.client.query(`select count(*)::int as n from pg_tables where schemaname = 'public'`)).rows[0].n, 0, "nenhuma recusa escreveu no destino");
  assert.equal((await src.query(`select count(*)::int as n from public.reservations`)).rows[0].n, 3000, "o banco 'de produção' ficou intacto");
});
