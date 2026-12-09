/**
 * Retenção dos backups: decide o que PODE ser apagado, sem apagar nada.
 *
 * Regras:
 * - Só manifestos com status "ok" contam como backup. Objetos sem manifesto ok
 *   (execução interrompida) são apagáveis depois de 2 dias.
 * - Guarda os 30 backups ok mais recentes (diários e extraordinários).
 * - Guarda o primeiro backup ok de cada mês, nos 12 meses mais recentes.
 * - Nunca apaga o backup ok mais recente, nem nada se o mais recente não tiver
 *   sido restaurado com sucesso (lastRestoreTestOk === false): sem prova de
 *   que as cópias novas funcionam, as antigas ficam.
 * - Nunca apaga quando não existe nenhum backup ok com menos de 48 horas.
 *
 * Usado pelo workflow de produção com --dry-run até a aprovação.
 */

const DAY = 24 * 60 * 60 * 1000;

/**
 * @param {{name: string, status: string, finishedAt: string}[]} backups
 * @param {{now?: Date, keepDaily?: number, keepMonthly?: number, lastRestoreTestOk?: boolean}} options
 * @returns {{keep: string[], delete: string[], reason: string}}
 */
export function planRetention(backups, options = {}) {
  const now = options.now ?? new Date();
  const keepDaily = options.keepDaily ?? 30;
  const keepMonthly = options.keepMonthly ?? 12;
  const ok = backups
    .filter((b) => b.status === "ok" && !Number.isNaN(Date.parse(b.finishedAt)))
    .sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt));
  const all = backups.map((b) => b.name);

  if (ok.length === 0) return { keep: all, delete: [], reason: "nenhum backup ok: nada é apagado" };
  if (now.getTime() - Date.parse(ok[0].finishedAt) > 2 * DAY) {
    return { keep: all, delete: [], reason: "backup mais recente com mais de 48 h: nada é apagado" };
  }
  if (options.lastRestoreTestOk === false) {
    return { keep: all, delete: [], reason: "último teste de restauração falhou: nada é apagado" };
  }

  const keep = new Set(ok.slice(0, keepDaily).map((b) => b.name));
  const months = new Map();
  for (const b of [...ok].reverse()) {
    const month = b.finishedAt.slice(0, 7);
    if (!months.has(month)) months.set(month, b.name);
  }
  [...months.keys()].sort().reverse().slice(0, keepMonthly).forEach((m) => keep.add(months.get(m)));
  keep.add(ok[0].name);

  const remove = backups
    .filter((b) => !keep.has(b.name))
    // Incompleto (sem manifesto ok; finishedAt = data do objeto) só depois de 2 dias.
    .filter((b) => b.status === "ok" || now.getTime() - Date.parse(b.finishedAt) > 2 * DAY)
    .map((b) => b.name);
  return { keep: all.filter((n) => !remove.includes(n)), delete: remove, reason: "ok" };
}
