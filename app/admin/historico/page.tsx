import { notFound } from "next/navigation";
import { BarChart3, ChevronLeft, ChevronRight, Info, ListChecks, UserRoundSearch } from "lucide-react";

import { HistoryFilters } from "@/components/admin/history/history-filters";
import { HistoryRefreshNotice } from "@/components/admin/history/history-refresh-notice";
import { HistoryResults } from "@/components/admin/history/history-results";
import { AdminPageHeader } from "@/components/admin/page-header";
import { AdminEmptyState, AdminErrorState } from "@/components/admin/states";
import { buttonVariants } from "@/components/ui/button";
import { requireAdmin } from "@/lib/admin/auth";
import { listAdminBases, listAdminExperiences } from "@/lib/admin/data";
import {
  SESSION_HISTORY_PATH,
  historyCurrentMonth,
  canWriteSessionHistory,
  historyHasFilters,
  historyHref,
  historyLoadError,
  historyOffset,
  historyPageCount,
  historyPeriodLabel,
  historyRpcFilters,
  isSessionHistoryAdminEnabled,
  isSessionHistoryDetailEnabled,
  isSessionHistoryWriteEnabled,
  parseHistoryFilters,
  type HistoryFilterNotice,
  type HistoryInstructorOption,
} from "@/lib/admin/session-history";
import { fetchHistoryInstructorOptions, fetchSessionHistoryPage, type AdminUsersReader, type HistoryRpc } from "@/lib/admin/session-history-data";
import { INSTRUCTOR_REPORT_PATH, isInstructorReportEnabled } from "@/lib/admin/instructor-report";
import { SESSION_HISTORY_BATCH_PATH, isSessionHistoryBatchEnabled } from "@/lib/admin/session-history-batch";
import { SESSION_HISTORY_RECOVERY_PATH, isInstructorRecoveryEnabled } from "@/lib/admin/session-history-recovery";
import type { AdminBase, AdminExperience } from "@/lib/admin/types";
import { getSupabaseAdminClient } from "@/lib/supabase/server";

export const metadata = { title: "Histórico de Experiências" };

// Dados administrativos por requisição: nada desta página vai para cache compartilhado.
export const dynamic = "force-dynamic";

type SearchParams = Record<string, string | string[] | undefined>;

const TITLE = "Histórico de Experiências";
const DESCRIPTION = "Consulte o histórico das turmas, acompanhe a presença dos participantes e os instrutores responsáveis. Os indicadores consideram todo o recorte filtrado, não apenas a página.";

const NOTICES: Record<HistoryFilterNotice, string> = {
  INVALID_PERIOD: "O período pedido não é válido; mostramos os últimos 30 dias.",
  INVALID_OPTION: "Algum filtro do endereço não existe mais e foi ignorado.",
  PAGE_LIMIT: "Essa página está além do limite de consulta; mostramos a última página permitida.",
};

function Notices({ notices }: { notices: HistoryFilterNotice[] }) {
  if (notices.length === 0) return null;
  return (
    <div className="mt-6 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900" role="status">
      <div className="flex items-start gap-2">
        <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
        <ul className="space-y-1">{notices.map((notice) => <li key={notice}>{NOTICES[notice]}</li>)}</ul>
      </div>
    </div>
  );
}

/**
 * Histórico de Experiências (F2): listagem, filtros e indicadores, só leitura.
 *
 * Ordem das portas: sessão de ADMIN/OPERATOR ativa (`requireAdmin`; instrutor
 * vai para a área dele, sem login vai para /login), depois a flag — desligada,
 * a rota não existe, nem para quem digita o endereço. A RPC confere o ator de
 * novo no banco. O ator é sempre o da sessão do servidor.
 *
 * Navegação dentro do histórico (aplicar, limpar, paginar) é sempre de
 * documento, com a URL canônica — `<a href>` comum, não `next/link`. No
 * roteador do Next 15.5, uma resposta grande que chega depois de ~150 ms (o
 * caso desta lista com a latência real do banco) deixa a segunda navegação
 * seguida na mesma rota suspensa para sempre: URL, lista e formulário presos
 * na página anterior. Cada URL é uma página completa, e voltar/avançar mostram
 * exatamente o que ela descreve.
 */
