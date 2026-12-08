import { CalendarCheck2, Gauge, UsersRound } from "lucide-react";
import type { ReactNode } from "react";

import { formatHistoryPercent, type HistoryIndicators as Indicators } from "@/lib/admin/session-history";

function Stat({ label, value, hint, emphasis = false }: { label: string; value: ReactNode; hint?: string; emphasis?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink/55">{label}</dt>
      <dd className={emphasis ? "mt-1 text-2xl font-semibold tracking-[-0.03em] text-ink" : "mt-1 text-base font-semibold text-ink"}>{value}</dd>
      {hint ? <dd className="mt-0.5 text-xs leading-5 text-ink/45">{hint}</dd> : null}
    </div>
  );
}

function Group({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-3xl border border-ink/10 bg-white p-5 sm:p-6" aria-label={title}>
      <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">{icon}{title}</h2>
      <dl className="mt-4 grid grid-cols-2 gap-x-5 gap-y-4">{children}</dl>
    </section>
  );
}

const number = (value: number) => value.toLocaleString("pt-BR");

/**
 * Indicadores do recorte filtrado inteiro (KPIs do banco), não só da página.
 * Percentual sem base para calcular aparece como "—", nunca como 0%.
 */
export function HistoryIndicators({ indicators, scopeAll }: { indicators: Indicators; scopeAll: boolean }) {
  const i = indicators;
  const extra = [
    i.cancelled ? `${number(i.cancelled)} cancelada${i.cancelled === 1 ? "" : "s"}` : "",
    scopeAll && i.inProgress ? `${number(i.inProgress)} em andamento` : "",
    scopeAll && i.scheduled ? `${number(i.scheduled)} agendada${i.scheduled === 1 ? "" : "s"}` : "",
  ].filter(Boolean).join(" · ");
  return (
    <div className="mt-6 grid gap-4 xl:grid-cols-3">
      <Group title="Turmas" icon={<CalendarCheck2 className="size-4 text-lake" aria-hidden />}>
        <Stat label="Encerradas" value={number(i.ended)} emphasis hint={extra || undefined} />
        <Stat label="Sem instrutor" value={number(i.withoutInstructor)} emphasis hint="no recorte inteiro" />
        <Stat label="Realizadas" value={number(i.held)} />
        <Stat label="Não realizadas" value={number(i.notHeld)} />
        <Stat
          label="Aguardando validação"
          value={number(i.pendingValidation)}
          hint={`${number(i.pendingWithPresence)} com presença registrada · ${number(i.pendingWithoutPresence)} sem presença positiva registrada`}
        />
      </Group>

      <Group title="Participantes" icon={<UsersRound className="size-4 text-lake" aria-hidden />}>
        <Stat label="Confirmados" value={number(i.confirmedParticipants)} emphasis />
        <Stat label="Presentes verificados" value={number(i.presentParticipants)} emphasis />
        <Stat label="Ausências registradas" value={number(i.registeredAbsences)} hint="check-in feito com menos pessoas" />
        <Stat label="Sem informação de presença" value={number(i.participantsWithoutInfo)} hint="sem check-in registrado — não é ausência" />
      </Group>

      <Group title="Taxas" icon={<Gauge className="size-4 text-lake" aria-hidden />}>
        <Stat
          label="Ocupação"
          value={formatHistoryPercent(i.occupancyPercent)}
          emphasis
          hint={i.occupancyPercent === null ? "sem capacidade no recorte" : `confirmados ÷ ${number(i.capacity)} vagas somadas do recorte (inclui canceladas)`}
        />
        <Stat
          label="Comparecimento"
          value={formatHistoryPercent(i.attendancePercent)}
          emphasis
          hint={i.attendancePercent === null ? "nenhuma presença registrada no recorte" : `presentes ÷ ${number(i.knownPresence)} pessoas com presença registrada`}
        />
        <Stat
          label="Cobertura do check-in"
          value={formatHistoryPercent(i.presenceCoveragePercent)}
          hint={i.presenceCoveragePercent === null ? "sem confirmados no recorte" : "dos confirmados, quantos têm check-in registrado"}
        />
      </Group>
    </div>
  );
}
