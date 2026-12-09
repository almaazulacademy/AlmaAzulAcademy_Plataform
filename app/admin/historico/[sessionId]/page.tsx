import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { AlertTriangle, ArrowLeft, Camera, Clock3, History as HistoryIcon, MapPin, NotebookPen, UserRound, UsersRound } from "lucide-react";

import { ContactActions } from "@/components/admin/history/contact-actions";
import { DetailInstructorEditor } from "@/components/admin/history/detail-instructor-editor";
import { NotesPanel } from "@/components/admin/history/notes-panel";
import { OutcomePanel } from "@/components/admin/history/outcome-panel";
import { AdminErrorState } from "@/components/admin/states";
import { requireAdmin } from "@/lib/admin/auth";
import { parseContactPhone } from "@/lib/admin/contact-phone";
import {
  HISTORY_SITUATION_LABELS,
  NOT_HELD_REASON_LABELS,
  canWriteSessionHistory,
  formatHistoryDuration,
  isSessionHistoryDetailEnabled,
  isSessionHistoryWriteEnabled,
} from "@/lib/admin/session-history";
import { fetchSessionHistoryDetail, type HistoryRpc } from "@/lib/admin/session-history-data";
import {
  PRESENCE_DESCRIPTIONS,
  activeInstructors,
  buildTimeline,
  hasSessionEnded,
  historyDetailLoadError,
  isHistorySessionId,
  presenceLabel,
  safeHistoryReturnPath,
  type DetailSnapshot,
  type HistoryDetail,
  type Presence,
} from "@/lib/admin/session-history-detail";
import { formatSessionDate, formatSessionDateTime, formatSessionTime } from "@/lib/sessions/date-time";
import { getSupabaseAdminClient } from "@/lib/supabase/server";
import { cn } from "@/lib/utils";

export const metadata = { title: "Detalhe da experiência — Histórico" };

// Nome e telefone de clientes: só por requisição, nunca em cache compartilhado.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const SESSION_STATUS_LABELS: Record<string, string> = { OPEN: "Aberta", CLOSED: "Fechada", CANCELLED: "Cancelada" };
const ROLE_LABELS = { LEAD: "responsável", ASSISTANT: "apoio" } as const;
const PRESENCE_STYLES: Record<Presence, string> = {
  FULL: "bg-emerald-50 text-emerald-800 ring-emerald-600/15",
  PARTIAL: "bg-sky-50 text-sky-800 ring-sky-600/15",
  ABSENT: "bg-red-50 text-red-800 ring-red-600/15",
  NO_INFO: "bg-slate-100 text-slate-600 ring-slate-500/15",
};

function Section({ id, title, icon, children, action }: { id: string; title: string; icon: ReactNode; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="rounded-3xl border border-ink/10 bg-white p-5 sm:p-6" aria-labelledby={id}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id={id} className="flex items-center gap-2 text-base font-semibold text-ink">{icon}{title}</h2>
        {action}
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}

function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div>
      <dt className="text-xs text-ink/50">{label}</dt>
      <dd className="mt-1 text-lg font-semibold text-ink">{value}</dd>
      {hint ? <dd className="text-xs text-ink/45">{hint}</dd> : null}
    </div>
  );
}

