/**
 * Retenção dos backups: PLANEJA o que pode ser apagado. Não apaga nada.
 *
 * Falha de modo seguro: na dúvida, nada sai. A exclusão só é liberada com
 * evidência verificável de que uma cópia recente abre e confere — um registro
 * de recuperação (não um booleano informado à mão) que aponta para um backup
 * existente, com o mesmo SHA-256 do manifesto, todas as conferências ok, feito
 * por uma versão identificada dos scripts e dentro do prazo.
 *
 * Nada é apagado quando:
 * - não há registro de recuperação, ou o mais recente é inválido/desconhecido;
 * - a última recuperação falhou (ou qualquer conferência dela não deu ok);
 * - a última recuperação tem mais de `maxRecoveryAgeDays` (atrasada);
 * - o backup recuperado não existe mais na lista ou o SHA-256 não confere;
 * - não existe backup ok, ou o mais recente tem mais de `maxBackupAgeHours`.
 *
 * Quando libera, guarda sempre:
 * - a última cópia comprovadamente recuperável, mesmo fora da política;
 * - o backup ok mais recente;
 * - os `keepDaily` ok mais recentes de diario/;
 * - os `keepMonthly` ok mais recentes de mensal/ (cópias mensais de verdade,
 *   geradas com rótulo "mensal" — não "a primeira diária do mês");
 * - todo objeto ainda dentro do prazo do bucket lock do seu prefixo (o lock
 *   recusaria a exclusão de qualquer forma; o plano não a propõe);
 * - objetos incompletos (sem manifesto ok) com menos de 2 dias.
 */

const DAY = 24 * 60 * 60 * 1000;
export const LOCK_DAYS = { diario: 35, mensal: 400, extraordinario: 90 };
const CHECKS = ["dados_contagens", "dados_conteudo", "estrutura", "permissoes", "integridade", "funcional"];

/** Valida um registro de recuperação; devolve o motivo do problema ou null. */
export function recoveryProblem(record, backups, now, maxRecoveryAgeDays) {
  if (!record || typeof record !== "object") return "sem registro de recuperação";
  const testedAt = Date.parse(record.testedAt);
  if (Number.isNaN(testedAt)) return "registro de recuperação sem data válida";
  if (testedAt > now.getTime() + 5 * 60 * 1000) return "registro de recuperação com data no futuro";
  if (record.result !== "ok") return record.result === "falhou" ? "a última recuperação falhou" : "resultado da última recuperação desconhecido";
  if (!record.checks || CHECKS.some((c) => record.checks[c] !== "ok")) return "conferências da última recuperação incompletas ou com falha";
  if (typeof record.scriptsVersion !== "string" || !/^[0-9a-f]{7,40}$/.test(record.scriptsVersion)) return "registro sem a versão dos scripts";
  if (!/^[0-9a-f]{64}$/.test(record.sha256 ?? "")) return "registro sem SHA-256 válido";
  const backup = backups.find((b) => b.name === record.backupName);
  if (!backup || backup.status !== "ok") return "o backup recuperado não está mais disponível";
  if (backup.sha256 !== record.sha256) return "o SHA-256 recuperado não confere com o manifesto";
  if (now.getTime() - testedAt > maxRecoveryAgeDays * DAY) return "teste de recuperação atrasado";
  return null;
}

/**
 * @param {{name: string, label: string, status: string, finishedAt: string, sha256?: string}[]} backups
 * @param {{now?: Date, recoveries?: object[], keepDaily?: number, keepMonthly?: number,
 *          maxBackupAgeHours?: number, maxRecoveryAgeDays?: number}} options
 * @returns {{keep: string[], delete: string[], reason: string, provenRecoverable: string | null}}
 */
export function planRetention(backups, options = {}) {
  const now = options.now ?? new Date();
  const keepDaily = options.keepDaily ?? 30;
  const keepMonthly = options.keepMonthly ?? 12;
  const maxBackupAgeHours = options.maxBackupAgeHours ?? 48;
  const maxRecoveryAgeDays = options.maxRecoveryAgeDays ?? 40;
  const all = backups.map((b) => b.name);
  const nothing = (reason, provenRecoverable = null) => ({ keep: all, delete: [], reason, provenRecoverable });

  const ok = backups
    .filter((b) => b.status === "ok" && !Number.isNaN(Date.parse(b.finishedAt)) && b.label in LOCK_DAYS)
    .sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt));
  if (ok.length === 0) return nothing("nenhum backup ok: nada é apagado");
  if (now.getTime() - Date.parse(ok[0].finishedAt) > maxBackupAgeHours * 60 * 60 * 1000) {
    return nothing(`backup mais recente com mais de ${maxBackupAgeHours} h: nada é apagado`);
  }

  // Restauração seletiva não é teste de recuperação: não conta nem para liberar nem para bloquear.
  const attempts = (options.recoveries ?? []).filter((r) => !(r && typeof r === "object" && r.scope === "selecao"));
  const recoveries = attempts.filter((r) => r && !Number.isNaN(Date.parse(r?.testedAt)));
  if (recoveries.length !== attempts.length) return nothing("registro de recuperação ilegível: nada é apagado");
  const last = [...recoveries].sort((a, b) => Date.parse(b.testedAt) - Date.parse(a.testedAt))[0];
  const problem = recoveryProblem(last, backups, now, maxRecoveryAgeDays);
  if (problem) return nothing(`${problem}: nada é apagado`);
  const proven = last.backupName;

  const keep = new Set([proven, ok[0].name]);
  ok.filter((b) => b.label === "diario").slice(0, keepDaily).forEach((b) => keep.add(b.name));
  ok.filter((b) => b.label === "mensal").slice(0, keepMonthly).forEach((b) => keep.add(b.name));
  for (const b of backups) {
    const age = now.getTime() - Date.parse(b.finishedAt);
    const lock = LOCK_DAYS[b.label];
    if (Number.isNaN(age) || lock === undefined) keep.add(b.name); // sem data ou prefixo desconhecido: não mexe
    else if (age < lock * DAY) keep.add(b.name);
    else if (b.status !== "ok" && age < 2 * DAY) keep.add(b.name);
  }
  const remove = all.filter((n) => !keep.has(n));
  return { keep: all.filter((n) => keep.has(n)), delete: remove, reason: "ok", provenRecoverable: proven };
}
