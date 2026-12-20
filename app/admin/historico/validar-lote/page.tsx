import { notFound } from "next/navigation";
import { ArrowLeft, ChevronLeft, ChevronRight, Info } from "lucide-react";

import { BatchFiltersForm } from "@/components/admin/history/batch-filters";
import { BatchGroups } from "@/components/admin/history/batch-groups";
import { BatchWorkbench } from "@/components/admin/history/batch-workbench";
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
import {
  BATCH_PAGE_SIZE,
  batchHref,
  groupBatchRows,
  historyBatchLimit,
  isSessionHistoryBatchEnabled,
  parseBatchFilters,
  type BatchGroup,
} from "@/lib/admin/session-history-batch";
import { BATCH_SCAN_LIMIT, fetchBatchRows } from "@/lib/admin/session-history-batch-data";
import type { HistoryRpc } from "@/lib/admin/session-history-data";
import { getSupabaseAdminClient } from "@/lib/supabase/server";

export const metadata = { title: "Validação em lote — Histórico" };
export const dynamic = "force-dynamic";

type SearchParams = Record<string, string | string[] | undefined>;

/**
 * Validação em lote (F4-A). Portas: sessão de ADMIN/OPERATOR, flag do lote e
 * papel ADMIN — sem uma delas a página não existe. A leitura não grava nada; a
 * gravação passa pelas rotas `/api/admin/session-history/batch/*`.
 */
export default async function AdminHistoryBatchPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const context = await requireAdmin();
  if (!isSessionHistoryBatchEnabled() || !canWriteSessionHistory(context.profile.role)) notFound();
  const params = await searchParams;
  const actorId = context.profile.userId;
  const now = new Date();
  const header = (
    <>
      <a href={SESSION_HISTORY_PATH} className="mb-5 inline-flex items-center gap-2 text-sm font-semibold text-lake hover:underline"><ArrowLeft className="size-4" aria-hidden /> Histórico de Experiências</a>
      <AdminPageHeader eyebrow="Operação" title="Validação em lote" description="Registre a situação de experiências encerradas, com conferência antes de gravar. Reservas, pagamentos e check-ins não são alterados." />
    </>
  );

  try {
    const client = getSupabaseAdminClient();
    if (!client) throw new Error("Supabase não configurado.");
    const [{ bases }, experiences] = await Promise.all([listAdminBases(), listAdminExperiences(actorId)]);
    const { filters, notices } = parseBatchFilters(params, { bases, experienceIds: experiences.map((item) => item.id) });
    const baseId = bases.find((base) => base.slug === filters.history.base)?.id ?? null;
    const rpc: HistoryRpc = (name, args) => (client.rpc as unknown as HistoryRpc)(name, args);
    const { rows, truncated } = await fetchBatchRows(rpc, actorId, historyRpcFilters(filters.history, baseId, now));
    const groups = groupBatchRows(rows);
    const counts = Object.fromEntries(Object.entries(groups).map(([group, items]) => [group, items.length])) as Record<BatchGroup, number>;
    const total = counts[filters.group];
    const pages = historyPageCount(total, BATCH_PAGE_SIZE);
    const page = Math.min(filters.history.page, pages);
    const visible = groups[filters.group].slice((page - 1) * BATCH_PAGE_SIZE, page * BATCH_PAGE_SIZE);
    const current = batchHref(filters, { page });

    return (
      <div>
        {header}
        <BatchFiltersForm key={current} target={{ kind: "outcome", filters }} bases={bases} experiences={experiences} currentMonth={historyCurrentMonth(now)} />
        {notices.length > 0 || truncated ? (
          <p className="mt-6 flex items-start gap-2 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900" role="status">
            <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
            {truncated ? `Só as ${BATCH_SCAN_LIMIT.toLocaleString("pt-BR")} experiências mais recentes foram lidas. Escolha um período para ver as outras.` : "Algum filtro do endereço não é válido e foi ignorado."}
          </p>
        ) : null}
        <BatchGroups filters={filters} counts={counts} />
        <p className="mt-4 text-sm text-ink/55" aria-live="polite">{total.toLocaleString("pt-BR")} {total === 1 ? "experiência" : "experiências"} em {historyPeriodLabel(filters.history, now)}</p>
        {visible.length === 0
          ? <div className="mt-6"><AdminEmptyState title="Nenhuma experiência neste grupo" description="Escolha outra situação ou ajuste os filtros." /></div>
          : <BatchWorkbench key={current} rows={visible} group={filters.group} limit={historyBatchLimit()} returnPath={current} />}
        {pages > 1 ? (
          <nav className="mt-6 flex items-center justify-between gap-3" aria-label="Paginação da validação em lote">
            {page > 1 ? <a href={batchHref(filters, { page: page - 1 })} rel="prev" className={buttonVariants({ variant: "outline", size: "sm" })}><ChevronLeft className="size-4" aria-hidden /> Anterior</a> : <span />}
            <p className="text-center text-sm text-ink/50">Página {page} de {pages}</p>
            {page < pages ? <a href={batchHref(filters, { page: page + 1 })} rel="next" className={buttonVariants({ variant: "outline", size: "sm" })}>Próxima <ChevronRight className="size-4" aria-hidden /></a> : <span />}
          </nav>
        ) : null}
      </div>
    );
  } catch (error) {
    const message = historyLoadError(error);
    return <div>{header}<div className="mt-8"><AdminErrorState title={message.title} description={message.description} /></div></div>;
  }
}
