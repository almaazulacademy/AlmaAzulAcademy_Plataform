import { ArrowLeft, BarChart3, CalendarCheck2, CheckCircle2, ChevronLeft, ChevronRight, CircleAlert, Clock3, Download, ListChecks, MapPin, UsersRound, Waves } from "lucide-react";
import type { ReactNode } from "react";

import { AdminEmptyState } from "@/components/admin/states";
import { buttonVariants } from "@/components/ui/button";
import {
  NO_INSTRUCTOR,
  REPORT_PAGE_SIZE,
  REPORT_STATUS_LABELS,
  filterActivities,
  formatMinutes,
  monthLabel,
  reportByBase,
  reportByInstructor,
  reportByType,
  reportDay,
  reportExportHref,
  reportHref,
  reportPartners,
  reportPeriodLabel,
  reportPeriodStatus,
  reportRange,
  reportTime,
  reportTotals,
  shiftMonth,
  type PeriodStatus,
  type ReportActivity,
  type ReportData,
  type ReportFilters,
  type ReportOptions,
  type ReportSlice,
  type ReportStatus,
  type ReportTotals,
} from "@/lib/admin/instructor-report";
import { NOT_HELD_REASON_LABELS } from "@/lib/admin/session-history";
import { historyDetailHref } from "@/lib/admin/session-history-detail";

const number = (value: number) => value.toLocaleString("pt-BR");
const plural = (value: number, one: string, many: string) => `${number(value)} ${value === 1 ? one : many}`;

function Panel({ title, icon, hint, children }: { title: string; icon: ReactNode; hint?: string; children: ReactNode }) {
  return (
    <section className="min-w-0 rounded-3xl border border-ink/10 bg-white p-5 sm:p-6" aria-label={title}>
      <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">{icon}{title}</h2>
      {hint ? <p className="mt-1 text-xs leading-5 text-ink/55">{hint}</p> : null}
      <div className="mt-4">{children}</div>
    </section>
  );
}

function Stat({ label, value, hint, href, emphasis = false }: { label: string; value: string; hint?: string; href?: string; emphasis?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink/60">{label}</dt>
      <dd className={emphasis ? "mt-1 text-2xl font-semibold tracking-[-0.03em] text-ink" : "mt-1 text-base font-semibold text-ink"}>{value}</dd>
      {hint ? <dd className="mt-0.5 text-xs leading-5 text-ink/55">{hint}</dd> : null}
      {href ? <dd className="mt-1"><a href={href} className="text-xs font-semibold text-lake underline-offset-4 hover:underline">Ver lista</a></dd> : null}
    </div>
  );
}

/** Uma só grandeza (experiências realizadas), uma só cor; o valor vem escrito em cada barra. */
function Bars({ slices, href }: { slices: ReportSlice[]; href?: (key: string) => string }) {
  if (slices.length === 0) return <p className="text-sm text-ink/55">Nenhuma experiência realizada neste recorte.</p>;
  const max = Math.max(...slices.map((item) => item.held));
  return (
    <ul className="space-y-3">
      {slices.map((item) => (
        <li key={item.key}>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            {href ? <a href={href(item.key)} className="min-w-0 break-words font-medium text-ink underline-offset-4 hover:underline">{item.label}</a> : <span className="min-w-0 break-words text-ink">{item.label}</span>}
            <span className="shrink-0 font-semibold tabular-nums text-ink">{number(item.held)}</span>
          </div>
          <div className="mt-1.5 h-2.5 rounded-r bg-mist" aria-hidden><div className="h-full rounded-r bg-lake" style={{ width: `${(item.held / max) * 100}%` }} /></div>
        </li>
      ))}
    </ul>
  );
}

