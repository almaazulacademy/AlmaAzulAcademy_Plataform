/**
 * Guardas de armazenamento do backup (sem Postgres): decisão nos limites,
 * medição do consumo e falha de comunicação com o armazenamento.
 * O ciclo real (guarda de cron, bloqueio e alerta numa execução completa) está
 * em tests/backup-cycle.test.ts.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const LIB = join(import.meta.dirname, "..", "scripts", "backup", "lib.sh");
const bash = (script: string, env: Record<string, string> = {}) =>
  spawnSync("bash", ["-c", `set -Eeuo pipefail; WORK=$(mktemp -d); . "${LIB}"; ${script}`], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env } as unknown as NodeJS.ProcessEnv,
  });
const decide = (cur: string, add: string, alert = "5000000000", block = "8000000000") => {
  const r = bash(`storage_decision ${cur} ${add} ${alert} ${block}`);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

test("decisão: abaixo de 5 GB segue sem alerta", () => {
  assert.equal(decide("0", "0"), "ok");
  assert.equal(decide("4999999999", "0"), "ok");
});

test("decisão: de 5 GB até 8 GB inclusive alerta e segue", () => {
  assert.equal(decide("4999999999", "1"), "alerta");
  assert.equal(decide("7000000000", "1000000000"), "alerta", "exatamente 8 GB ainda é permitido");
});

test("decisão: acima de 8 GB, contando o novo backup, bloqueia", () => {
  assert.equal(decide("7999999999", "2"), "bloqueio");
  assert.equal(decide("7000000000", "1000000001"), "bloqueio", "o novo backup é o que passa do limite");
  assert.equal(decide("9000000000", "0"), "bloqueio", "já acima do limite antes de exportar");
});

test("decisão: consumo não numérico é indeterminado (nunca supõe zero)", () => {
  for (const bad of ["indeterminado", "''", "None", "-1", "1.5"]) assert.equal(decide(bad, "0"), "indeterminado", bad);
});

test("consumo local: soma todos os arquivos, inclusive incompletos e de outros prefixos", () => {
  const dir = mkdtempSync(join(tmpdir(), "alma-uso-"));
  mkdirSync(join(dir, "diario"));
  mkdirSync(join(dir, "mensal"));
  writeFileSync(join(dir, "diario", "a.dump.age"), "x".repeat(1000));
  writeFileSync(join(dir, "diario", ".b.dump.age.partial"), "x".repeat(250));
  writeFileSync(join(dir, "mensal", "c.manifest.json"), "x".repeat(5));
  const r = bash("bucket_usage_bytes", { BACKUP_DEST: `file://${dir}` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "1255");
});

test("consumo local: destino ainda inexistente conta zero", () => {
  const r = bash("bucket_usage_bytes", { BACKUP_DEST: `file://${join(tmpdir(), "alma-nao-existe-" + Date.now())}` });
  assert.equal(r.stdout.trim(), "0");
});

test("consumo indeterminado (gancho de teste, só destino local) falha", () => {
  const r = bash("bucket_usage_bytes", { BACKUP_DEST: `file://${tmpdir()}`, BACKUP_TEST_FAULT: "consumo_indeterminado" });
  assert.notEqual(r.status, 0);
});

test("falha de comunicação com o armazenamento S3 falha (não supõe zero)", { skip: spawnSync("sh", ["-c", "command -v aws"]).status !== 0 && !process.env.CI }, () => {
  const r = bash("bucket_usage_bytes", {
    BACKUP_DEST: "s3://bucket-ficticio",
    S3_ENDPOINT_URL: "http://127.0.0.1:9",
    AWS_ACCESS_KEY_ID: "ficticia",
    AWS_SECRET_ACCESS_KEY: "ficticia",
    AWS_DEFAULT_REGION: "auto",
    AWS_MAX_ATTEMPTS: "1",
  });
  assert.notEqual(r.status, 0, "sem resposta do armazenamento, o consumo não pode ser determinado");
  assert.equal(r.stdout.trim(), "");
});

// Cliente aws falso: responde como o R2 às três operações de leitura usadas.
function fakeAws(opts: { failOn?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "alma-aws-"));
  writeFileSync(join(dir, "aws"), `#!/bin/sh
op="$2"
[ "$op" = "${opts.failOn ?? "-"}" ] && { echo "AccessDenied" >&2; exit 254; }
case "$op" in
  list-objects-v2) printf '1000\\t2000\\n' ;;
  list-multipart-uploads) printf 'diario/a.dump.age\\tUP1\\ndiario/b.dump.age\\tUP2\\n' ;;
  list-parts) case "$*" in *UP1*) printf '300\\t400\\n' ;; *) printf '5\\n' ;; esac ;;
esac
`, { mode: 0o755 });
  return { BACKUP_DEST: "s3://alma-azul-backups", S3_ENDPOINT_URL: "http://r2.invalido", PATH: `${dir}:${process.env.PATH ?? ""}` };
}

test("consumo S3: soma objetos completos e partes de uploads multipart incompletos", () => {
  const r = bash("bucket_usage_bytes", fakeAws({}));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), String(1000 + 2000 + 300 + 400 + 5));
});

for (const op of ["list-objects-v2", "list-multipart-uploads", "list-parts"]) {
  test(`consumo S3: falha em ${op} torna o consumo indeterminado`, () => {
    const r = bash("bucket_usage_bytes", fakeAws({ failOn: op }));
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout.trim(), "");
  });
}
