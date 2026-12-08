import Link from "next/link";
import { Filter, Search, X } from "lucide-react";

import { HistoryPeriodFields } from "@/components/admin/history/history-period-fields";
import { inputClass, labelClass } from "@/components/admin/form-styles";
import { buttonVariants } from "@/components/ui/button";
import { adminExperienceLabel, experiencesInBase } from "@/lib/admin/base-filter";
import {
  HISTORY_PAGE_SIZES,
  HISTORY_PERIOD_PARAMS,
  HISTORY_SITUATION_LABELS,
  HISTORY_SITUATION_PARAMS,
  SESSION_HISTORY_PATH,
  historyHasFilters,
  type HistoryFilters as Filters,
  type HistoryInstructorOption,
} from "@/lib/admin/session-history";
import type { AdminBase, AdminExperience } from "@/lib/admin/types";

const PERIOD_PARAM = Object.fromEntries(Object.entries(HISTORY_PERIOD_PARAMS).map(([param, period]) => [period, param])) as Record<Filters["period"], "30dias" | "mes" | "personalizado" | "tudo">;
const SITUATION_PARAM = Object.fromEntries(Object.entries(HISTORY_SITUATION_PARAMS).map(([param, situation]) => [situation, param]));

/**
 * Filtros do Histórico. Formulário GET: os filtros ficam na URL (voltar,
 * avançar e atualizar preservam a seleção) e aplicar volta à primeira página.
 * Só ids e códigos na URL — nenhum dado pessoal.
 */
export function HistoryFilters({ filters, bases, experiences, instructors, currentMonth }: {
  filters: Filters;
  bases: AdminBase[];
  experiences: AdminExperience[];
  /** null = a lista não pôde ser lida; o filtro aparece desabilitado. */
  instructors: HistoryInstructorOption[] | null;
  currentMonth: string;
}) {
  const hasFilters = historyHasFilters(filters);
  return (
    <form method="get" action={SESSION_HISTORY_PATH} className="mt-8 rounded-3xl border border-ink/10 bg-white p-5 sm:p-6" aria-label="Filtros do histórico">
      <div className="flex items-center gap-2"><Filter className="size-4 text-lake" aria-hidden /><h2 className="text-sm font-semibold">Filtros</h2></div>
      <div className="mt-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <HistoryPeriodFields period={PERIOD_PARAM[filters.period]} month={filters.month} from={filters.from} to={filters.to} currentMonth={currentMonth} />
        <label>
          <span className={labelClass}>Turmas</span>
          <select name="escopo" defaultValue={filters.scope === "ALL" ? "todas" : "encerradas"} className={inputClass}>
            <option value="encerradas">Só encerradas</option>
            <option value="todas">Todas (inclui agendadas e em andamento)</option>
          </select>
        </label>
        <label>
          <span className={labelClass}>Base</span>
          <select name="base" defaultValue={filters.base} className={inputClass}>
            <option value="">Todas as bases</option>
            {bases.map((base) => <option key={base.slug} value={base.slug}>{base.name}</option>)}
          </select>
        </label>
        <label>
          <span className={labelClass}>Experiência</span>
          <select name="experiencia" defaultValue={filters.experienceId} className={inputClass}>
            <option value="">Todas</option>
            {experiencesInBase(experiences, filters.base).map((experience) => <option key={experience.id} value={experience.id}>{adminExperienceLabel(experience)}</option>)}
          </select>
        </label>
        <label>
          <span className={labelClass}>Instrutor</span>
          <select name="instrutor" defaultValue={filters.instructorId} className={inputClass} disabled={!instructors} aria-describedby={instructors ? undefined : "historico-instrutor-indisponivel"}>
            <option value="">Todos</option>
            {(instructors ?? []).map((person) => <option key={person.userId} value={person.userId}>{person.displayName}{person.isActive ? "" : " (desativado)"}</option>)}
          </select>
          {instructors ? null : <span id="historico-instrutor-indisponivel" className="mt-1.5 block text-xs text-ink/50">Lista de instrutores indisponível agora.</span>}
        </label>
        <label>
          <span className={labelClass}>Situação</span>
          <select name="situacao" defaultValue={filters.situation ? SITUATION_PARAM[filters.situation] : ""} className={inputClass}>
            <option value="">Todas</option>
            {Object.entries(HISTORY_SITUATION_PARAMS).map(([param, situation]) => <option key={param} value={param}>{HISTORY_SITUATION_LABELS[situation]}</option>)}
          </select>
        </label>
        <label>
          <span className={labelClass}>Por página</span>
          <select name="por-pagina" defaultValue={String(filters.pageSize)} className={inputClass}>
            {HISTORY_PAGE_SIZES.map((size) => <option key={size} value={size}>{size} turmas</option>)}
          </select>
        </label>
        <label className="flex items-center gap-3 self-end rounded-2xl border border-ink/10 px-4 py-3 text-sm font-medium text-ink/80 sm:col-span-2 xl:col-span-1">
          <input type="checkbox" name="sem-instrutor" value="1" defaultChecked={filters.withoutInstructor} className="size-4 accent-lake" />
          Só turmas sem instrutor
        </label>
      </div>
      <div className="mt-5 flex flex-wrap justify-end gap-3">
        {hasFilters ? <Link href={SESSION_HISTORY_PATH} className={buttonVariants({ variant: "ghost", size: "sm" })}><X className="size-4" aria-hidden /> Limpar filtros</Link> : null}
        <button type="submit" className={buttonVariants({ size: "sm" })}><Search className="size-4" aria-hidden /> Aplicar filtros</button>
      </div>
    </form>
  );
}
