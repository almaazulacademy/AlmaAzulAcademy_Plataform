import { ArrowLeft, Info } from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { ReportFiltersForm } from "@/components/admin/instructor-report/report-filters";
import { ReportView } from "@/components/admin/instructor-report/report-view";
import { AdminPageHeader } from "@/components/admin/page-header";
import { AdminErrorState } from "@/components/admin/states";
import { requireAdmin } from "@/lib/admin/auth";
import { listAdminBases, listAdminExperiences } from "@/lib/admin/data";
import { isInstructorReportEnabled, parseReportFilters, reportHref, reportRange, reportTypes } from "@/lib/admin/instructor-report";
import { loadReport } from "@/lib/admin/instructor-report-data";
import { SESSION_HISTORY_PATH, canWriteSessionHistory, historyCurrentMonth, historyLoadError } from "@/lib/admin/session-history";
import { fetchHistoryInstructorOptions, type AdminUsersReader, type HistoryRpc } from "@/lib/admin/session-history-data";
import { getSupabaseAdminClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "Relatório dos instrutores — Histórico" };
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** Relatório dos instrutores (F5): só leitura, só ADMIN, atrás de flag própria. */
export default async function InstructorReportPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const context = await requireAdmin();
  if (!isInstructorReportEnabled() || !canWriteSessionHistory(context.profile.role)) notFound();
  const params = await searchParams;
  const actorId = context.profile.userId;
  const now = new Date();
  const header = (
    <>
      <a href={SESSION_HISTORY_PATH} className="mb-5 inline-flex items-center gap-2 text-sm font-semibold text-lake hover:underline"><ArrowLeft className="size-4" aria-hidden /> Histórico de Experiências</a>
      <AdminPageHeader eyebrow="Operação" title="Relatório dos instrutores" description="Experiências, horas e participantes de cada instrutor no mês. Só as experiências validadas como realizadas entram nos totais." />
    </>
  );

  try {
    const client = getSupabaseAdminClient();
    if (!client) throw new Error("Supabase não configurado.");
    const [{ bases }, experiences, instructors] = await Promise.all([
      listAdminBases(),
      listAdminExperiences(actorId),
      fetchHistoryInstructorOptions(client as unknown as AdminUsersReader),
    ]);
    const options = { bases, types: reportTypes(experiences), instructors };
    const { filters, invalid } = parseReportFilters(params, options, now);
    const rpc: HistoryRpc = (name, args) => (client.rpc as unknown as HistoryRpc)(name, args);
    const data = await loadReport(rpc, actorId, reportRange(filters));
    return (
      <div>
        {header}
        <ReportFiltersForm key={reportHref(filters)} filters={filters} bases={bases} types={options.types} instructors={instructors} currentMonth={historyCurrentMonth(now)} />
        {invalid ? (
          <p className="mt-6 flex items-start gap-2 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900" role="status">
            <Info className="mt-0.5 size-4 shrink-0" aria-hidden /> Algum filtro do endereço não é válido e foi ignorado. O período personalizado aceita até 366 dias.
          </p>
        ) : null}
        <ReportView data={data} filters={filters} options={options} now={now} />
      </div>
    );
  } catch (error) {
    const message = historyLoadError(error);
    return <div>{header}<div className="mt-8"><AdminErrorState title={message.title} description={message.description} /></div></div>;
  }
}
