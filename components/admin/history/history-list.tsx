import type { ReactNode } from "react";
import { AlertTriangle, ChevronRight, Clock3, MapPin, UserRound, UsersRound } from "lucide-react";

import { HISTORY_SITUATION_LABELS, NOT_HELD_REASON_LABELS, formatHistoryDuration, type HistoryRow, type HistorySituation } from "@/lib/admin/session-history";
import { formatSessionDate, formatSessionTime } from "@/lib/sessions/date-time";
import { cn } from "@/lib/utils";

const SITUATION_STYLES: Record<HistorySituation, string> = {
  HELD: "bg-emerald-50 text-emerald-800 ring-emerald-600/15",
  NOT_HELD: "bg-slate-100 text-slate-700 ring-slate-500/15",
  ENDED_WITH_PRESENCE: "bg-sky-50 text-sky-800 ring-sky-600/15",
  ENDED_PENDING: "bg-amber-50 text-amber-800 ring-amber-600/15",
  CANCELLED: "bg-red-50 text-red-800 ring-red-600/15",
  IN_PROGRESS: "bg-purple-50 text-purple-800 ring-purple-600/15",
  SCHEDULED: "bg-slate-50 text-slate-600 ring-slate-500/10",
};

const ROLE_LABELS = { LEAD: "responsável", ASSISTANT: "apoio" } as const;

function SituationBadge({ situation }: { situation: HistorySituation }) {
  return (
    <span className={cn("inline-flex items-center rounded-full px-2.5 py-1 text-xs font-semibold ring-1 ring-inset", SITUATION_STYLES[situation])}>
      {HISTORY_SITUATION_LABELS[situation]}
    </span>
  );
}

function Count({ label, value, muted = false }: { label: string; value: number; muted?: boolean }) {
  return (
    <div>
      <dt className="text-xs text-ink/45">{label}</dt>
      <dd className={cn("mt-1 text-sm font-semibold", muted && value === 0 ? "text-ink/35" : "text-ink")}>{value.toLocaleString("pt-BR")}</dd>
    </div>
  );
}

/**
 * Uma turma por cartão, mais recente primeiro (a ordem vem do banco). Nenhum
 * dado de cliente aparece — só contagens. Na F3, com as flags, cada cartão
 * ganha o editor rápido de instrutores (`instructorActions`) e o link para o
 * detalhe (`detailHref`, navegação por documento como o resto do histórico).
 */
export function HistoryList({ rows, instructorActions, detailHref }: {
  rows: HistoryRow[];
  instructorActions?: (row: HistoryRow) => ReactNode;
  detailHref?: (row: HistoryRow) => string;
}) {
  return (
    <ol className="space-y-4" aria-label="Turmas do histórico">
      {rows.map((row) => {
        const live = row.live;
        const reason = row.notHeldReason ? NOT_HELD_REASON_LABELS[row.notHeldReason] ?? row.notHeldReason : null;
        return (
          <li key={row.sessionId}>
            <article className="rounded-3xl border border-ink/10 bg-white p-5 sm:p-6" aria-labelledby={`historico-${row.sessionId}`}>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <p className="text-sm text-ink/55 first-letter:uppercase">
                    <time dateTime={row.startsAt}>{formatSessionDate(row.startsAt)}</time>
                    {" · "}
                    <span className="font-medium text-ink/75">{formatSessionTime(row.startsAt)}–{formatSessionTime(row.endsAt)}</span>
                  </p>
                  <h2 id={`historico-${row.sessionId}`} className="mt-1 text-lg font-semibold text-ink">
                    {detailHref ? <a href={detailHref(row)} className="hover:text-lake hover:underline">{row.experienceTitle}</a> : row.experienceTitle}
                  </h2>
                  <p className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-ink/55">
                    <span className="inline-flex items-center gap-1.5"><MapPin className="size-4 text-lake" aria-hidden />{row.baseName ?? "Sem base"}</span>
                    <span className="inline-flex items-center gap-1.5"><Clock3 className="size-4 text-lake" aria-hidden />{formatHistoryDuration(row.durationMinutes)}</span>
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                  <SituationBadge situation={row.situation} />
                  {row.dataChangedSinceValidation ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-800 ring-1 ring-inset ring-amber-600/20" title="Reservas ou presença mudaram depois da validação; os números abaixo são os atuais.">
                      <AlertTriangle className="size-3.5" aria-hidden />Mudou desde a validação
                    </span>
                  ) : null}
                </div>
              </div>

              {reason ? <p className="mt-3 text-sm text-ink/60"><span className="font-medium text-ink/75">Motivo:</span> {reason}</p> : null}
              {row.dataChangedSinceValidation ? (
                <p className="sr-only">Reservas ou presença mudaram depois da validação; os números abaixo são os atuais.</p>
              ) : null}

              <dl className="mt-4 grid grid-cols-3 items-end gap-x-4 gap-y-3 border-t border-ink/10 pt-4 sm:grid-cols-6">
                <Count label="Vagas" value={row.capacity} />
                <Count label="Confirmados" value={live.confirmedParticipants} />
                <Count label="Presentes" value={live.presentParticipants} />
                <Count label="Ausências" value={live.registeredAbsences} muted />
                <Count label="Sem informação" value={live.participantsWithoutInfo} muted />
                <Count label="Reservas" value={live.confirmedReservations} muted />
              </dl>

              <div className="mt-4 flex flex-wrap items-center gap-2 text-sm">
                <span className="inline-flex items-center gap-1.5 text-ink/55"><UsersRound className="size-4 text-lake" aria-hidden />Instrutores:</span>
                {row.instructors.length === 0 ? (
                  <span className="rounded-full bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-800 ring-1 ring-inset ring-amber-600/20">Sem instrutor</span>
                ) : (
                  <ul className="flex flex-wrap gap-2" aria-label="Instrutores da turma">
                    {row.instructors.map((person) => (
                      <li key={person.userId} className="inline-flex items-center gap-1.5 rounded-full bg-mist/60 px-2.5 py-1 text-xs font-medium text-ink/80">
                        <UserRound className="size-3.5" aria-hidden />
                        {person.displayName}
                        {person.role ? <span className="text-ink/45">· {ROLE_LABELS[person.role]}</span> : null}
                        {person.isActive ? null : <span className="text-ink/45">· desativado</span>}
                      </li>
                    ))}
                  </ul>
                )}
                {instructorActions ? instructorActions(row) : null}
                {detailHref ? (
                  <a href={detailHref(row)} className="ml-auto inline-flex items-center gap-1 text-xs font-semibold text-lake hover:underline" aria-label={`Ver detalhes — ${row.experienceTitle}`}>
                    Ver detalhes<ChevronRight className="size-3.5" aria-hidden />
                  </a>
                ) : null}
              </div>
            </article>
          </li>
        );
      })}
    </ol>
  );
}
