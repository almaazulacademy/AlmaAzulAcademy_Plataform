"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Filter, LoaderCircle, Search, X } from "lucide-react";

import { inputClass, labelClass } from "@/components/admin/form-styles";
import { buttonVariants } from "@/components/ui/button";
import { adminExperienceLabel, experiencesInBase } from "@/lib/admin/base-filter";
import {
  DEFAULT_HISTORY_FILTERS,
  HISTORY_PAGE_SIZES,
  HISTORY_PERIOD_PARAMS,
  HISTORY_SITUATION_LABELS,
  HISTORY_SITUATION_PARAMS,
  SESSION_HISTORY_PATH,
  historyDraftFromFilters,
  historyDraftHref,
  historyHasFilters,
  type HistoryFilterDraft,
  type HistoryFilters as Filters,
  type HistoryInstructorOption,
} from "@/lib/admin/session-history";
import type { AdminBase, AdminExperience } from "@/lib/admin/types";

/**
 * Filtros do Histórico.
 *
 * A fonte de verdade é a URL que o servidor validou: o formulário recebe os
 * filtros já lidos por `parseHistoryFilters` e a página o monta com
 * uma `key` com a URL (filtros e página), então toda URL nova (aplicar, limpar,
 * paginação, voltar e avançar) começa com o formulário dos valores dela.
 * Entre uma URL e outra, o que se edita fica num rascunho local (campos
 * controlados) e só vale depois de "Aplicar filtros".
 *
 * Aplicar abre a URL canônica (`historyDraftHref`, a mesma regra de
 * `historyHref`: sem parâmetro vazio, sem padrão e sempre na primeira página)
 * como navegação de documento — o motivo está na página. Sem JavaScript, o
 * formulário GET continua funcionando. Só ids e códigos na URL — nenhum dado
 * pessoal.
 *
 * O navegador pode devolver valores antigos aos campos sozinho: restauração de
 * formulário ao voltar para um documento recarregado, ou a página inteira
 * congelada no cache de voltar/avançar com um rascunho de antes. Por isso o
 * formulário é desenhado de novo, a partir dos filtros da URL, depois da
 * hidratação e a cada `pageshow` vindo desse cache — sem recarregar a página.
 */
export function HistoryFilters(props: HistoryFiltersProps) {
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    setGeneration((value) => value + 1);
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setGeneration((value) => value + 1);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);
  return <HistoryFiltersForm key={generation} {...props} />;
}

type HistoryFiltersProps = {
  filters: Filters;
  bases: AdminBase[];
  experiences: AdminExperience[];
  /** null = a lista não pôde ser lida; o filtro aparece desabilitado. */
  instructors: HistoryInstructorOption[] | null;
  currentMonth: string;
};

const DUPLICATE_SUBMIT_WINDOW_MS = 5_000;

