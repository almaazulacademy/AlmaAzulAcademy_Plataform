"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";

import { HistoryIndicators } from "@/components/admin/history/history-indicators";
import { HistoryList } from "@/components/admin/history/history-list";
import { InstructorQuickEdit } from "@/components/admin/history/instructor-quick-edit";
import { historyIndicators, type HistoryKpis, type HistoryRow } from "@/lib/admin/session-history";
import { HISTORY_REFRESH_KEY, historyDetailHref, type HistoryRefreshNote } from "@/lib/admin/session-history-detail";
import { formatSessionDate, formatSessionTime } from "@/lib/sessions/date-time";

type Summary = { total: number; offset: number; periodLabel: string; scopeLabel: string };

/**
 * Indicadores e lista do histórico, com a edição rápida de instrutores (F3).
 *
 * O banco é a única referência dos totais. Quando o editor termina (salvou,
 * ou descobriu que a turma mudou), a página é relida **na mesma URL** por
 * navegação de documento (`location.reload()`):
 *
 * - uma única consulta do recorte (a mesma `admin_session_history_list` da
 *   F2), nada de consulta por linha nem segunda agregação no navegador;
 * - filtros e página continuam os da URL; total, páginas, indicadores e linhas
 *   vêm prontos do banco — a turma que saiu do recorte some, as seguintes sobem
 *   para a página e "página além da última" é tratada pela página do servidor;
 * - documento, e não `router.refresh()`, pelo mesmo motivo do PR #95: a
 *   navegação do Next na mesma rota do histórico travava.
 *
 * O aviso do que foi salvo e a posição da rolagem atravessam a recarga por
 * `sessionStorage` (`HistoryRefreshNotice`), só na mesma URL e por segundos.
 */
export function HistoryResults({ rows, kpis, summary, scopeAll, canEditInstructors, detailReturnPath }: {
  rows: HistoryRow[];
  kpis: HistoryKpis;
  summary: Summary;
  scopeAll: boolean;
  canEditInstructors: boolean;
  /** URL atual da listagem, para o detalhe voltar a ela; null sem detalhamento. */
  detailReturnPath: string | null;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const refresh = (message: string | null) => {
    const value: HistoryRefreshNote = { url: window.location.href, message, scrollY: window.scrollY, at: Date.now() };
    window.sessionStorage.setItem(HISTORY_REFRESH_KEY, JSON.stringify(value));
    setRefreshing(true);
    window.location.reload();
  };

  const total = summary.total;
  const first = total === 0 ? 0 : summary.offset + 1;
  const last = summary.offset + rows.length;

  return (
    <>
      <p className="mt-6 text-sm text-ink/55" aria-live="polite">
        {total === 0
          ? `Nenhuma turma em ${summary.periodLabel} (${summary.scopeLabel}).`
          : `${total.toLocaleString("pt-BR")} ${total === 1 ? "turma" : "turmas"} em ${summary.periodLabel} (${summary.scopeLabel})${rows.length ? ` · mostrando ${first}–${last}` : ""}`}
      </p>

      {refreshing ? (
        <div className="fixed inset-x-0 top-4 z-[95] mx-auto flex w-fit items-center gap-2 rounded-full bg-ink px-4 py-2 text-sm text-white shadow-soft" role="status" data-history-refreshing>
          <Loader2 className="size-4 animate-spin" aria-hidden />Atualizando a lista…
        </div>
      ) : null}

      {total > 0 ? <HistoryIndicators indicators={historyIndicators(kpis)} scopeAll={scopeAll} /> : null}

      <div className="mt-6">
        <HistoryList
          rows={rows}
          detailHref={detailReturnPath === null ? undefined : (row) => historyDetailHref(row.sessionId, detailReturnPath)}
          instructorActions={canEditInstructors ? (row) => (
            <InstructorQuickEdit
              key={row.sessionId}
              sessionId={row.sessionId}
              sessionLabel={`${row.experienceTitle}, ${formatSessionDate(row.startsAt)} ${formatSessionTime(row.startsAt)}`}
              instructors={row.instructors}
              revision={row.instructorsRevision}
              onSettled={refresh}
            />
          ) : undefined}
        />
      </div>
    </>
  );
}
