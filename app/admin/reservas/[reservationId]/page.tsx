import Link from "next/link";
import { notFound } from "next/navigation";
import { after } from "next/server";
import { AlertTriangle, ArrowLeft } from "lucide-react";

import { ReservationActions } from "@/components/admin/reservation-actions";
import { ReservationPaymentsPanel } from "@/components/admin/reservation-payments-panel";
import { StatusBadge } from "@/components/admin/status-badge";
import { buttonVariants } from "@/components/ui/button";
import { requireAdmin } from "@/lib/admin/auth";
import { getAdminReservation, listAdminExperiences, listAdminReservationSessionChanges } from "@/lib/admin/data";
import { lookupCheckin } from "@/lib/checkin/data";
import { PRESENCE_LABELS, presenceState } from "@/lib/checkin/token";
import { formatAdminDateTime, formatAdminPhone, formatCurrency, formatMaskedCpf } from "@/lib/admin/format";
import { isStandbyAdminEnabled, standbyActorLabel, standbyEventLabel, standbyResolutionLabel } from "@/lib/admin/standby";
import { getStandbyHistory } from "@/lib/admin/standby-data";
import { getReservationPayments } from "@/lib/admin/refunds";
import { isUuid } from "@/lib/admin/validation";
import { getSheetSyncState, isSheetSyncEnabled } from "@/lib/integrations/google-sheets/service";
import { getConfirmationEmailState, isConfirmationEmailEnabled } from "@/lib/reservations/confirmation-email-service";
import { canResendRescheduleEmail, rescheduleEmailAlert, rescheduleEmailSummary } from "@/lib/reservations/reschedule-email";
import { getRescheduleEmailStates, retryPendingRescheduleConfirmationEmails } from "@/lib/reservations/reschedule-email-service";
import { formatSessionDateShort, formatSessionDateTime, formatSessionTime } from "@/lib/sessions/date-time";

export const metadata = { title: "Detalhe da reserva" };