export default async function AdminHistoryPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const context = await requireAdmin();
  if (!isSessionHistoryAdminEnabled()) notFound();
  const params = await searchParams;
  const actorId = context.profile.userId;
  const now = new Date();

  let bases: AdminBase[];
  let experiences: AdminExperience[];
  let instructors: HistoryInstructorOption[] | null;
  const client = getSupabaseAdminClient();
  try {
    if (!client) throw new Error("Supabase não configurado.");
    [{ bases }, experiences, instructors] = await Promise.all([
      listAdminBases(),
      listAdminExperiences(actorId),
      // O filtro de instrutor é opcional: se a lista falhar, a página segue sem ele.
      fetchHistoryInstructorOptions(client as unknown as AdminUsersReader).catch(() => null),
    ]);
  } catch {
    return (
      <div>
        <AdminPageHeader eyebrow="Operação" title={TITLE} description={DESCRIPTION} />
        <div className="mt-8"><AdminErrorState title="Não foi possível carregar os filtros do histórico." description="Tente novamente em instantes. Se continuar, confira a configuração do Supabase." /></div>
      </div>
    );
  }

  const { filters, notices } = parseHistoryFilters(params, {
    bases,
    experienceIds: experiences.map((experience) => experience.id),
    instructorIds: instructors ? instructors.map((person) => person.userId) : null,
  });
  const baseId = bases.find((base) => base.slug === filters.base)?.id ?? null;
  const hasFilters = historyHasFilters(filters);
  const filterForm = <HistoryFilters
    // Cada URL (filtros e página) monta o formulário do zero com os valores dela.
    key={historyHref(filters, { page: filters.page })}
    filters={filters} bases={bases} experiences={experiences} instructors={instructors} currentMonth={historyCurrentMonth(now)} />;

  // Adaptador estreito: a página só chama a RPC de leitura do histórico.
  const rpc: HistoryRpc = (name, args) => (client.rpc as unknown as HistoryRpc)(name, args);
  let page;
  try {
    page = await fetchSessionHistoryPage(rpc, actorId, {
      filters: historyRpcFilters(filters, baseId, now),
      limit: filters.pageSize,
      offset: historyOffset(filters),
    });
  } catch (error) {
    const message = historyLoadError(error);
    return (
      <div>
        <AdminPageHeader eyebrow="Operação" title={TITLE} description={DESCRIPTION} />
        {filterForm}
        <Notices notices={notices} />
        <div className="mt-6"><AdminErrorState title={message.title} description={message.description} /></div>
      </div>
    );
  }

  const pages = historyPageCount(page.total, filters.pageSize);
  const last = page.offset + page.rows.length;
  const scopeLabel = filters.scope === "ALL" ? "todas as turmas" : "turmas encerradas";
  const beyondLast = page.total > 0 && page.rows.length === 0;
  // F3: editor rápido só para ADMIN com a escrita ligada; link de detalhe com o detalhamento ligado.
  const canEditInstructors = isSessionHistoryWriteEnabled() && canWriteSessionHistory(context.profile.role);
  const canValidateBatch = isSessionHistoryBatchEnabled() && canWriteSessionHistory(context.profile.role);
  const canRecover = isInstructorRecoveryEnabled() && canWriteSessionHistory(context.profile.role);
  const canReport = isInstructorReportEnabled() && canWriteSessionHistory(context.profile.role);
  const detailReturnPath = isSessionHistoryDetailEnabled() ? historyHref(filters, { page: filters.page }) : null;

  return (
    <div>
      <AdminPageHeader
        eyebrow="Operação" title={TITLE} description={DESCRIPTION}
        action={canValidateBatch || canRecover || canReport ? (
          <div className="flex flex-wrap gap-2">
            {canReport ? <a href={INSTRUCTOR_REPORT_PATH} className={buttonVariants({ variant: "outline", size: "sm" })}><BarChart3 className="size-4" aria-hidden /> Relatório dos instrutores</a> : null}
            {canRecover ? <a href={SESSION_HISTORY_RECOVERY_PATH} className={buttonVariants({ variant: "outline", size: "sm" })}><UserRoundSearch className="size-4" aria-hidden /> Recuperar instrutores</a> : null}
            {canValidateBatch ? <a href={SESSION_HISTORY_BATCH_PATH} className={buttonVariants({ variant: "outline", size: "sm" })}><ListChecks className="size-4" aria-hidden /> Validar em lote</a> : null}
          </div>
        ) : undefined}
      />
      {filterForm}
      <Notices notices={notices} />
      {canEditInstructors ? <HistoryRefreshNotice /> : null}

      {page.total === 0 || beyondLast ? (
        <>
          <p className="mt-6 text-sm text-ink/55" aria-live="polite">
            {page.total === 0
              ? `Nenhuma turma em ${historyPeriodLabel(filters, now)} (${scopeLabel}).`
              : `${page.total.toLocaleString("pt-BR")} ${page.total === 1 ? "turma" : "turmas"} em ${historyPeriodLabel(filters, now)} (${scopeLabel})`}
          </p>
          <div className="mt-6">
            {page.total === 0 ? (
              <AdminEmptyState
                title={hasFilters ? "Nenhuma turma com estes filtros" : "Nenhuma turma encerrada nos últimos 30 dias"}
                description={hasFilters
                  ? "Ajuste ou limpe os filtros. Para ver tudo, escolha \"Todo o histórico\" no período."
                  : "Escolha \"Todo o histórico\" no período para ver turmas mais antigas."}
                action={hasFilters
                  ? <a href={SESSION_HISTORY_PATH} className={buttonVariants({ variant: "outline", size: "sm" })}>Limpar filtros</a>
                  : <a href={historyHref(filters, { period: "ALL" })} className={buttonVariants({ variant: "outline", size: "sm" })}>Ver todo o histórico</a>}
              />
            ) : (
              <AdminEmptyState
                title="Esta página não tem mais turmas"
                description={`O recorte agora tem ${pages.toLocaleString("pt-BR")} ${pages === 1 ? "página" : "páginas"} — por exemplo, porque turmas mudaram e saíram do filtro. Nenhuma turma foi apagada.`}
                action={<a href={historyHref(filters, { page: pages })} className={buttonVariants({ variant: "outline", size: "sm" })}>Ir para a última página</a>}
              />
            )}
          </div>
        </>
      ) : (
        <HistoryResults
          rows={page.rows}
          kpis={page.kpis}
          summary={{ total: page.total, offset: page.offset, periodLabel: historyPeriodLabel(filters, now), scopeLabel }}
          scopeAll={filters.scope === "ALL"}
          canEditInstructors={canEditInstructors}
          detailReturnPath={detailReturnPath}
        />
      )}

      {/* Página além da última: o estado vazio já leva à última; "Página N de M" aqui seria enganoso. */}
      {pages > 1 && !beyondLast ? (
        <nav className="mt-6 flex items-center justify-between gap-3" aria-label="Paginação do histórico">
          {filters.page > 1
            ? <a href={historyHref(filters, { page: Math.min(filters.page - 1, pages) })} className={buttonVariants({ variant: "outline", size: "sm" })} rel="prev"><ChevronLeft className="size-4" aria-hidden /> Anterior</a>
            : <span />}
          <p className="text-sm text-ink/50">Página {Math.min(filters.page, pages).toLocaleString("pt-BR")} de {pages.toLocaleString("pt-BR")} · {filters.pageSize} por página</p>
          {filters.page < pages && last < page.total
            ? <a href={historyHref(filters, { page: filters.page + 1 })} className={buttonVariants({ variant: "outline", size: "sm" })} rel="next">Próxima <ChevronRight className="size-4" aria-hidden /></a>
            : <span />}
        </nav>
      ) : null}
    </div>
  );
}
