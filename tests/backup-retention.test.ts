/** Retenção dos backups: o que pode ser apagado — e, principalmente, o que nunca. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { LOCK_DAYS, planRetention } from "../scripts/backup/retention.mjs";

const now = new Date("2027-06-15T09:00:00Z");
const DAY = 86_400_000;
const sha = (s: string) => s.padEnd(64, "0").replace(/[^0-9a-f]/g, "a").slice(0, 64);
const entry = (label: string, days: number, status = "ok") => {
  const d = new Date(now.getTime() - days * DAY);
  const name = `alma-azul-${label}-${d.toISOString().slice(0, 10).replaceAll("-", "")}T071700Z-${days}`;
  return { name, label, status, finishedAt: d.toISOString(), sha256: sha(`${days}${label}`) };
};
// 400 dias de diárias + uma mensal no dia 1 de cada mês + 3 extraordinárias.
const daily = Array.from({ length: 400 }, (_, i) => entry("diario", i));
const monthly = Array.from({ length: 14 }, (_, i) => entry("mensal", 14 + i * 30));
const extra = [entry("extraordinario", 10), entry("extraordinario", 100), entry("extraordinario", 200)];
const history = [...daily, ...monthly, ...extra];
const recovery = (b: { name: string; sha256: string }, days = 5, over: Record<string, unknown> = {}) => ({
  backupName: b.name,
  sha256: b.sha256,
  testedAt: new Date(now.getTime() - days * DAY).toISOString(),
  result: "ok",
  scriptsVersion: "954464f",
  checks: { dados_contagens: "ok", dados_conteudo: "ok", estrutura: "ok", permissoes: "ok", integridade: "ok", funcional: "ok" },
  ...over,
});
const good = [recovery(daily[5])];

test("com recuperação comprovada: 30 diárias, 12 mensais, lock e a cópia comprovada", () => {
  const plan = planRetention(history, { now, recoveries: good });
  assert.equal(plan.reason, "ok");
  assert.equal(plan.provenRecoverable, daily[5].name);
  const kept = new Set(plan.keep);
  for (const b of daily.slice(0, 35)) assert.ok(kept.has(b.name), "diárias dentro do lock de 35 dias ficam");
  assert.ok(!kept.has(daily[36].name), "diária fora das 30 e do lock sai");
  for (const b of monthly.slice(0, 12)) assert.ok(kept.has(b.name), "12 mensais ficam");
  assert.ok(!kept.has(monthly[13].name), "a 14ª mensal, fora do lock de 400 dias, sai");
  assert.ok(kept.has(extra[0].name) && !kept.has(extra[1].name) && !kept.has(extra[2].name), "extraordinária fica 90 dias");
  assert.equal(plan.keep.length + plan.delete.length, history.length);
});

test("a primeira diária do mês NÃO é tratada como cópia mensal", () => {
  const plan = planRetention(daily, { now, recoveries: good });
  assert.equal(plan.keep.length, 35, "sem prefixo mensal/, só o que o lock e as 30 diárias seguram");
});

test("fora da política, a última cópia comprovadamente recuperável é preservada", () => {
  const old = daily[300];
  const plan = planRetention(history, { now, recoveries: [recovery(old, 2)] });
  assert.equal(plan.reason, "ok");
  assert.ok(plan.keep.includes(old.name));
});

const blocked: [string, unknown[] | undefined, typeof history?][] = [
  ["nunca houve teste de restauração", undefined],
  ["registro vazio", []],
  ["última restauração falhou", [recovery(daily[5], 3, { result: "falhou" })]],
  ["resultado desconhecido", [recovery(daily[5], 3, { result: "desconhecido" })]],
  ["sem resultado", [recovery(daily[5], 3, { result: undefined })]],
  ["conferência estrutural falhou", [recovery(daily[5], 3, { checks: { dados_contagens: "ok", dados_conteudo: "ok", estrutura: "falhou", permissoes: "ok", integridade: "ok", funcional: "ok" } })]],
  ["conferência de permissões ausente", [recovery(daily[5], 3, { checks: { dados_contagens: "ok", dados_conteudo: "ok", estrutura: "ok", integridade: "ok", funcional: "ok" } })]],
  ["só contagens conferidas, conteúdo não", [recovery(daily[5], 3, { checks: { dados_contagens: "ok", dados_conteudo: "nao_verificado", estrutura: "ok", permissoes: "ok", integridade: "ok", funcional: "ok" } })]],
  ["recuperação só estrutural (funcional não verificado)", [recovery(daily[5], 3, { checks: { dados_contagens: "ok", dados_conteudo: "ok", estrutura: "ok", permissoes: "ok", integridade: "ok", funcional: "nao_verificado" } })]],
  ["formato antigo de conferências", [recovery(daily[5], 3, { checks: { dados: "ok", estrutura: "ok", permissoes: "ok", funcionamento: "ok" } })]],
  ["última tentativa interrompida antes das conferências", [recovery(daily[20], 10), recovery(daily[5], 1, { result: "interrompida", stage: "restauracao" })]],
  ["última tentativa recusada", [recovery(daily[20], 10), recovery(daily[5], 1, { result: "recusada", stage: "destino" })]],
  ["sem versão dos scripts", [recovery(daily[5], 3, { scriptsVersion: "" })]],
  ["SHA-256 não confere", [recovery(daily[5], 3, { sha256: "f".repeat(64) })]],
  ["backup recuperado não existe", [recovery({ name: "alma-azul-diario-x", sha256: "a".repeat(64) }, 3)]],
  ["data inválida", [recovery(daily[5], 3, { testedAt: "ontem" })]],
  ["data no futuro", [recovery(daily[5], -3)]],
  ["teste de recuperação atrasado (41 dias)", [recovery(daily[5], 41)]],
  ["ok antigo não compensa falha mais recente", [recovery(daily[20], 10), recovery(daily[5], 2, { result: "falhou" })]],
  ["booleano solto não serve de evidência", [true as unknown as object]],
  ["último backup válido atrasado", good, history.filter((b) => Date.parse(b.finishedAt) < now.getTime() - 3 * DAY)],
  ["nenhum backup ok", good, history.map((b) => ({ ...b, status: "incompleto" }))],
];
for (const [label, recoveries, list] of blocked) {
  test(`nada é apagado: ${label}`, () => {
    const plan = planRetention(list ?? history, { now, recoveries });
    assert.deepEqual(plan.delete, [], plan.reason);
    assert.notEqual(plan.reason, "ok");
  });
}

test("restauração seletiva não libera nem bloqueia", () => {
  const plan = planRetention(history, { now, recoveries: [...good, recovery(daily[2], 1, { result: "seletiva", scope: "selecao" })] });
  assert.equal(plan.reason, "ok");
  const only = planRetention(history, { now, recoveries: [recovery(daily[2], 1, { result: "seletiva", scope: "selecao" })] });
  assert.deepEqual(only.delete, []);
});

test("o único backup ok nunca é apagado, mesmo com retenção zero", () => {
  const only = entry("diario", 0);
  const plan = planRetention([only, entry("diario", 1, "incompleto")], { now, keepDaily: 0, keepMonthly: 0, recoveries: [recovery(only, 0)] });
  assert.ok(plan.keep.includes(only.name));
});

test("incompleto (sem manifesto ok) fica enquanto o lock do prefixo valer", () => {
  const ok = entry("diario", 0);
  const plan = planRetention([ok, entry("diario", 1, "incompleto"), entry("diario", 50, "incompleto")], { now, recoveries: [recovery(ok, 0)] });
  assert.deepEqual(plan.delete, [entry("diario", 50).name]);
});

test("prefixo desconhecido nunca é planejado para exclusão", () => {
  const plan = planRetention([...history, { ...entry("diario", 500), label: "outro" }], { now, recoveries: good });
  assert.ok(plan.keep.some((n) => n.endsWith("-500")));
});

test("prazos do lock por prefixo", () => {
  assert.deepEqual(LOCK_DAYS, { diario: 35, mensal: 400, extraordinario: 90 });
});

test("workflow de produção nasce desligado, sem agendamento ativo, e gera mensal no dia 1", () => {
  const wf = readFileSync(join(import.meta.dirname, "..", ".github", "workflows", "backup-producao.yml"), "utf8");
  assert.match(wf, /^  schedule:\n    - cron: "17 7 \* \* \*"/m, "um agendamento diário; o dia 1 vira mensal");
  assert.equal((wf.match(/- cron:/g) ?? []).length, 1, "um único agendamento");
  assert.match(wf, /vars\.BACKUP_PRODUCAO_HABILITADO == 'true' && github\.ref == 'refs\/heads\/main'/);
  assert.match(wf, /environment: backup-producao/);
  assert.match(wf, /cancel-in-progress: false/);
  assert.match(wf, /timeout-minutes:/);
  assert.doesNotMatch(wf, /set -x|echo \$\{\{ secrets/, "segredos nunca ecoados");
  assert.doesNotMatch(wf, /AGE_IDENTITY|AGE-SECRET-KEY|retention|delete-object/, "sem chave privada nem exclusão no GitHub");
  assert.match(wf, /date -u \+%d\)" = "01"/, "agendamento do dia 1 vira rótulo mensal");
  assert.match(wf, /concurrency:\s*\n\s*group: backup-producao/, "uma execução por vez: as guardas de armazenamento não disputam entre si");
  assert.match(wf, /- name: Aviso de falha\s*\n\s*if: failure\(\)[\s\S]*?\$\{HEARTBEAT_URL%\/\}\/fail/, "falha ou bloqueio avisa o monitor na hora");
  assert.match(wf, /- name: Alerta de armazenamento\s*\n\s*if: success\(\)[\s\S]*?steps\.backup\.outputs\.alerta_armazenamento[\s\S]*?\/fail/, "5 GB avisa um segundo monitor");
  const script = readFileSync(join(import.meta.dirname, "..", "scripts", "backup", "backup.sh"), "utf8");
  assert.doesNotMatch(script, /set -x|AGE-SECRET-KEY|--identity/, "o backup só conhece a chave pública");
});