function PeriodNotice({ status, filters, filtered }: { status: PeriodStatus; filters: ReportFilters; filtered: boolean }) {
  const clean = { ...filters, base: "", type: "", instructorId: "", status: "" as const };
  if (status.complete) {
    return (
      <p className="mt-6 flex items-start gap-2 rounded-2xl border border-lake/25 bg-lake/5 p-4 text-sm leading-6 text-ink" role="status" data-report-status="complete">
        <CheckCircle2 className="mt-1 size-4 shrink-0 text-lake" aria-hidden />
        <span><strong className="font-semibold">Sem pendências no site.</strong> Todas as experiências do período foram validadas, e as realizadas têm instrutor. Aulas regulares não fazem parte deste relatório.</span>
      </p>
    );
  }
  return (
    <div className="mt-6 flex items-start gap-2 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-950" role="status" data-report-status="partial">
      <CircleAlert className="mt-1 size-4 shrink-0" aria-hidden />
      <div>
        <p><strong className="font-semibold">Relatório parcial.</strong> Não use como fechamento definitivo.{filtered ? " As pendências abaixo são do período inteiro, sem os filtros." : ""}</p>
        <ul className="mt-1 list-disc pl-5">
          {status.inProgress ? <li>O período ainda não terminou.</li> : null}
          {status.truncated ? <li>O período tem experiências demais e nem todas foram lidas. Escolha um período menor.</li> : null}
          {status.pending ? <li><a className="font-semibold underline underline-offset-4" href={reportHref(clean, { status: "PENDING" })}>{plural(status.pending, "experiência a validar", "experiências a validar")}</a>, {number(status.pendingWithBookings)} com reserva confirmada.</li> : null}
          {status.heldWithoutInstructor ? <li><a className="font-semibold underline underline-offset-4" href={reportHref(clean, { status: "HELD", instructorId: NO_INSTRUCTOR })}>{plural(status.heldWithoutInstructor, "experiência realizada sem instrutor", "experiências realizadas sem instrutor")}</a>.</li> : null}
        </ul>
      </div>
    </div>
  );
}

function Indicators({ totals, filters, individual }: { totals: ReportTotals; filters: ReportFilters; individual: boolean }) {
  return (
    <div className="mt-6 grid gap-4 xl:grid-cols-3">
      <Panel title="Experiências realizadas" icon={<CalendarCheck2 className="size-4 text-lake" aria-hidden />} hint="Só as validadas como realizadas.">
        <dl className="grid grid-cols-2 gap-x-5 gap-y-4">
          <Stat label="Realizadas" value={number(totals.held)} emphasis />
          <Stat label="Total de horas" value={formatMinutes(totals.minutes)} emphasis hint="pela duração cadastrada" />
          <Stat label="Em conjunto" value={number(totals.shared)} hint="com mais de um instrutor" />
          {individual ? null : <Stat label="Sem instrutor" value={number(totals.heldWithoutInstructor)} href={totals.heldWithoutInstructor ? reportHref(filters, { status: "HELD", instructorId: NO_INSTRUCTOR }) : undefined} />}
        </dl>
      </Panel>
      <Panel title="Participantes das realizadas" icon={<UsersRound className="size-4 text-lake" aria-hidden />} hint="Números da fotografia de cada validação.">
        <dl className="grid grid-cols-2 gap-x-5 gap-y-4">
          <Stat label="Confirmados" value={number(totals.confirmed)} emphasis />
          <Stat label="Presentes" value={number(totals.present)} emphasis hint="com check-in" />
          <Stat label="Ausências registradas" value={number(totals.absent)} />
          <Stat label="Sem informação" value={number(totals.noInfo)} hint="não contam como presentes" />
        </dl>
      </Panel>
      <Panel title="Fora dos totais" icon={<ListChecks className="size-4 text-lake" aria-hidden />} hint="Não entram em realizadas, horas ou participantes.">
        <dl className="grid grid-cols-2 gap-x-5 gap-y-4">
          <Stat label="A validar" value={number(totals.pending)} emphasis hint={`${number(totals.pendingWithBookings)} com reserva`} href={totals.pending ? reportHref(filters, { status: "PENDING" }) : undefined} />
          <Stat label="Não realizadas" value={number(totals.notHeld)} emphasis href={totals.notHeld ? reportHref(filters, { status: "NOT_HELD" }) : undefined} />
          {totals.cancelled ? <Stat label="Canceladas sem validação" value={number(totals.cancelled)} /> : null}
          {totals.changed ? <Stat label="Mudaram após a validação" value={number(totals.changed)} hint="vale a fotografia" /> : null}
        </dl>
      </Panel>
    </div>
  );
}

