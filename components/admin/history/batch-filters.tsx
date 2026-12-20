"use client";

import { useState, type FormEvent } from "react";
import { Filter, LoaderCircle, Search, X } from "lucide-react";

import { inputClass, labelClass } from "@/components/admin/form-styles";
import { buttonVariants } from "@/components/ui/button";
import { adminExperienceLabel, experiencesInBase } from "@/lib/admin/base-filter";
import { HISTORY_PERIOD_PARAMS, type HistoryInstructorOption, type HistoryPeriod } from "@/lib/admin/session-history";
import { SESSION_HISTORY_BATCH_PATH, batchHref, type BatchFilters } from "@/lib/admin/session-history-batch";
import { SESSION_HISTORY_RECOVERY_PATH, recoveryHref, type RecoveryFilters } from "@/lib/admin/session-history-recovery";
import type { AdminBase, AdminExperience } from "@/lib/admin/types";

const PERIODS: [HistoryPeriod, string][] = [
  ["ALL", "Todo o histórico"],
  ["LAST_30", "Últimos 30 dias"],
  ["MONTH", "Mês"],
  ["CUSTOM", "Período personalizado"],
];

/** Filtros dos lotes (período, base e experiência; instrutor só na recuperação). O grupo é escolhido nos cartões. Navegação de documento, como no resto do histórico. */
export function BatchFiltersForm({ target, bases, experiences, currentMonth }: {
  target: { kind: "outcome"; filters: BatchFilters } | { kind: "recovery"; filters: RecoveryFilters; instructors: HistoryInstructorOption[] };
  bases: AdminBase[];
  experiences: AdminExperience[];
  currentMonth: string;
}) {
  const { filters } = target;
  const [draft, setDraft] = useState({ ...filters.history, month: filters.history.month || currentMonth });
  const [pending, setPending] = useState(false);
  const set = (patch: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...patch }));
  const experienceOptions = experiencesInBase(experiences, draft.base);

  const apply = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    window.location.assign(target.kind === "recovery"
      ? recoveryHref({ group: target.filters.group, history: draft })
      : batchHref({ group: target.filters.group, history: draft }));
  };

  return (
    <form onSubmit={apply} autoComplete="off" className="mt-8 rounded-3xl border border-ink/10 bg-white p-5 sm:p-6" aria-label={target.kind === "recovery" ? "Filtros da recuperação de instrutores" : "Filtros da validação em lote"} aria-busy={pending}>
      <div className="flex items-center gap-2"><Filter className="size-4 text-lake" aria-hidden /><h2 className="text-sm font-semibold">Filtros</h2></div>
      <div className="mt-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <label>
          <span className={labelClass}>Período</span>
          <select value={draft.period} onChange={(event) => set({ period: event.target.value as HistoryPeriod })} className={inputClass}>
            {PERIODS.filter(([value]) => Object.values(HISTORY_PERIOD_PARAMS).includes(value)).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        {draft.period === "MONTH" ? (
          <label>
            <span className={labelClass}>Mês</span>
            <input type="month" value={draft.month} onChange={(event) => set({ month: event.target.value })} required className={inputClass} />
          </label>
        ) : null}
        {draft.period === "CUSTOM" ? (
          <>
            <label>
              <span className={labelClass}>De</span>
              <input type="date" value={draft.from} max={draft.to || undefined} onChange={(event) => set({ from: event.target.value })} required={!draft.to} className={inputClass} />
            </label>
            <label>
              <span className={labelClass}>Até</span>
              <input type="date" value={draft.to} min={draft.from || undefined} onChange={(event) => set({ to: event.target.value })} className={inputClass} />
            </label>
          </>
        ) : null}
        <label>
          <span className={labelClass}>Base</span>
          <select
            value={draft.base}
            onChange={(event) => set({
              base: event.target.value,
              experienceId: experiencesInBase(experiences, event.target.value).some((item) => item.id === draft.experienceId) ? draft.experienceId : "",
            })}
            className={inputClass}
          >
            <option value="">Todas as bases</option>
            {bases.map((base) => <option key={base.slug} value={base.slug}>{base.name}</option>)}
          </select>
        </label>
        <label>
          <span className={labelClass}>Experiência</span>
          <select value={draft.experienceId} onChange={(event) => set({ experienceId: event.target.value })} className={inputClass}>
            <option value="">Todas</option>
            {experienceOptions.map((experience) => <option key={experience.id} value={experience.id}>{adminExperienceLabel(experience)}</option>)}
          </select>
        </label>
        {target.kind === "recovery" ? (
          <label>
            <span className={labelClass}>Instrutor</span>
            <select value={draft.instructorId} onChange={(event) => set({ instructorId: event.target.value })} className={inputClass}>
              <option value="">Todos</option>
              {target.instructors.map((item) => <option key={item.userId} value={item.userId}>{item.displayName}{item.role === "ADMIN" ? " (administrador)" : ""}{item.isActive ? "" : " (desativado)"}</option>)}
            </select>
          </label>
        ) : null}
      </div>
      <div className="mt-5 flex flex-wrap items-center justify-end gap-3">
        {pending ? <span className="mr-auto inline-flex items-center gap-2 text-sm text-ink/55" role="status"><LoaderCircle className="size-4 animate-spin" aria-hidden /> Carregando…</span> : null}
        <a href={target.kind === "recovery" ? SESSION_HISTORY_RECOVERY_PATH : SESSION_HISTORY_BATCH_PATH} className={buttonVariants({ variant: "ghost", size: "sm" })}><X className="size-4" aria-hidden /> Limpar filtros</a>
        <button type="submit" disabled={pending} className={buttonVariants({ size: "sm" })}><Search className="size-4" aria-hidden /> Aplicar filtros</button>
      </div>
    </form>
  );
}
