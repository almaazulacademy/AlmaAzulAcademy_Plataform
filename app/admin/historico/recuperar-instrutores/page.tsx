import { notFound } from "next/navigation";
import { ArrowLeft, ChevronLeft, ChevronRight, FileSpreadsheet, Info } from "lucide-react";

import { BatchFiltersForm } from "@/components/admin/history/batch-filters";
import { RecoveryGroups } from "@/components/admin/history/recovery-groups";
import { RecoveryWorkbench } from "@/components/admin/history/recovery-workbench";
import { AdminPageHeader } from "@/components/admin/page-header";
import { AdminEmptyState, AdminErrorState } from "@/components/admin/states";
import { buttonVariants } from "@/components/ui/button";
import { requireAdmin } from "@/lib/admin/auth";
import { listAdminBases, listAdminExperiences } from "@/lib/admin/data";
import {
  SESSION_HISTORY_PATH,
  canWriteSessionHistory,
  historyCurrentMonth,
  historyLoadError,
  historyPageCount,
  historyPeriodLabel,
  historyRpcFilters,
} from "@/lib/admin/session-history";
import { BATCH_SCAN_LIMIT, fetchBatchRows } from "@/lib/admin/session-history-batch-data";
import { fetchHistoryInstructorOptions, type AdminUsersReader, type HistoryRpc } from "@/lib/admin/session-history-data";
import {
  RECOVERY_PAGE_SIZE,
  isInstructorRecoveryEnabled,
  isRecoverable,
  parseRecoveryFilters,
  recoveryHref,
  recoveryLimit,
  recoveryRows,
  type RecoveryGroup,
} from "@/lib/admin/session-history-recovery";
import { fetchCheckins, type CheckinReader } from "@/lib/admin/session-history-recovery-data";
import { SESSION_HISTORY_SHEET_PATH, isInstructorSheetEnabled } from "@/lib/admin/session-history-sheet";
import { getSupabaseAdminClient } from "@/lib/supabase/server";

export const metadata = { title: "Recuperar instrutores — Histórico" };
export const dynamic = "force-dynamic";

type SearchParams = Record<string, string | string[] | undefined>;

/**
 * Recuperação de instrutores pelos check-ins (F4-B). Mesmas portas da validação
 * em lote: sessão, flag própria e papel ADMIN — sem uma delas a página não
 * existe. A leitura não grava; a gravação passa pelas rotas
 * `/api/admin/session-history/instructor-recovery/*`.
 */
export default async function AdminInstructorRecoveryPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const context = await requireAdmin();
  if (!isInstructorRecoveryEnabled() || !canWriteSessionHistory(context.profile.role)) notFound();
  const params = await searchParams;
  const actorId = context.profile.userId;
  const now = new Date();
  const header = (
    <>
      <a href={SESSION_HISTORY_PATH} className="mb-5 inline-flex items-center gap-2 text-sm font-semibold text-lake hover:underline"><ArrowLeft className="size-4" aria-hidden /> Histórico de Experiências</a>
      <AdminPageHeader eyebrow="Operação" title="Recuperar instrutores" description="Use os registros de check-in como pista para vincular os instrutores de experiências passadas. Vínculos existentes, reservas, pagamentos, check-ins e situações não são alterados."
        action={isInstructorSheetEnabled() ? <a href={SESSION_HISTORY_SHEET_PATH} className={buttonVariants({ variant: "outline", size: "sm" })}><FileSpreadsheet className="size-4" aria-hidden /> Usar a planilha</a> : undefined}
      />
    </>
  );

  try {
    const client = getSupabaseAdminClient();
    if (!client) throw new Error("Supabase não configurado.");
    const [{ bases }, experiences, staff] = await Promise.all([
      listAdminBases(),
      listAdminExperiences(actorId),
      fetchHistoryInstructorOptions(client as unknown as AdminUsersReader),
    ]);
    const { filters, notices } = parseRecoveryFilters(params, { bases, experienceIds: experiences.map((item) => item.id), instructorIds: staff.map((item) => item.userId) });
    const baseId = bases.find((base) => base.slug === filters.history.base)?.id ?? null;
    const rpc: HistoryRpc = (name, args) => (client.rpc as unknown as HistoryRpc)(name, args);
    // O filtro de instrutor da RPC só vê quem já está vinculado; aqui ele vale também para quem fez o check-in.
    const [{ rows, truncated }, checkins] = await Promise.all([
      fetchBatchRows(rpc, actorId, historyRpcFilters({ ...filters.history, instructorId: "" }, baseId, now)),
      fetchCheckins(client as unknown as CheckinReader),
    ]);
    const all = recoveryRows(rows, checkins, staff, filters.history.instructorId);
    const counts: Record<RecoveryGroup, number> = { ONE: 0, MANY: 0, ADMIN_ONLY: 0, NO_EVIDENCE: 0, LINKED: 0 };
    for (const item of all) counts[item.group] += 1;
    const total = counts[filters.group];
    const pages = historyPageCount(total, RECOVERY_PAGE_SIZE);
    const page = Math.min(filters.history.page, pages);
    const visible = all.filter((item) => item.group === filters.group).slice((page - 1) * RECOVERY_PAGE_SIZE, page * RECOVERY_PAGE_SIZE);
    const current = recoveryHref(filters, { page });

    return (
      <div>
        {header}
        <BatchFiltersForm key={current} target={{ kind: "recovery", filters, instructors: staff }} bases={bases} experiences={experiences} currentMonth={historyCurrentMonth(now)} />
        {notices.length > 0 || truncated ? (
          <p className="mt-6 flex items-start gap-2 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900" role="status">
            <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
            {truncated ? `Só as ${BATCH_SCAN_LIMIT.toLocaleString("pt-BR")} experiências mais recentes foram lidas. Escolha um período para ver as outras.` : "Algum filtro do endereço não é válido e foi ignorado."}
          </p>
        ) : null}
        <RecoveryGroups filters={filters} counts={counts} />
        <p className="mt-4 text-sm text-ink/55" aria-live="polite">{total.toLocaleString("pt-BR")} {total === 1 ? "experiência" : "experiências"} em {historyPeriodLabel(filters.history, now)}</p>
        {visible.length === 0
          ? <div className="mt-6"><AdminEmptyState title="Nenhuma experiência neste grupo" description="Escolha outro grupo ou ajuste os filtros." /></div>
          : <RecoveryWorkbench key={current} rows={visible} selectable={isRecoverable(filters.group)} limit={recoveryLimit()} returnPath={current} />}
        {pages > 1 ? (
          <nav className="mt-6 flex items-center justify-between gap-3" aria-label="Paginação da recuperação de instrutores">
            {page > 1 ? <a href={recoveryHref(filters, { page: page - 1 })} rel="prev" className={buttonVariants({ variant: "outline", size: "sm" })}><ChevronLeft className="size-4" aria-hidden /> Anterior</a> : <span />}
            <p className="text-center text-sm text-ink/50">Página {page} de {pages}</p>
            {page < pages ? <a href={recoveryHref(filters, { page: page + 1 })} rel="next" className={buttonVariants({ variant: "outline", size: "sm" })}>Próxima <ChevronRight className="size-4" aria-hidden /></a> : <span />}
          </nav>
        ) : null}
      </div>
    );
  } catch (error) {
    const message = historyLoadError(error);
    return <div>{header}<div className="mt-8"><AdminErrorState title={message.title} description={message.description} /></div></div>;
  }
}