function InstructorTable({ activities, filters }: { activities: ReportActivity[]; filters: ReportFilters }) {
  const people = reportByInstructor(activities);
  if (people.length === 0) return <p className="text-sm text-ink/55">Nenhum instrutor vinculado neste recorte.</p>;
  const columns: [string, (t: ReportTotals) => string][] = [
    ["Realizadas", (t) => number(t.held)],
    ["Em conjunto", (t) => number(t.shared)],
    ["Horas", (t) => formatMinutes(t.minutes)],
    ["Confirmados", (t) => number(t.confirmed)],
    ["Presentes", (t) => number(t.present)],
    ["A validar", (t) => number(t.pending)],
  ];
  return (
    <>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full text-left text-sm">
          <thead><tr className="border-b border-ink/10 text-xs text-ink/60"><th scope="col" className="py-2 pr-3 font-medium">Instrutor</th>{columns.map(([label]) => <th key={label} scope="col" className="px-3 py-2 text-right font-medium">{label}</th>)}</tr></thead>
          <tbody>
            {people.map((person) => (
              <tr key={person.userId} className="border-b border-ink/5 last:border-0" data-report-person={person.userId}>
                <th scope="row" className="py-3 pr-3 font-semibold"><a href={reportHref(filters, { instructorId: person.userId })} className="text-lake underline-offset-4 hover:underline">{person.name}</a></th>
                {columns.map(([label, value]) => <td key={label} className="px-3 py-3 text-right tabular-nums">{value(person.totals)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="divide-y divide-ink/10 md:hidden">
        {people.map((person) => (
          <li key={person.userId} className="py-4 first:pt-0 last:pb-0">
            <a href={reportHref(filters, { instructorId: person.userId })} className="font-semibold text-lake underline-offset-4 hover:underline">{person.name}</a>
            <dl className="mt-2 grid grid-cols-3 gap-3">{columns.map(([label, value]) => <div key={label}><dt className="text-xs text-ink/60">{label}</dt><dd className="mt-0.5 text-sm font-semibold tabular-nums">{value(person.totals)}</dd></div>)}</dl>
          </li>
        ))}
      </ul>
      <p className="mt-4 text-xs leading-5 text-ink/55">Uma experiência em conjunto aparece inteira na linha de cada instrutor. Por isso, a soma das linhas pode passar do total geral.</p>
    </>
  );
}

const STATUS_STYLE: Record<ReportStatus, string> = {
  HELD: "border-lake/25 bg-lake/10 text-forest",
  NOT_HELD: "border-ink/15 bg-ink/5 text-ink/75",
  PENDING: "border-amber-200 bg-amber-50 text-amber-900",
  CANCELLED: "border-ink/15 bg-white text-ink/65",
};

function ActivityItem({ item, personId, returnPath }: { item: ReportActivity; personId: string; returnPath: string }) {
  const others = personId ? item.instructors.filter((entry) => entry.userId !== personId) : item.instructors;
  const names = others.map((entry) => entry.name).join(", ");
  const n = item.numbers;
  return (
    <li className="grid gap-3 rounded-3xl border border-ink/10 bg-white p-5 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)_11rem] md:items-start" data-report-activity={item.status}>
      <div className="min-w-0">
        <p className="text-sm text-ink/60">{reportDay(item.startsAt)} · {reportTime(item.startsAt)} · {formatMinutes(item.minutes)}</p>
        <p className="mt-1 font-semibold text-ink">{item.typeLabel}</p>
        <p className="mt-1 flex items-start gap-1.5 text-sm text-ink/60"><MapPin className="mt-0.5 size-3.5 shrink-0 text-lake" aria-hidden />{item.baseLabel}</p>
      </div>
      <div className="min-w-0 text-sm">
        <p className="text-xs text-ink/60">{personId ? "Com" : "Instrutores"}</p>
        <p className={names || personId ? "mt-0.5 font-medium text-ink" : "mt-0.5 font-medium text-amber-900"}>{names || (personId ? "Sem outros instrutores" : "Sem instrutor")}</p>
      </div>
      <div className="text-sm">
        <p className="text-xs text-ink/60">Participantes{item.status === "PENDING" || item.status === "CANCELLED" ? " (dados atuais)" : ""}</p>
        <p className="mt-0.5 text-ink"><strong className="font-semibold">{plural(n.confirmed, "confirmado", "confirmados")}</strong> · {plural(n.present, "presente", "presentes")}</p>
        {n.noInfo ? <p className="text-xs text-ink/60">{number(n.noInfo)} sem informação de presença</p> : null}
        {item.currentNumbers ? <p className="mt-1 text-xs text-amber-900">Mudou após a validação. Hoje: {plural(item.currentNumbers.confirmed, "confirmado", "confirmados")}, {plural(item.currentNumbers.present, "presente", "presentes")}.</p> : null}
      </div>
      <div className="flex items-center gap-3 md:flex-col md:items-end">
        <span className={`inline-flex rounded-full border px-3 py-1 text-xs font-semibold ${STATUS_STYLE[item.status]}`}>{REPORT_STATUS_LABELS[item.status]}{item.notHeldReason ? `: ${(NOT_HELD_REASON_LABELS[item.notHeldReason] ?? "outro motivo").toLowerCase()}` : ""}</span>
        <a href={historyDetailHref(item.id, returnPath)} className="text-sm font-semibold text-lake underline-offset-4 hover:underline" aria-label={`Abrir ${item.typeLabel} de ${reportDay(item.startsAt)}, ${reportTime(item.startsAt)}`}>Abrir</a>
      </div>
    </li>
  );
}

/** O relatório pronto para mostrar. Sem estado e sem escrita: tudo são links. */
export function ReportView({ data, filters, options, now }: { data: ReportData; filters: ReportFilters; options: ReportOptions; now: Date }) {
  const items = filterActivities(data.activities, filters, options);
  const totals = reportTotals(items);
  const status = reportPeriodStatus(data.activities, reportRange(filters), data.truncated, now);
  const person = options.instructors.find((entry) => entry.userId === filters.instructorId) ?? null;
  const personId = person?.userId ?? "";
  const pages = Math.max(1, Math.ceil(items.length / REPORT_PAGE_SIZE));
  const page = Math.min(filters.page, pages);
  const current = reportHref(filters, { page });
  const filtered = Boolean(filters.base || filters.type || filters.instructorId || filters.status);

  return (
    <div>
      <div className="mt-8 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          {person ? <a href={reportHref(filters, { instructorId: "" })} className="mb-2 inline-flex items-center gap-2 text-sm font-semibold text-lake hover:underline"><ArrowLeft className="size-4" aria-hidden /> Todos os instrutores</a> : null}
          <h2 className="break-words text-2xl font-semibold tracking-[-0.03em] text-ink first-letter:uppercase">{person ? `${person.displayName}, ${reportPeriodLabel(filters)}` : reportPeriodLabel(filters)}</h2>
          {filters.period === "MONTH" ? (
            <nav className="mt-2 flex flex-wrap gap-4 text-sm font-semibold text-lake" aria-label="Trocar o mês">
              <a href={reportHref(filters, { month: shiftMonth(filters.month, -1) })} className="inline-flex items-center gap-1 hover:underline"><ChevronLeft className="size-4" aria-hidden /> {monthLabel(shiftMonth(filters.month, -1))}</a>
              <a href={reportHref(filters, { month: shiftMonth(filters.month, 1) })} className="inline-flex items-center gap-1 hover:underline">{monthLabel(shiftMonth(filters.month, 1))} <ChevronRight className="size-4" aria-hidden /></a>
            </nav>
          ) : null}
        </div>
        {data.truncated ? null : (
          <div className="flex flex-wrap gap-2" aria-label="Exportar em CSV" role="group">
            {person
              ? <a href={reportExportHref(filters, "individual")} className={buttonVariants({ variant: "outline", size: "sm" })}><Download className="size-4" aria-hidden /> CSV individual</a>
              : <a href={reportExportHref(filters, "consolidado")} className={buttonVariants({ variant: "outline", size: "sm" })}><Download className="size-4" aria-hidden /> CSV consolidado</a>}
            <a href={reportExportHref(filters, "detalhado")} className={buttonVariants({ variant: "outline", size: "sm" })}><Download className="size-4" aria-hidden /> CSV detalhado</a>
          </div>
        )}
      </div>

      <PeriodNotice status={status} filters={filters} filtered={filtered} />
      <Indicators totals={totals} filters={filters} individual={Boolean(person)} />

      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        {person
          ? <Panel title="Em conjunto com" icon={<UsersRound className="size-4 text-lake" aria-hidden />} hint="Experiências realizadas com outros instrutores."><Bars slices={reportPartners(items, personId)} href={(key) => reportHref(filters, { instructorId: key })} /></Panel>
          : <Panel title="Realizadas por instrutor" icon={<BarChart3 className="size-4 text-lake" aria-hidden />}><Bars slices={reportByInstructor(items).filter((entry) => entry.totals.held > 0).map((entry) => ({ key: entry.userId, label: entry.name, held: entry.totals.held }))} href={(key) => reportHref(filters, { instructorId: key })} /></Panel>}
        <Panel title="Realizadas por tipo" icon={<Waves className="size-4 text-lake" aria-hidden />}><Bars slices={reportByType(items)} /></Panel>
        <Panel title="Realizadas por base" icon={<MapPin className="size-4 text-lake" aria-hidden />}><Bars slices={reportByBase(items)} /></Panel>
      </div>

      {person || filters.instructorId === NO_INSTRUCTOR ? null : <div className="mt-4"><Panel title="Instrutores" icon={<UsersRound className="size-4 text-lake" aria-hidden />} hint="Abra um nome para ver o relatório individual."><InstructorTable activities={items} filters={filters} /></Panel></div>}

      <h2 className="mt-10 flex items-center gap-2 text-lg font-semibold text-ink"><Clock3 className="size-5 text-lake" aria-hidden /> {plural(items.length, "experiência", "experiências")}</h2>
      {items.length === 0
        ? <div className="mt-4"><AdminEmptyState title="Nenhuma experiência neste recorte" description="Escolha outro mês ou ajuste os filtros." /></div>
        : <ul className="mt-4 space-y-3">{items.slice((page - 1) * REPORT_PAGE_SIZE, page * REPORT_PAGE_SIZE).map((item) => <ActivityItem key={item.id} item={item} personId={personId} returnPath={current} />)}</ul>}
      {pages > 1 ? (
        <nav className="mt-6 flex items-center justify-between gap-3" aria-label="Paginação do relatório">
          {page > 1 ? <a href={reportHref(filters, { page: page - 1 })} rel="prev" className={buttonVariants({ variant: "outline", size: "sm" })}><ChevronLeft className="size-4" aria-hidden /> Anterior</a> : <span />}
          <p className="text-center text-sm text-ink/60">Página {page} de {pages}</p>
          {page < pages ? <a href={reportHref(filters, { page: page + 1 })} rel="next" className={buttonVariants({ variant: "outline", size: "sm" })}>Próxima <ChevronRight className="size-4" aria-hidden /></a> : <span />}
        </nav>
      ) : null}
    </div>
  );
}
