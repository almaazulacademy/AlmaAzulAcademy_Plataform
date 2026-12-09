"use client";

import { useState } from "react";
import { Info } from "lucide-react";

import { HistoryIndicators } from "@/components/admin/history/history-indicators";
import { HistoryList } from "@/components/admin/history/history-list";
import { InstructorQuickEdit } from "@/components/admin/history/instructor-quick-edit";
import { historyIndicators, type HistoryInstructor, type HistoryKpis, type HistoryRow } from "@/lib/admin/session-history";
import { historyDetailHref, kpisAfterInstructorEdit, rowStillMatches, type ListingFilterContext } from "@/lib/admin/session-history-detail";
import { formatSessionDate, formatSessionTime } from "@/lib/sessions/date-time";

type Summary = { total: number; offset: number; periodLabel: string; scopeLabel: string };

/**
 * Indicadores e lista do histórico, com a edição rápida de instrutores (F3).
 *
 * Depois de salvar, nada é recarregado nem consultado de novo: a linha recebe
 * os instrutores novos e os indicadores são recalculados com a mesma
 * aritmética do banco (`kpisAfterInstructorEdit`). Se a turma deixar de
 * pertencer ao recorte (filtro "sem instrutor" ou por instrutor), ela sai da
 * página e os totais descontam os números dela. Filtros e página continuam os
 * mesmos (a URL não muda); a próxima navegação, por documento, já vem do banco.
 */
export function HistoryResults({ rows: initialRows, kpis: initialKpis, summary, scopeAll, filter, canEditInstructors, detailReturnPath }: {
  rows: HistoryRow[];
  kpis: HistoryKpis;
  summary: Summary;
  scopeAll: boolean;
  filter: ListingFilterContext;
  canEditInstructors: boolean;
  /** URL atual da listagem, para o detalhe voltar a ela; null sem detalhamento. */
  detailReturnPath: string | null;
}) {
  const [rows, setRows] = useState(initialRows);
  const [kpis, setKpis] = useState(initialKpis);
  const [left, setLeft] = useState(0);

  const applyInstructors = (row: HistoryRow, instructors: HistoryInstructor[], revision: number) => {
    const stillMatches = rowStillMatches(instructors, filter);
    setKpis((current) => kpisAfterInstructorEdit(current, row, instructors, stillMatches));
    if (stillMatches) {
      setRows((current) => current.map((item) => (item.sessionId === row.sessionId ? { ...item, instructors, instructorsRevision: revision } : item)));
    } else {
      setRows((current) => current.filter((item) => item.sessionId !== row.sessionId));
      setLeft((count) => count + 1);
    }
  };

  const total = summary.total - left;
  const first = total === 0 ? 0 : summary.offset + 1;
  const last = summary.offset + rows.length;

  return (
    <>
      <p className="mt-6 text-sm text-ink/55" aria-live="polite">
        {total === 0
          ? `Nenhuma turma em ${summary.periodLabel} (${summary.scopeLabel}).`
          : `${total.toLocaleString("pt-BR")} ${total === 1 ? "turma" : "turmas"} em ${summary.periodLabel} (${summary.scopeLabel})${rows.length ? ` · mostrando ${first}–${last}` : ""}`}
      </p>

      {total > 0 ? <HistoryIndicators indicators={historyIndicators(kpis)} scopeAll={scopeAll} /> : null}

      {left > 0 ? (
        <div className="mt-6 flex items-start gap-2 rounded-2xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900" role="status" data-history-left-filter>
          <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p>
            {left === 1 ? "1 turma recebeu instrutor e saiu" : `${left} turmas mudaram de instrutor e saíram`} deste recorte. Os indicadores já
            consideram a mudança; a paginação é recalculada ao trocar de página.
          </p>
        </div>
      ) : null}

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
              onSaved={(instructors, revision) => applyInstructors(row, instructors, revision)}
              onRefreshed={(instructors, revision) => applyInstructors(row, instructors, revision)}
            />
          ) : undefined}
        />
      </div>
    </>
  );
}
