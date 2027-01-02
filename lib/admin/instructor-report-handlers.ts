import { REPORT_EXPORTS, buildReportCsv, isInstructorReportEnabled, parseReportFilters, reportRange, type ReportExport, type ReportOptions } from "./instructor-report.ts";
import { loadReport } from "./instructor-report-data.ts";
import type { HistoryRpc } from "./session-history-data.ts";
import { canWriteSessionHistory } from "./session-history.ts";

export type ReportExportDeps = {
  rpc: HistoryRpc;
  actor: { userId: string; role: string };
  options: () => Promise<ReportOptions>;
  env?: Record<string, string | undefined>;
  now?: Date;
};
export type ReportExportResult = { status: 200; csv: string; filename: string } | { status: 400 | 403 | 404 | 422 | 503; message: string };

/** Exportação em CSV: só leitura, só ADMIN. Filtro inválido é recusado, nunca ignorado: o arquivo não pode sair mais amplo do que o pedido. */
export async function handleReportExport(deps: ReportExportDeps, search: URLSearchParams): Promise<ReportExportResult> {
  if (!isInstructorReportEnabled(deps.env)) return { status: 404, message: "Recurso não disponível." };
  if (!canWriteSessionHistory(deps.actor.role)) return { status: 403, message: "Seu perfil não tem permissão para esta função." };
  const kind = search.get("arquivo") as ReportExport;
  if (!REPORT_EXPORTS.includes(kind)) return { status: 400, message: "Escolha um tipo de arquivo válido." };
  const params: Record<string, string | string[]> = {};
  for (const key of new Set(search.keys())) {
    const values = search.getAll(key);
    params[key] = values.length > 1 ? values : values[0];
  }
  try {
    const options = await deps.options();
    const { filters, invalid } = parseReportFilters(params, options, deps.now);
    if (invalid || (kind === "individual" && !options.instructors.some((item) => item.userId === filters.instructorId))) {
      return { status: 400, message: "Algum filtro não é válido. Volte ao relatório e aplique os filtros de novo." };
    }
    const data = await loadReport(deps.rpc, deps.actor.userId, reportRange(filters));
    if (data.truncated) return { status: 422, message: "O período tem experiências demais para um arquivo só. Escolha um período menor." };
    return { status: 200, ...buildReportCsv(kind, data, filters, options, deps.now) };
  } catch (error) {
    if (error instanceof Error && error.message.includes("ADMIN_FORBIDDEN")) return { status: 403, message: "Seu perfil não tem permissão para esta função." };
    return { status: 503, message: "Não foi possível gerar o arquivo agora. Tente novamente em instantes." };
  }
}
