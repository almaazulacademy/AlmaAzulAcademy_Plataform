"use client";

import { useState, type FormEvent } from "react";
import { Filter, LoaderCircle, Search, X } from "lucide-react";

import { inputClass, labelClass } from "@/components/admin/form-styles";
import { buttonVariants } from "@/components/ui/button";
import { INSTRUCTOR_REPORT_PATH, NO_INSTRUCTOR, REPORT_MAX_DAYS, REPORT_STATUS_OPTIONS, reportHref, type ReportFilters } from "@/lib/admin/instructor-report";
import { addDays } from "@/lib/admin/session-history";

/** Navegação de documento, como no resto do histórico: cada endereço é uma página completa. */
export function ReportFiltersForm({ filters, bases, types, instructors, currentMonth }: {
  filters: ReportFilters;
  bases: { slug: string; name: string }[];
  types: { key: string; label: string }[];
  instructors: { userId: string; displayName: string; isActive: boolean }[];
  currentMonth: string;
}) {
  const [draft, setDraft] = useState({ ...filters, month: filters.month || currentMonth });
  const [pending, setPending] = useState(false);
  const set = (patch: Partial<ReportFilters>) => setDraft((current) => ({ ...current, ...patch }));
  const apply = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    window.location.assign(reportHref(draft));
  };

  return (
    <form onSubmit={apply} autoComplete="off" className="mt-8 rounded-3xl border border-ink/10 bg-white p-5 sm:p-6" aria-label="Filtros do relatório" aria-busy={pending}>
      <div className="flex items-center gap-2"><Filter className="size-4 text-lake" aria-hidden /><h2 className="text-sm font-semibold">Filtros</h2></div>
      <div className="mt-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <label>
          <span className={labelClass}>Período</span>
          <select value={draft.period} onChange={(event) => set({ period: event.target.value as ReportFilters["period"] })} className={inputClass}>
            <option value="MONTH">Mês de referência</option>
            <option value="CUSTOM">Período personalizado</option>
          </select>
        </label>
        {draft.period === "MONTH" ? (
          <label>
            <span className={labelClass}>Mês</span>
            <input type="month" value={draft.month} onChange={(event) => set({ month: event.target.value })} required className={inputClass} />
          </label>
        ) : (
          <>
            <label>
              <span className={labelClass}>De</span>
              <input type="date" value={draft.from} max={draft.to || undefined} onChange={(event) => set({ from: event.target.value })} required className={inputClass} />
            </label>
            <label>
              <span className={labelClass}>Até</span>
              <input type="date" value={draft.to} min={draft.from || undefined} max={draft.from ? addDays(draft.from, REPORT_MAX_DAYS - 1) : undefined} onChange={(event) => set({ to: event.target.value })} required className={inputClass} />
            </label>
          </>
        )}
        <label>
          <span className={labelClass}>Instrutor</span>
          <select value={draft.instructorId} onChange={(event) => set({ instructorId: event.target.value })} className={inputClass}>
            <option value="">Todos</option>
            {instructors.map((item) => <option key={item.userId} value={item.userId}>{item.displayName}{item.isActive ? "" : " (desativado)"}</option>)}
            <option value={NO_INSTRUCTOR}>Sem instrutor vinculado</option>
          </select>
        </label>
        <label>
          <span className={labelClass}>Base</span>
          <select value={draft.base} onChange={(event) => set({ base: event.target.value })} className={inputClass}>
            <option value="">Todas as bases</option>
            {bases.map((base) => <option key={base.slug} value={base.slug}>{base.name}</option>)}
          </select>
        </label>
        <label>
          <span className={labelClass}>Tipo de experiência</span>
          <select value={draft.type} onChange={(event) => set({ type: event.target.value })} className={inputClass}>
            <option value="">Todos</option>
            {types.map((type) => <option key={type.key} value={type.key}>{type.label}</option>)}
          </select>
        </label>
        <label>
          <span className={labelClass}>Situação</span>
          <select value={draft.status} onChange={(event) => set({ status: event.target.value as ReportFilters["status"] })} className={inputClass}>
            <option value="">Todas</option>
            {REPORT_STATUS_OPTIONS.map((item) => <option key={item.value} value={item.status}>{item.label}</option>)}
          </select>
        </label>
      </div>
      <div className="mt-5 flex flex-wrap items-center justify-end gap-3">
        {pending ? <span className="mr-auto inline-flex items-center gap-2 text-sm text-ink/55" role="status"><LoaderCircle className="size-4 animate-spin" aria-hidden /> Carregando…</span> : null}
        <a href={INSTRUCTOR_REPORT_PATH} className={buttonVariants({ variant: "ghost", size: "sm" })}><X className="size-4" aria-hidden /> Limpar filtros</a>
        <button type="submit" disabled={pending} className={buttonVariants({ size: "sm" })}><Search className="size-4" aria-hidden /> Aplicar filtros</button>
      </div>
    </form>
  );
}
