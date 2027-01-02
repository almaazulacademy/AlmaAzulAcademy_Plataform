/**
 * Relatório dos instrutores (F5): leituras. Só no servidor e só leitura, pelas
 * mesmas RPCs da listagem e do detalhe (F1), que conferem o ator no banco.
 */

import { experienceActivities, needsSnapshot, type ReportData, type ReportNumbers } from "./instructor-report.ts";
import { fetchBatchRows } from "./session-history-batch-data.ts";
import { fetchSessionHistoryDetail, type HistoryRpc } from "./session-history-data.ts";

const PARALLEL = 6;

/**
 * Todas as turmas encerradas do período, sem outros filtros. A listagem traz os
 * números atuais; os da fotografia vigente só são buscados para as validadas
 * que mudaram depois (o detalhe também traz nomes de clientes: daqui só saem
 * quatro contagens).
 */
export async function loadReport(rpc: HistoryRpc, actorUserId: string, range: { from: string; to: string }): Promise<ReportData> {
  const { rows, truncated } = await fetchBatchRows(rpc, actorUserId, { scope: "ENDED", from: range.from, to: range.to });
  if (new Set(rows.map((row) => row.sessionId)).size !== rows.length) throw new Error("REPORT_CHANGED_WHILE_READING");
  const snapshots = new Map<string, ReportNumbers>();
  const changed = rows.filter(needsSnapshot);
  for (let i = 0; i < changed.length; i += PARALLEL) {
    await Promise.all(changed.slice(i, i + PARALLEL).map(async (row) => {
      const current = (await fetchSessionHistoryDetail(rpc, actorUserId, row.sessionId)).snapshots.find((item) => item.isCurrent);
      if (!current || current.version !== row.snapshotVersion || current.outcome !== row.outcome) throw new Error("REPORT_CHANGED_WHILE_READING");
      snapshots.set(row.sessionId, {
        confirmed: current.confirmedParticipants,
        present: current.presentParticipants,
        absent: current.registeredAbsences,
        noInfo: current.participantsWithoutInfo,
      });
    }));
  }
  return { activities: experienceActivities(rows, snapshots), truncated };
}
