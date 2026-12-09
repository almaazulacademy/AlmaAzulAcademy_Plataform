export type BackupEntry = { name: string; label: string; status: string; finishedAt: string; sha256?: string };
export type RecoveryRecord = {
  backupName: string;
  sha256: string;
  testedAt: string;
  result: "ok" | "falhou" | string;
  scriptsVersion: string;
  checks: Partial<Record<"dados_contagens" | "dados_conteudo" | "estrutura" | "permissoes" | "integridade" | "funcional", string>>;
  scope?: string;
  stage?: string;
};
export const LOCK_DAYS: Record<"diario" | "mensal" | "extraordinario", number>;
export function recoveryProblem(record: unknown, backups: BackupEntry[], now: Date, maxRecoveryAgeDays: number): string | null;
export function planRetention(
  backups: BackupEntry[],
  options?: { now?: Date; recoveries?: unknown[]; keepDaily?: number; keepMonthly?: number; maxBackupAgeHours?: number; maxRecoveryAgeDays?: number },
): { keep: string[]; delete: string[]; reason: string; provenRecoverable: string | null };