function SnapshotCard({ snapshot, detail }: { snapshot: DetailSnapshot; detail: HistoryDetail }) {
  const compare: [string, number, number][] = [
    ["Capacidade", snapshot.capacityAtValidation, detail.live.capacity],
    ["Reservas confirmadas", snapshot.confirmedReservations, detail.live.confirmedReservations],
    ["Confirmados", snapshot.confirmedParticipants, detail.live.confirmedParticipants],
    ["Presentes", snapshot.presentParticipants, detail.live.presentParticipants],
    ["Ausências", snapshot.registeredAbsences, detail.live.registeredAbsences],
    ["Sem informação", snapshot.participantsWithoutInfo, detail.live.participantsWithoutInfo],
  ];
  const reason = snapshot.notHeldReason ? NOT_HELD_REASON_LABELS[snapshot.notHeldReason] ?? snapshot.notHeldReason : null;
  return (
    <li className={cn("rounded-2xl border p-4", snapshot.isCurrent ? "border-lake/30 bg-lake/5" : "border-ink/10")} data-snapshot-version={snapshot.version}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-semibold text-ink">Versão {snapshot.version}</span>
        {snapshot.isCurrent ? <span className="rounded-full bg-lake/10 px-2 py-0.5 text-xs font-semibold text-lake">vigente</span> : <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-600">substituída</span>}
        {snapshot.retroactive ? <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-800" title="Validada em dia posterior ao da experiência">retroativa</span> : null}
        <span className="text-ink/70">· {snapshot.outcome === "HELD" ? "Realizada" : `Não realizada${reason ? ` — ${reason}` : ""}`}</span>
      </div>
      <p className="mt-1 text-xs text-ink/55">
        Validada em {formatSessionDateTime(snapshot.validatedAt)}{snapshot.validatedByName ? ` por ${snapshot.validatedByName}` : ""}
        {snapshot.retroactive ? " — depois do dia da experiência; os números são os do momento da validação." : ""}
      </p>
      {snapshot.revisionReason ? <p className="mt-1 text-xs text-ink/70"><span className="font-medium">Motivo da revisão:</span> {snapshot.revisionReason}</p> : null}
      <table className="mt-3 w-full text-left text-xs">
        <thead className="text-ink/50"><tr><th className="py-1 font-medium">Número</th><th className="py-1 font-medium">Na validação</th>{snapshot.isCurrent ? <th className="py-1 font-medium">Atual</th> : null}</tr></thead>
        <tbody>
          {compare.map(([label, recorded, now]) => (
            <tr key={label} className="border-t border-ink/5">
              <td className="py-1 text-ink/65">{label}</td>
              <td className="py-1 font-semibold text-ink">{recorded}</td>
              {snapshot.isCurrent ? <td className={cn("py-1 font-semibold", recorded !== now ? "text-amber-700" : "text-ink/60")}>{now}{recorded !== now ? " · mudou" : ""}</td> : null}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-ink/50">
        Capacidade original: {snapshot.capacityAtCreation ?? "não comprovada (sem registro de criação)"}
      </p>
    </li>
  );
}

/**
 * Detalhe de uma turma do histórico (F3).
 *
 * Portas: sessão de ADMIN/OPERATOR ativa (instrutor vai para a área dele; sem
 * login ou conta desativada, para /login), depois as flags — principal e de
 * detalhamento; sem elas, 404. A RPC confere o ator de novo no banco. As
 * escritas aparecem só para ADMIN com a flag de escrita, e as rotas conferem
 * tudo de novo no servidor.
 *
 * Nome e telefone dos titulares só existem aqui: não vão para a listagem, para
 * a URL, para logs nem para cache compartilhado.
 */
export default async function AdminHistoryDetailPage({ params, searchParams }: {
  params: Promise<{ sessionId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const context = await requireAdmin();
  if (!isSessionHistoryDetailEnabled()) notFound();
  const { sessionId } = await params;
  if (!isHistorySessionId(sessionId)) notFound();
  const query = await searchParams;
  const back = safeHistoryReturnPath(Array.isArray(query.voltar) ? query.voltar[0] : query.voltar);
  const canWrite = isSessionHistoryWriteEnabled() && canWriteSessionHistory(context.profile.role);

  const backLink = (
    <a href={back} className="inline-flex items-center gap-1.5 text-sm font-semibold text-lake hover:underline" data-history-back>
      <ArrowLeft className="size-4" aria-hidden />Voltar ao histórico
    </a>
  );

  const client = getSupabaseAdminClient();
  let detail: HistoryDetail;
  try {
    if (!client) throw new Error("Supabase não configurado.");
    const rpc: HistoryRpc = (name, args) => (client.rpc as unknown as HistoryRpc)(name, args);
    detail = await fetchSessionHistoryDetail(rpc, context.profile.userId, sessionId);
  } catch (error) {
    const message = historyDetailLoadError(error);
    if (message.notFound) notFound();
    return <div>{backLink}<div className="mt-6"><AdminErrorState title={message.title} description={message.description} /></div></div>;
  }

  const s = detail.session;
  const live = detail.live;
  const ended = hasSessionEnded(s.endsAt);
  const current = activeInstructors(detail.instructors);
  const removed = detail.instructors.filter((link) => link.removedAt !== null);
  const names = new Map(detail.instructors.map((link) => [link.userId, link.displayName]));
  const timeline = buildTimeline(detail.audit, names, NOT_HELD_REASON_LABELS);
  const reason = detail.record.notHeldReason ? NOT_HELD_REASON_LABELS[detail.record.notHeldReason] ?? detail.record.notHeldReason : null;
  const sessionLabel = `${s.experienceTitle}, ${formatSessionDate(s.startsAt)} ${formatSessionTime(s.startsAt)}`;
  const attended = live.presentParticipants + live.registeredAbsences;

  return (
    <div className="space-y-6" data-history-detail={s.sessionId}>
      {backLink}

      <header className="border-b border-ink/10 pb-6">
        <p className="text-xs font-semibold uppercase tracking-[0.18em] text-lake">Histórico de Experiências</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-[-0.03em] text-ink">{s.experienceTitle}</h1>
        <p className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-ink/60">
          <span className="first-letter:uppercase"><time dateTime={s.startsAt}>{formatSessionDate(s.startsAt)}</time> · {formatSessionTime(s.startsAt)}–{formatSessionTime(s.endsAt)}</span>
          <span className="inline-flex items-center gap-1.5"><MapPin className="size-4 text-lake" aria-hidden />{s.baseName ?? "Sem base"}</span>
          <span className="inline-flex items-center gap-1.5"><Clock3 className="size-4 text-lake" aria-hidden />{formatHistoryDuration(s.durationMinutes)}</span>
        </p>
        <div className="mt-3 flex flex-wrap gap-2 text-xs font-semibold">
          <span className="rounded-full bg-mist px-2.5 py-1 text-ink/75">Situação: {HISTORY_SITUATION_LABELS[detail.situation]}{reason ? ` — ${reason}` : ""}</span>
          <span className="rounded-full bg-slate-100 px-2.5 py-1 text-slate-700">Status comercial: {SESSION_STATUS_LABELS[s.sessionStatus] ?? s.sessionStatus}</span>
          {detail.dataChangedSinceValidation ? <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-1 text-amber-800"><AlertTriangle className="size-3.5" aria-hidden />Mudou desde a validação</span> : null}
        </div>
      </header>

      <Section id="numeros" title="Números atuais" icon={<UsersRound className="size-4 text-lake" aria-hidden />}>
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <Stat label="Capacidade" value={live.capacity} hint={s.capacityAtCreation !== null ? `Na criação: ${s.capacityAtCreation}` : undefined} />
          <Stat label="Reservas confirmadas" value={live.confirmedReservations} />
          <Stat label="Participantes confirmados" value={live.confirmedParticipants} />
          <Stat label="Presentes verificados" value={live.presentParticipants} />
          <Stat label="Ausências registradas" value={live.registeredAbsences} />
          <Stat label="Sem informação de presença" value={live.participantsWithoutInfo} hint="Não conta como ausência" />
          <Stat label="Ocupação" value={live.capacity ? `${Math.round((1000 * live.confirmedParticipants) / live.capacity) / 10}%` : "—"} hint="confirmados ÷ capacidade" />
          <Stat label="Comparecimento" value={attended ? `${Math.round((1000 * live.presentParticipants) / attended) / 10}%` : "—"} hint="presentes ÷ presença registrada" />
        </dl>
      </Section>

      <Section id="participantes" title="Participantes e reservas" icon={<UserRound className="size-4 text-lake" aria-hidden />}>
        {detail.participants.length === 0 ? (
          <p className="text-sm text-ink/55">Nenhuma reserva confirmada nesta turma.</p>
        ) : (
          <ul className="divide-y divide-ink/10" aria-label="Reservas confirmadas">
            {detail.participants.map((p) => (
              <li key={p.reservationId} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between" data-reservation={p.reservationId}>
                <div className="min-w-0">
                  <p className="font-semibold text-ink" data-holder-name>{p.holderName}</p>
                  <ContactActions phone={parseContactPhone(p.holderPhone)} holderName={p.holderName} />
                  <p className="mt-1 text-xs text-ink/50">
                    Reserva {p.publicCode} · {p.quantity} {p.quantity === 1 ? "pessoa" : "pessoas"}
                    {p.companionsWithoutData > 0 ? ` · ${p.companionsWithoutData} ${p.companionsWithoutData === 1 ? "acompanhante" : "acompanhantes"} sem cadastro individual` : ""}
                  </p>
                </div>
                <div className="shrink-0 sm:text-right">
                  <span className={cn("inline-flex items-center rounded-full px-2.5 py-1 text-xs font-semibold ring-1 ring-inset", PRESENCE_STYLES[p.presence])} title={PRESENCE_DESCRIPTIONS[p.presence]} data-presence={p.presence}>
                    {presenceLabel(p)}
                  </span>
                  <p className="mt-1 text-xs text-ink/45">{PRESENCE_DESCRIPTIONS[p.presence]}</p>
                </div>
              </li>
            ))}
          </ul>
        )}
        {Object.keys(detail.otherReservationsByStatus).length || detail.movedOutCount || detail.standbyCount ? (
          <p className="mt-3 text-xs text-ink/50">
            Fora da lista: {Object.entries(detail.otherReservationsByStatus).map(([status, n]) => `${n} ${status.toLowerCase()}`).join(", ")}
            {detail.movedOutCount ? `${Object.keys(detail.otherReservationsByStatus).length ? "; " : ""}${detail.movedOutCount} trocaram de turma` : ""}
            {detail.standbyCount ? `; ${detail.standbyCount} em Stand-by` : ""}.
          </p>
        ) : null}
      </Section>

      <Section
        id="instrutores"
        title="Instrutores"
        icon={<UsersRound className="size-4 text-lake" aria-hidden />}
        action={canWrite ? <DetailInstructorEditor sessionId={s.sessionId} sessionLabel={sessionLabel} instructors={current} revision={detail.revisions.instructors} /> : null}
      >
        {current.length === 0 ? (
          <span className="rounded-full bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-800 ring-1 ring-inset ring-amber-600/20">Sem instrutor</span>
        ) : (
          <ul className="flex flex-wrap gap-2">
            {current.map((person) => (
              <li key={person.userId} className="rounded-full bg-mist/60 px-3 py-1 text-sm text-ink/80">
                {person.displayName}{person.role ? <span className="text-ink/45"> · {ROLE_LABELS[person.role]}</span> : null}{person.isActive ? null : <span className="text-ink/45"> · desativado</span>}
              </li>
            ))}
          </ul>
        )}
        {removed.length ? (
          <details className="mt-3 text-sm">
            <summary className="cursor-pointer text-xs font-semibold text-ink/60">Vínculos removidos ({removed.length})</summary>
            <ul className="mt-2 space-y-1 text-xs text-ink/60">
              {removed.map((link) => (
                <li key={link.linkId}>{link.displayName} — removido em {formatSessionDateTime(link.removedAt!)}{link.removedByName ? ` por ${link.removedByName}` : ""}{link.removalReason ? `: ${link.removalReason}` : ""}</li>
              ))}
            </ul>
          </details>
        ) : null}
      </Section>

      <Section id="situacao" title="Situação operacional" icon={<Camera className="size-4 text-lake" aria-hidden />}>
        <p className="text-sm text-ink/70">
          {detail.record.outcome
            ? <>Validada como <strong>{detail.record.outcome === "HELD" ? "realizada" : "não realizada"}</strong>{reason ? ` (${reason})` : ""}.</>
            : <>Ainda não validada. Situação calculada: <strong>{HISTORY_SITUATION_LABELS[detail.situation]}</strong> — nada é marcado como realizado sozinho.</>}
        </p>
        {canWrite ? <div className="mt-4"><OutcomePanel detail={{ session: s, live, evidence: detail.evidence, record: detail.record, revisions: detail.revisions }} ended={ended} /></div> : null}
        {detail.snapshots.length ? (
          <>
            <h3 className="mt-5 text-sm font-semibold text-ink">Fotografias da validação</h3>
            <ol className="mt-2 space-y-3">{[...detail.snapshots].reverse().map((snapshot) => <SnapshotCard key={snapshot.snapshotId} snapshot={snapshot} detail={detail} />)}</ol>
          </>
        ) : null}
      </Section>

      <Section id="observacoes" title="Observações internas" icon={<NotebookPen className="size-4 text-lake" aria-hidden />}>
        <NotesPanel sessionId={s.sessionId} notes={detail.record.adminNotes} revision={detail.revisions.notes} canEdit={canWrite} />
      </Section>

      <Section id="alteracoes" title="Histórico de alterações" icon={<HistoryIcon className="size-4 text-lake" aria-hidden />}>
        {timeline.length === 0 ? (
          <p className="text-sm text-ink/55">Nenhuma alteração registrada.</p>
        ) : (
          <ol className="space-y-3" aria-label="Linha do tempo">
            {timeline.map((group) => (
              <li key={group.key} className="border-l-2 border-ink/10 pl-3" data-timeline-group>
                <p className="text-xs text-ink/50">
                  {formatSessionDateTime(group.createdAt)}{group.actorName ? ` · ${group.actorName}` : ""}
                  {group.sequence ? ` · ${group.sequence}` : ""}
                  {group.relation === "BATCH" ? " · mesma operação em lote" : ""}
                  {group.relation === "SAME_INSTANT" ? " · registrados no mesmo instante (a auditoria não identifica se foram uma única operação)" : ""}
                  {group.simultaneous ? " · registrado no mesmo instante que outra alteração (ordem entre elas não determinada)" : ""}
                </p>
                <ul className="mt-1 space-y-0.5 text-sm text-ink/80">
                  {group.events.map((event, index) => (
                    <li key={index}>{group.actorName === null && event.actorName ? <span className="text-ink/55">{event.actorName} · </span> : null}<span className="font-medium">{event.label}</span>{event.detail ? `: ${event.detail}` : ""}{event.reason ? <span className="text-ink/55"> — motivo: {event.reason}</span> : null}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        )}
        {detail.audit.length >= 100 ? <p className="mt-3 text-xs text-ink/50">Mostrando as 100 alterações mais recentes.</p> : null}
      </Section>
    </div>
  );
}