export default async function AdminReservationDetailPage({ params }: { params: Promise<{ reservationId: string }> }) {
  const context = await requireAdmin();
  const { reservationId } = await params;
  if (!isUuid(reservationId)) notFound();
  const reservation = await getAdminReservation(context.profile.userId, reservationId);
  if (!reservation) notFound();
  // Pagamentos e estornos registrados. null = leitura indisponível (ou migration
  // ausente): o painel avisa, nunca mostra como "sem estornos".
  const payments = await getReservationPayments(context.profile.userId, reservation.id).catch(() => null);

  // Estado da integração com a planilha. Puramente informativo: se a integração
  // estiver desligada ou o estado indisponível, o detalhe da reserva continua
  // funcionando normalmente.
  const sheetEnabled = isSheetSyncEnabled();
  const sheetSync = sheetEnabled ? await getSheetSyncState("RESERVATION", reservation.id) : null;
  const sheetStatus = sheetSync?.status ?? "NEVER_SYNCED";

  // Histórico administrativo de trocas de turma. Interno: nem o motivo, nem a
  // turma, nem a experiência anterior aparecem em qualquer página pública. Uma
  // falha aqui não pode esconder o detalhe da reserva.
  const sessionChanges = await listAdminReservationSessionChanges(context.profile.userId, reservation.id).catch(() => []);

  const emailEnabled = isConfirmationEmailEnabled();
  const emailState = emailEnabled ? await getConfirmationEmailState(reservation.id) : null;
  const emailStatus = emailState?.status === "SYNCED" ? "SENT" : emailState?.status ?? "NEVER_SENT";

  // Presença (check-in). Informativo e tolerante: sem a migration aplicada, o
  // detalhe continua igual.
  const checkin = reservation.status === "CONFIRMED"
    ? await lookupCheckin(context.profile.userId, { reservationId: reservation.id }).catch(() => null)
    : null;

  // Base da reserva: vem da experiência da sessão (reserva → sessão →
  // experiência → base). Informativo; uma falha aqui não esconde o detalhe.
  const baseName = (await listAdminExperiences(context.profile.userId).catch(() => []))
    .find((experience) => experience.id === reservation.experienceId)?.baseName ?? null;

  // Stand-by: trilha interna de cada vez que a reserva saiu da turma. Com o
  // painel desligado, ou sem a migration aplicada, a seção simplesmente não
  // aparece e o detalhe continua igual.
  const standbyEnabled = isStandbyAdminEnabled();
  const standbyHistory = standbyEnabled
    ? await getStandbyHistory(context.profile.userId, reservation.id).catch(() => null)
    : null;
  const openStandby = standbyHistory?.cycles.find((cycle) => cycle.open) ?? null;
  // E-mail de confirmação de cada reagendamento, o mais recente primeiro. Vazio
  // com o e-mail de reagendamento desligado ou sem a migration aplicada.
  const rescheduleEmails = standbyEnabled ? await getRescheduleEmailStates(context.profile.userId, reservation.id) : [];
  const rescheduleEmailByStandby = new Map(rescheduleEmails.map((email) => [email.standbyId, email]));
  // Só o reagendamento mais recente importa para o aviso: é ele que descreve a
  // turma em que a reserva está. E só enquanto a reserva está confirmada.
  const latestRescheduleEmail = reservation.status === "CONFIRMED" ? rescheduleEmails[0] ?? null : null;
  const rescheduleEmailWarning = latestRescheduleEmail ? rescheduleEmailAlert(latestRescheduleEmail, formatAdminDateTime) : null;
  // Abrir o detalhe aciona a fila depois da resposta: uma tentativa já liberada
  // não espera a rotina do dia seguinte.
  if (standbyEnabled && rescheduleEmailWarning) after(() => retryPendingRescheduleConfirmationEmails());
  const awaitingReschedule = reservation.status === "AWAITING_RESCHEDULE";

  const fields = [
    ["Nome", reservation.fullName],
    ["CPF", formatMaskedCpf(reservation.cpfLast4)],
    ["Telefone", formatAdminPhone(reservation.phone)],
    ["Email", reservation.email],
    ["Quantidade", String(reservation.quantity)],
    ["Valor unitário", formatCurrency(reservation.unitPriceCents)],
    ["Valor total", formatCurrency(reservation.totalCents)],
    // Em Stand-by a reserva ainda aponta para a turma de onde saiu — e não
    // ocupa mais vaga nela.
    [awaitingReschedule ? "Turma anterior" : "Sessão", `${reservation.experienceTitle} · ${formatSessionDateTime(reservation.startsAt)}`],
    ...(baseName ? [["Base", baseName]] : []),
    ["Código da reserva", reservation.publicCode],
    ["Criada em", formatAdminDateTime(reservation.createdAt)],
    ["Expiração", formatAdminDateTime(reservation.expiresAt)],
    ["Confirmação", formatAdminDateTime(reservation.confirmedAt)],
  ];
  // Vencida com link, ou em retenção (prazo além das 2 horas da pré-reserva): o
  // pagamento pode existir e ainda não ter chegado até nós.
  const paymentUncertain = Boolean(reservation.checkoutUrl) && (reservation.paymentStatus === "NOT_PAID"
    || (reservation.status === "PRE_RESERVED" && Date.parse(reservation.expiresAt ?? "") - Date.parse(reservation.createdAt) > 7_260_000));
  const timeline = [
    { label: "Reserva criada", at: reservation.createdAt, done: true },
    { label: "Pré-reserva", at: reservation.createdAt, done: true },
    { label: "Checkout enviado", at: reservation.createdAt, done: Boolean(reservation.checkoutUrl) },
    { label: "Pagamento confirmado", at: reservation.confirmedAt, done: reservation.paymentStatus === "PAID" },
    { label: "Reserva confirmada", at: reservation.confirmedAt, done: reservation.status === "CONFIRMED" },
  ];

  return (
    <div>
      <Link href="/admin/reservas" className={buttonVariants({ variant: "ghost", size: "sm" })}><ArrowLeft className="size-4" /> Voltar às reservas</Link>
      <header className="mt-6 border-b border-ink/10 pb-7">
        <div className="flex flex-wrap gap-2"><StatusBadge status={reservation.status} /><StatusBadge status={reservation.paymentStatus} /></div>
        <h1 className="mt-4 text-3xl font-semibold tracking-[-0.045em] sm:text-4xl">{reservation.fullName}</h1>
        <p className="mt-3 font-mono text-sm tracking-wide text-lake">{reservation.publicCode}</p>
      </header>
      {rescheduleEmailWarning ? (
        <section role="alert" className="mt-6 flex items-start gap-3 rounded-3xl border border-amber-300 bg-amber-50 p-5">
          <AlertTriangle className="mt-0.5 size-5 shrink-0 text-amber-700" aria-hidden />
          <div>
            <h2 className="text-sm font-semibold text-amber-950">{rescheduleEmailWarning.title}</h2>
            <p className="mt-1 text-sm leading-6 text-amber-900/80">{rescheduleEmailWarning.description}</p>
          </div>
        </section>
      ) : null}
      <dl className="mt-8 grid gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-label="Dados da reserva">
        {fields.map(([label, value]) => <div key={label} className="rounded-3xl border border-ink/10 bg-white p-5"><dt className="text-xs font-medium text-ink/45">{label}</dt><dd className="mt-2 break-words text-sm font-semibold leading-6 text-ink">{value}</dd></div>)}
      </dl>
      <section className="mt-6 rounded-3xl border border-ink/10 bg-white p-6"><h2 className="text-sm font-semibold">Pagamento</h2>{paymentUncertain ? <p className="mt-3 rounded-2xl bg-amber-50 p-4 text-sm leading-6 text-amber-950">Não recebemos confirmação de pagamento. Isso não prova que o cliente não pagou: antes de responder a ele, procure o pedido em Suas vendas → Checkout integrado, no app da InfinitePay.</p> : null}<dl className="mt-4 grid gap-4 sm:grid-cols-2"><div><dt className="text-xs text-ink/45">Provedor</dt><dd className="mt-1 text-sm font-medium">{reservation.paymentProvider ?? "Não associado"}</dd></div><div><dt className="text-xs text-ink/45">Referência</dt><dd className="mt-1 break-all text-sm font-medium">{reservation.providerReference ?? "Sem referência"}</dd></div></dl></section>
      <section className="mt-6 rounded-3xl border border-ink/10 bg-white p-6"><h2 className="text-sm font-semibold">Timeline</h2><ol className="mt-5 space-y-0">{timeline.map((event, index) => <li key={event.label} className="relative flex gap-4 pb-6 last:pb-0"><span className={`relative z-10 mt-0.5 grid size-6 shrink-0 place-items-center rounded-full text-xs ${event.done ? "bg-lake text-white" : "bg-mist text-ink/35"}`}>{event.done ? "✓" : index + 1}</span>{index < timeline.length - 1 ? <span className="absolute left-[11px] top-6 h-full w-px bg-ink/10" /> : null}<div><p className="text-sm font-semibold">{event.label}</p><p className="mt-1 text-xs text-ink/45">{event.done && event.at ? formatAdminDateTime(event.at) : "Pendente"}</p></div></li>)}</ol></section>
      {sheetEnabled ? (
        <section className="mt-6 rounded-3xl border border-ink/10 bg-white p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold">Planilha</h2>
            <StatusBadge status={sheetStatus} />
          </div>
          <p className="mt-3 text-sm leading-6 text-ink/60">
            {sheetStatus === "SYNCED"
              ? `Esta reserva está espelhada na planilha operacional desde ${formatAdminDateTime(sheetSync?.syncedAt ?? null)}.`
              : sheetStatus === "FAILED"
                ? `A última tentativa falhou (${sheetSync?.lastErrorCode ?? "erro desconhecido"}), após ${sheetSync?.attempts ?? 0} tentativa(s). A reserva e o pagamento não foram afetados.`
                : sheetStatus === "PENDING"
                  ? "A sincronização está pendente e será tentada de novo automaticamente."
                  : "Esta reserva ainda não foi enviada para a planilha."}
          </p>
        </section>
      ) : null}
      {emailEnabled ? (
        <section className="mt-6 rounded-3xl border border-ink/10 bg-white p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold">E-mail de confirmação</h2>
            <StatusBadge status={emailStatus} />
          </div>
          <p className="mt-3 text-sm leading-6 text-ink/60">
            {emailStatus === "SENT"
              ? `Enviado em ${formatAdminDateTime(emailState?.sentAt ?? null)}. Reenviar não gera e-mail duplicado.`
              : emailStatus === "FAILED"
                ? `A última tentativa falhou (${emailState?.lastErrorCode ?? "erro desconhecido"}), após ${emailState?.attempts ?? 0} tentativa(s). A reserva e o pagamento não foram afetados.`
                : emailStatus === "PENDING"
                  ? "O envio está em andamento ou pendente, e será tentado de novo automaticamente."
                  : reservation.status === "CONFIRMED"
                    ? "Ainda não enviado para esta reserva."
                    : "O e-mail só é enviado quando a reserva é confirmada."}
          </p>
        </section>
      ) : null}
      {sessionChanges.length ? (
        <section className="mt-6 rounded-3xl border border-ink/10 bg-white p-6">
          <h2 className="text-sm font-semibold">Histórico de turma</h2>
          <p className="mt-2 text-sm text-ink/50">Registro interno, com a experiência e a turma de antes e de depois. O valor pago e o código da reserva são preservados em toda alteração, inclusive quando a experiência muda.</p>
          <ul className="mt-5 space-y-4">
            {sessionChanges.map((change) => (
              <li key={change.id} className="rounded-2xl border border-ink/10 bg-mist/40 p-4">
                <p className="text-sm font-semibold text-ink">
                  {formatSessionDateShort(change.previousStartsAt)} · {formatSessionTime(change.previousStartsAt)}
                  {" → "}
                  {formatSessionDateShort(change.targetStartsAt)} · {formatSessionTime(change.targetStartsAt)}
                </p>
                <p className="mt-1 text-sm text-ink/70">
                  {change.experienceChanged
                    ? `${change.previousExperienceTitle} → ${change.targetExperienceTitle}`
                    : change.targetExperienceTitle}
                </p>
                <p className="mt-1 text-xs text-ink/50">
                  {formatAdminDateTime(change.createdAt)} · {change.actorName || "Administrador removido"} · {change.quantity} {change.quantity === 1 ? "participante" : "participantes"} · {formatCurrency(change.totalCents)} preservados
                </p>
                {change.previousSessionPriceCents !== change.targetSessionPriceCents ? (
                  <p className="mt-1 text-xs text-ink/50">
                    As turmas tinham preços diferentes ({formatCurrency(change.previousSessionPriceCents)} e {formatCurrency(change.targetSessionPriceCents)}) e o valor unitário pago era {formatCurrency(change.unitPriceCents)}. Nenhuma diferença foi cobrada ou estornada.
                  </p>
                ) : null}
                {change.reason ? <p className="mt-2 whitespace-pre-wrap text-sm text-ink/70">{change.reason}</p> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {standbyHistory && standbyHistory.cycles.length ? (
        <section className="mt-6 rounded-3xl border border-ink/10 bg-white p-6">
          <h2 className="text-sm font-semibold">Stand-by</h2>
          <p className="mt-2 text-sm text-ink/50">Registro interno de cada vez que a reserva saiu da turma para aguardar reagendamento. O pagamento, o código e o QR Code são os mesmos em todo o percurso.</p>
          <ul className="mt-5 space-y-4">
            {standbyHistory.cycles.map((cycle) => (
              <li key={cycle.standbyId} className="rounded-2xl border border-ink/10 bg-mist/40 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-semibold text-ink">
                    {cycle.originalExperienceTitle} · {formatSessionDateShort(cycle.originalStartsAt)} · {formatSessionTime(cycle.originalStartsAt)}
                    {cycle.targetStartsAt && cycle.resolution !== "CANCELLED"
                      ? ` → ${cycle.targetExperienceTitle} · ${formatSessionDateShort(cycle.targetStartsAt)} · ${formatSessionTime(cycle.targetStartsAt)}`
                      : ""}
                  </p>
                  <span className="rounded-full bg-white px-2.5 py-1 text-xs font-semibold text-ink ring-1 ring-ink/10">{standbyResolutionLabel(cycle)}</span>
                </div>
                <p className="mt-1 text-xs text-ink/50">
                  Entrou em {formatAdminDateTime(cycle.enteredAt)} · por {cycle.enteredByName || "administrador removido"} · {cycle.quantity} {cycle.quantity === 1 ? "participante" : "participantes"} · {formatCurrency(cycle.totalCents)} pagos
                  {cycle.originalBaseName ? ` · ${cycle.originalBaseName}` : ""}
                </p>
                {cycle.reason ? <p className="mt-2 whitespace-pre-wrap text-sm text-ink/70"><span className="font-semibold text-ink">Motivo:</span> {cycle.reason}</p> : null}
                {cycle.resolvedAt ? (
                  <p className="mt-2 text-xs text-ink/50">
                    {standbyResolutionLabel(cycle)} em {formatAdminDateTime(cycle.resolvedAt)}
                    {cycle.resolution === "CANCELLED" ? "" : ` · ${standbyActorLabel({ actorName: cycle.resolvedByName, actorType: cycle.resolvedByType ?? "ADMIN", access: cycle.resolvedAccess })}`}
                    {cycle.targetBaseName && cycle.resolution !== "CANCELLED" ? ` · ${cycle.targetBaseName}` : ""}
                    {cycle.resolvedReason ? ` · ${cycle.resolvedReason}` : ""}
                  </p>
                ) : null}
                {rescheduleEmailByStandby.has(cycle.standbyId) ? (
                  <p className="mt-2 text-xs text-ink/50">{rescheduleEmailSummary(rescheduleEmailByStandby.get(cycle.standbyId)!, formatAdminDateTime)}</p>
                ) : null}
                {cycle.linkCreatedAt || cycle.linkRevokedAt ? (
                  <p className="mt-2 text-xs text-ink/50">
                    {cycle.hasActiveLink
                      ? `Link individual ativo, gerado em ${formatAdminDateTime(cycle.linkCreatedAt)}${cycle.linkCreatedByName ? ` por ${cycle.linkCreatedByName}` : ""}.`
                      : cycle.linkRevokedAt
                        ? `Link individual revogado em ${formatAdminDateTime(cycle.linkRevokedAt)}.`
                        : "O link individual deste Stand-by não vale mais."}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
          {standbyHistory.events.length ? (
            <>
              <h3 className="mt-6 text-xs font-semibold uppercase tracking-[0.12em] text-ink/45">Auditoria</h3>
              <ol className="mt-3 space-y-2">
                {standbyHistory.events.map((event) => (
                  <li key={event.id} className="flex flex-wrap gap-x-2 text-sm text-ink/70">
                    <span className="font-semibold text-ink">{standbyEventLabel(event.action)}</span>
                    <span className="text-ink/50">{formatAdminDateTime(event.at)} · {standbyActorLabel(event)}</span>
                  </li>
                ))}
              </ol>
            </>
          ) : null}
        </section>
      ) : null}
      {checkin ? (
        <section className="mt-6 rounded-3xl border border-ink/10 bg-white p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold">Presença</h2>
            <span className="rounded-full bg-mist px-2.5 py-1 text-xs font-semibold text-ink">{PRESENCE_LABELS[presenceState(checkin.quantity, checkin.checkedInCount)]}</span>
          </div>
          <p className="mt-3 text-sm leading-6 text-ink/60">
            {checkin.checkedInCount === null
              ? `Aguardando check-in. ${checkin.hasToken ? "O QR Code de check-in já foi gerado para esta reserva." : "O QR Code será gerado quando a migration de check-in for aplicada."}`
              : `${checkin.checkedInCount} de ${checkin.quantity} presentes · check-in ${checkin.checkinMethod === "QR" ? "por QR Code" : "manual"} em ${formatAdminDateTime(checkin.checkedInAt)}${checkin.checkedInByName ? ` por ${checkin.checkedInByName}` : ""}.`}
          </p>
          <Link href={`/admin/presenca/${checkin.sessionId}`} className="mt-4 inline-flex text-sm font-semibold text-lake hover:underline">Abrir lista de presença da turma</Link>
        </section>
      ) : null}
      <ReservationPaymentsPanel reservationId={reservation.id} data={payments} canRecord={context.profile.role === "ADMIN"} />
      <section className="mt-6 rounded-3xl border border-ink/10 bg-white p-6"><h2 className="text-sm font-semibold">Observações</h2><p className="mt-3 whitespace-pre-wrap text-sm leading-6 text-ink/60">{reservation.notes ?? "Nenhuma observação informada."}</p></section>
      <section className="mt-6 rounded-3xl border border-ink/10 bg-white p-6"><h2 className="text-sm font-semibold">Ações</h2><p className="mt-2 text-sm text-ink/50">A mensagem é apenas preparada; revise antes do envio.</p><div className="mt-5"><ReservationActions reservationId={reservation.id} status={reservation.status} fullName={reservation.fullName} phone={reservation.phone} email={reservation.email} publicCode={reservation.publicCode} checkoutUrl={reservation.checkoutUrl} showMessageButton showSheetSync={sheetEnabled} showEmailResend={emailEnabled} showQrResend={emailEnabled} standby={standbyEnabled ? {
        entry: reservation.status === "CONFIRMED" && reservation.paymentStatus === "PAID"
          ? { experienceTitle: reservation.experienceTitle, startsAt: reservation.startsAt, quantity: reservation.quantity, totalCents: reservation.totalCents, checkinBlocked: (checkin?.checkedInCount ?? 0) > 0 }
          : undefined,
        hasActiveLink: openStandby?.hasActiveLink ?? false,
        rescheduleEmailResend: latestRescheduleEmail && canResendRescheduleEmail(latestRescheduleEmail)
          ? (latestRescheduleEmail.status === "UNCERTAIN" ? "CONFIRM" : "DIRECT")
          : undefined,
      } : undefined} /></div></section>
    </div>
  );
}