function HistoryFiltersForm({ filters, bases, experiences, instructors, currentMonth }: HistoryFiltersProps) {
  const [pending, setPending] = useState(false);
  const applied = historyDraftFromFilters(filters, currentMonth);
  const [draft, setDraft] = useState<HistoryFilterDraft>(applied);
  const set = <K extends keyof HistoryFilterDraft>(key: K, value: HistoryFilterDraft[K]) => setDraft((current) => ({ ...current, [key]: value }));

  const experienceOptions = experiencesInBase(experiences, draft.base);
  const dirty = JSON.stringify(draft) !== JSON.stringify(applied);
  const showClear = historyHasFilters(filters) || dirty;

  // Último envio: o mesmo endereço pedido de novo enquanto a navegação está
  // pendente é ignorado (cliques repetidos cancelariam e reiniciariam a carga).
  // Filtros diferentes passam; e depois de alguns segundos também, para o caso
  // de a navegação ter sido interrompida (Esc, parar).
  const lastSubmit = useRef<{ href: string; at: number } | null>(null);
  const apply = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const href = historyDraftHref(draft);
    const last = lastSubmit.current;
    if (last && last.href === href && Date.now() - last.at < DUPLICATE_SUBMIT_WINDOW_MS) return;
    lastSubmit.current = { href, at: Date.now() };
    setPending(true);
    window.location.assign(href);
  };

  const changeBase = (base: string) => setDraft((current) => ({
    ...current,
    base,
    // A experiência escolhida some se não for da nova base.
    experienceId: experiencesInBase(experiences, base).some((experience) => experience.id === current.experienceId) ? current.experienceId : "",
  }));

  return (
    <form
      method="get"
      action={SESSION_HISTORY_PATH}
      onSubmit={apply}
      autoComplete="off"
      className="mt-8 rounded-3xl border border-ink/10 bg-white p-5 sm:p-6"
      aria-label="Filtros do histórico"
      aria-busy={pending}
    >
      <div className="flex items-center gap-2"><Filter className="size-4 text-lake" aria-hidden /><h2 className="text-sm font-semibold">Filtros</h2></div>
      <div className="mt-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <label>
          <span className={labelClass}>Período</span>
          <select name="periodo" value={draft.period} onChange={(event) => set("period", event.target.value as HistoryFilterDraft["period"])} className={inputClass}>
            {Object.keys(HISTORY_PERIOD_PARAMS).map((param) => <option key={param} value={param}>{PERIOD_LABELS[param]}</option>)}
          </select>
        </label>
        {draft.period === "mes" ? (
          <label>
            <span className={labelClass}>Mês</span>
            <input type="month" name="mes" value={draft.month} onChange={(event) => set("month", event.target.value)} required className={inputClass} />
          </label>
        ) : null}
        {draft.period === "personalizado" ? (
          <>
            <label>
              <span className={labelClass}>De</span>
              <input type="date" name="de" value={draft.from} max={draft.to || undefined} onChange={(event) => set("from", event.target.value)} className={inputClass} />
            </label>
            <label>
              <span className={labelClass}>Até</span>
              <input type="date" name="ate" value={draft.to} min={draft.from || undefined} onChange={(event) => set("to", event.target.value)} className={inputClass} />
            </label>
          </>
        ) : null}
        <label>
          <span className={labelClass}>Turmas</span>
          <select name="escopo" value={draft.scope} onChange={(event) => set("scope", event.target.value as HistoryFilterDraft["scope"])} className={inputClass}>
            <option value="encerradas">Só encerradas</option>
            <option value="todas">Todas (inclui agendadas e em andamento)</option>
          </select>
        </label>
        <label>
          <span className={labelClass}>Base</span>
          <select name="base" value={draft.base} onChange={(event) => changeBase(event.target.value)} className={inputClass}>
            <option value="">Todas as bases</option>
            {bases.map((base) => <option key={base.slug} value={base.slug}>{base.name}</option>)}
          </select>
        </label>
        <label>
          <span className={labelClass}>Experiência</span>
          <select name="experiencia" value={draft.experienceId} onChange={(event) => set("experienceId", event.target.value)} className={inputClass}>
            <option value="">Todas</option>
            {experienceOptions.map((experience) => <option key={experience.id} value={experience.id}>{adminExperienceLabel(experience)}</option>)}
          </select>
        </label>
        <label>
          <span className={labelClass}>Instrutor</span>
          <select name="instrutor" value={draft.instructorId} onChange={(event) => set("instructorId", event.target.value)} className={inputClass} disabled={!instructors} aria-describedby={instructors ? undefined : "historico-instrutor-indisponivel"}>
            <option value="">Todos</option>
            {(instructors ?? []).map((person) => <option key={person.userId} value={person.userId}>{person.displayName}{person.isActive ? "" : " (desativado)"}</option>)}
          </select>
          {instructors ? null : <span id="historico-instrutor-indisponivel" className="mt-1.5 block text-xs text-ink/50">Lista de instrutores indisponível agora.</span>}
        </label>
        <label>
          <span className={labelClass}>Situação</span>
          <select name="situacao" value={draft.situation} onChange={(event) => set("situation", event.target.value)} className={inputClass}>
            <option value="">Todas</option>
            {Object.entries(HISTORY_SITUATION_PARAMS).map(([param, situation]) => <option key={param} value={param}>{HISTORY_SITUATION_LABELS[situation]}</option>)}
          </select>
        </label>
        <label>
          <span className={labelClass}>Por página</span>
          <select name="por-pagina" value={draft.pageSize} onChange={(event) => set("pageSize", event.target.value)} className={inputClass}>
            {HISTORY_PAGE_SIZES.map((size) => <option key={size} value={size}>{size} turmas</option>)}
          </select>
        </label>
        <label className="flex items-center gap-3 self-end rounded-2xl border border-ink/10 px-4 py-3 text-sm font-medium text-ink/80 sm:col-span-2 xl:col-span-1">
          <input type="checkbox" name="sem-instrutor" value="1" checked={draft.withoutInstructor} onChange={(event) => set("withoutInstructor", event.target.checked)} className="size-4 accent-lake" />
          Só turmas sem instrutor
        </label>
      </div>
      <div className="mt-5 flex flex-wrap items-center justify-end gap-3">
        {pending ? <span className="mr-auto inline-flex items-center gap-2 text-sm text-ink/55" role="status"><LoaderCircle className="size-4 animate-spin" aria-hidden /> Carregando histórico…</span> : null}
        {showClear ? (
          <a
            href={SESSION_HISTORY_PATH}
            // O rascunho volta ao padrão na hora, inclusive quando a URL já é a padrão.
            onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              setDraft(historyDraftFromFilters({ ...DEFAULT_HISTORY_FILTERS }, currentMonth));
              setPending(true);
            }}
            className={buttonVariants({ variant: "ghost", size: "sm" })}
          >
            <X className="size-4" aria-hidden /> Limpar filtros
          </a>
        ) : null}
        <button type="submit" className={buttonVariants({ size: "sm" })}><Search className="size-4" aria-hidden /> Aplicar filtros</button>
      </div>
    </form>
  );
}

const PERIOD_LABELS: Record<string, string> = {
  "30dias": "Últimos 30 dias",
  mes: "Mês",
  personalizado: "Período personalizado",
  tudo: "Todo o histórico",
};
