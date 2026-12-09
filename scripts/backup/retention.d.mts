export type BackupEntry = { name: string; status: string; finishedAt: string };
export function planRetention(
  backups: BackupEntry[],
  options?: { now?: Date; keepDaily?: number; keepMonthly?: number; lastRestoreTestOk?: boolean },
): { keep: string[]; delete: string[]; reason: string };
