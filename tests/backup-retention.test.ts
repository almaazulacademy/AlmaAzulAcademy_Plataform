/** Retenção dos backups: o que pode ser apagado — e, principalmente, o que nunca. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { planRetention } from "../scripts/backup/retention.mjs";

const now = new Date("2027-06-15T09:00:00Z");
const daily = (days: number, status = "ok") => {
  const d = new Date(now.getTime() - days * 86_400_000);
  return { name: `b-${d.toISOString().slice(0, 10)}`, status, finishedAt: d.toISOString() };
};
const history = Array.from({ length: 400 }, (_, i) => daily(i));

test("guarda 30 diários + 1 por mês nos últimos 12 meses e apaga o resto", () => {
  const plan = planRetention(history, { now });
  assert.equal(plan.reason, "ok");
  const months = new Set(plan.keep.map((n) => n.slice(2, 9)));
  assert.ok(plan.keep.length >= 30 && plan.keep.length <= 30 + 12);
  assert.ok(months.size >= 12);
  assert.ok(plan.keep.includes(history[0].name), "o mais recente fica");
  assert.equal(plan.keep.length + plan.delete.length, history.length);
});

test("nunca apaga nada sem um backup ok recente, sem nenhum ok ou com restauração reprovada", () => {
  const stale = history.slice(5);
  assert.deepEqual(planRetention(stale, { now }).delete, [], "último ok com mais de 48 h");
  assert.deepEqual(planRetention(history.map((b) => ({ ...b, status: "incompleto" })), { now }).delete, []);
  assert.deepEqual(planRetention(history, { now, lastRestoreTestOk: false }).delete, []);
});

test("o único backup ok nunca é apagado, mesmo com retenção zero", () => {
  const plan = planRetention([daily(0), daily(1, "incompleto")], { now, keepDaily: 0, keepMonthly: 0 });
  assert.ok(plan.keep.includes(daily(0).name));
});

test("incompleto (sem manifesto ok) só sai depois de 2 dias", () => {
  const plan = planRetention([daily(0), daily(1, "incompleto"), daily(3, "incompleto")], { now });
  assert.deepEqual(plan.delete, [daily(3).name]);
});

test("workflow de produção nasce desligado e sem agendamento ativo", () => {
  const wf = readFileSync(join(import.meta.dirname, "..", ".github", "workflows", "backup-producao.yml"), "utf8");
  assert.doesNotMatch(wf, /^\s*schedule:/m, "sem agendamento ativo");
  assert.match(wf, /vars\.BACKUP_PRODUCAO_HABILITADO == 'true'/);
  assert.match(wf, /environment: backup-producao/);
  assert.match(wf, /cancel-in-progress: false/);
  assert.match(wf, /timeout-minutes:/);
  assert.doesNotMatch(wf, /set -x|echo \$\{\{ secrets/, "segredos nunca ecoados");
  const script = readFileSync(join(import.meta.dirname, "..", "scripts", "backup", "backup.sh"), "utf8");
  assert.doesNotMatch(script, /set -x|AGE-SECRET-KEY|--identity/, "o backup só conhece a chave pública");
});
