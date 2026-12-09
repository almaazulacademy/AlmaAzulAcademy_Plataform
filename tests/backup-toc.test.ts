/**
 * Regressão: conferência das tabelas obrigatórias no índice do dump.
 *
 * O CI 48365396316 acusou "tabelas obrigatórias ausentes" com as tabelas
 * presentes. Causa: `cat toc1 toc2 | grep -q …` sob `set -o pipefail` — o grep
 * acha cedo, fecha a leitura, o cat recebe SIGPIPE e o pipeline "falha".
 * Roda localmente, sem Postgres: índices grandes gerados aqui.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const LIB = join(import.meta.dirname, "..", "scripts", "backup", "lib.sh");
const dir = mkdtempSync(join(tmpdir(), "alma-toc-"));
const lines = ["; Archive created", "3001; 0 16384 TABLE DATA public session_instructors postgres"];
for (let i = 0; i < 200_000; i += 1) lines.push(`${i}; 0 ${i} TABLE DATA public tabela_${i} postgres`);
lines.push("9999999; 0 1 TABLE DATA public session_operational_snapshot_items postgres");
const tocA = join(dir, "toc.public");
const tocB = join(dir, "toc.auxiliar");
writeFileSync(tocA, lines.join("\n") + "\n");
writeFileSync(tocB, "1; 0 1 TABLE DATA auth users postgres\n");

const bash = (script: string) => spawnSync("bash", ["-c", `set -Eeuo pipefail; . "${LIB}"; ${script}`], { encoding: "utf8" });

test("o padrão antigo (cat | grep -q) dá falso negativo sob pipefail — a causa confirmada", () => {
  let falseNegatives = 0;
  for (let i = 0; i < 5; i += 1) {
    const r = bash(`if cat "${tocA}" "${tocB}" | grep -Eq " TABLE DATA public session_instructors "; then echo achou; else echo NAO; fi`);
    if (r.stdout.trim() === "NAO") falseNegatives += 1;
  }
  assert.ok(falseNegatives > 0, "o padrão antigo reproduz a falha com índices grandes");
});

test("toc_has_table acha tabelas no começo, no fim e no segundo arquivo, sempre", () => {
  for (let i = 0; i < 20; i += 1) {
    for (const t of ["public.session_instructors", "public.session_operational_snapshot_items", "auth.users"]) {
      const r = bash(`toc_has_table ${t} "${tocA}" "${tocB}" && echo achou`);
      assert.equal(r.stdout.trim(), "achou", `${t} (rodada ${i})`);
    }
  }
});

test("tabela realmente ausente continua falhando; nome parecido não conta", () => {
  for (const t of ["public.tabela_inexistente", "public.session_instructor", "public.session_instructors_x", "auth.identities"]) {
    const r = bash(`toc_has_table ${t} "${tocA}" "${tocB}" && echo achou || echo ausente`);
    assert.equal(r.stdout.trim(), "ausente", t);
  }
  const invalid = bash(`toc_has_table "public.x; rm -rf /" "${tocA}" || echo "codigo=$?"`);
  assert.match(invalid.stdout, /codigo=2/);
});

test("backup.sh não usa mais `| grep -q` sobre o índice", () => {
  const script = readFileSync(join(import.meta.dirname, "..", "scripts", "backup", "backup.sh"), "utf8");
  assert.doesNotMatch(script, /\|\s*grep\s+-[A-Za-z]*q/);
  assert.match(script, /toc_has_table "\$t" "\$WORK\/toc\.public" "\$WORK\/toc\.auxiliar"/);
  assert.match(script, /^set -Eeuo pipefail$/m, "pipefail continua ligado");
});
