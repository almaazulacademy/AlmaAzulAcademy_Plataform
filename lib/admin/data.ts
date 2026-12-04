import type { PaymentAlert } from "@/lib/admin/types";
import type {
  AdminBase,
  AdminBaseDashboard,
  AdminDashboardMetrics,
  AdminExperience,
  AdminExperienceInput,
  AdminReservation,
  AdminReservationDetails,
  AdminReservationFilters,
  AdminSession,
  AdminSessionFilters,
  AdminSessionInput,
  ExperienceStatus,
  PaymentReviewCounters,
  PaymentReviewReason,
  PaymentReviewReport,
  PaymentStatus,
  PlatformSettings,
  SessionFilter,
  SessionLifecycleStatus,
} from "@/lib/admin/types";
import { isReservationStatus, type ReservationStatus } from "@/lib/reservations/types";
import { experienceBaseMap } from "@/lib/admin/base-filter";
import { applySessionFilters, sessionListFilterFor } from "@/lib/admin/session-filters";
import { FALLBACK_BASES } from "@/lib/bases/catalog";
import { filterSameKind, sessionKindsFromSupabase } from "@/lib/events/kind";
import { syncReservationAfterChange, syncReservationSessionChange } from "@/lib/integrations/google-sheets/service";
import { sendReservationConfirmationEmail } from "@/lib/reservations/confirmation-email-service";
import { getSupabaseAdminClient } from "@/lib/supabase/server";
import { emptyExperienceEditorial, validateExperienceEditorial } from "@/lib/editorial/experience";
import {
  parseReservationSessionOptions,
  parseSessionChangeResult,
  type ReservationSessionChange,
  type ReservationSessionOptions,
  type SessionChangeResult,
} from "@/lib/admin/session-change";

type Row = Record<string, unknown>;

function asRow(value: unknown): Row | null {
  if (Array.isArray(value)) return value[0] && typeof value[0] === "object" ? value[0] as Row : null;
  return value && typeof value === "object" ? value as Row : null;
}

function asRows(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is Row => Boolean(item) && typeof item === "object") : [];
}

function asString(value: unknown) {
  return typeof value === "string" ? value : "";
}

function nullableString(value: unknown) {
  const text = asString(value);
  return text || null;
}

function asNumber(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function asBoolean(value: unknown) {
  return value === true;
}

function adminClient() {
  const client = getSupabaseAdminClient();
  if (!client) throw new Error("ADMIN_NOT_CONFIGURED");
  return client;
}

function mapPaymentStatus(value: unknown): PaymentStatus {
  const status = asString(value);
  if (status === "PENDING" || status === "PAID" || status === "PAID_AFTER_EXPIRATION") return status;
  return "NOT_PAID";
}

function mapReservationStatus(value: unknown): ReservationStatus {
  return isReservationStatus(value) ? value : "EXPIRED";
}

function mapReservation(row: Row): AdminReservation {
  return {
    id: asString(row.id),
    publicCode: asString(row.public_code),
    status: mapReservationStatus(row.reservation_status),
    fullName: asString(row.full_name),
    cpfLast4: asString(row.cpf_last4),
    phone: asString(row.phone),
    email: asString(row.email),
    quantity: asNumber(row.quantity),
    totalCents: asNumber(row.total_cents),
    notes: nullableString(row.notes),
    expiresAt: asString(row.expires_at),
    paymentProvider: nullableString(row.payment_provider),
    providerReference: nullableString(row.provider_reference),
    paymentStatus: mapPaymentStatus(row.payment_status),
    confirmedAt: nullableString(row.confirmed_at),
    cancelledAt: nullableString(row.cancelled_at),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
    sessionId: asString(row.session_id),
    startsAt: asString(row.starts_at),
    experienceId: asString(row.experience_id),
    experienceTitle: asString(row.experience_title),
  };
}

export async function getAdminDashboard(actorUserId: string): Promise<AdminDashboardMetrics> {
  const result = await adminClient().rpc("admin_dashboard_metrics", { p_actor_id: actorUserId });
  if (result.error) throw new Error(result.error.message);
  const row = asRow(result.data) ?? {};
  const next = asRow(row.nextSession);

  return {
    nextSession: next
      ? {
          id: asString(next.id),
          experienceTitle: asString(next.experienceTitle),
          startsAt: asString(next.startsAt),
          remainingSpots: asNumber(next.remainingSpots),
        }
      : null,
    futureSessions: asNumber(row.futureSessions),
    confirmedReservations: asNumber(row.confirmedReservations),
    preReservations: asNumber(row.preReservations),
    expectedRevenueCents: asNumber(row.expectedRevenueCents),
    confirmedRevenueCents: asNumber(row.confirmedRevenueCents),
    totalParticipants: asNumber(row.totalParticipants),
    totalReservations: asNumber(row.totalReservations),
    averageOccupancyRate: asNumber(row.averageOccupancyRate),
    topExperience: nullableString(row.topExperience),
    monthlyRevenueCents: asNumber(row.monthlyRevenueCents),
    averageTicketCents: asNumber(row.averageTicketCents),
    revenueByMonth: asRows(row.revenueByMonth).map((item) => ({ month: asString(item.month), revenueCents: asNumber(item.revenueCents) })),
    paymentReview: paymentReviewCounters(row.paymentReview),
    lastUpdatedAt: nullableString(row.lastUpdatedAt),
  };
}

/**
 * Contadores de revisão de pagamento.
 *
 * Tolerante a ausência de propósito: enquanto a migration de confiabilidade não
 * estiver aplicada no ambiente, a RPC devolve o objeto sem esta chave e o painel
 * simplesmente mostra zero em vez de quebrar.
 */
function paymentReviewCounters(value: unknown): PaymentReviewCounters {
  const row = asRow(value) ?? {};
  return {
    needsReview: asNumber(row.needsReview),
    approvedNoCapacity: asNumber(row.approvedNoCapacity),
    paidAfterSessionStart: asNumber(row.paidAfterSessionStart),
    onHold: asNumber(row.onHold),
    webhookFailures: asNumber(row.webhookFailures),
    orphanWebhooks: asNumber(row.orphanWebhooks),
  };
}

const REVIEW_REASONS = new Set([
  "PAID_AFTER_SESSION_START",
  "APPROVED_NO_CAPACITY",
  "PAID_NOT_CONFIRMED",
  "AMOUNT_MISMATCH",
  "HOLD_EXHAUSTED",
  "RECONCILIATION_FAILING",
  "EXPIRED_WITH_PAYMENT_SIGNAL",
]);

/**
 * Fila de "Pagamentos para revisar".
 *
 * Substitui a conferência manual do extrato da InfinitePay. Não devolve CPF,
 * nome, telefone, e-mail nem payload — só o que a equipe precisa para decidir o
 * que fazer com a reserva.
 */
export async function getPaymentsNeedingReview(
  actorUserId: string,
  limit = 50,
  lookbackDays = 30,
): Promise<PaymentReviewReport> {
  const result = await adminClient().rpc("admin_payments_needing_review", {
    p_actor_id: actorUserId,
    p_limit: limit,
    p_lookback_days: lookbackDays,
  });
  if (result.error) throw new Error(result.error.message);
  const row = asRow(result.data) ?? {};

  return {
    items: asRows(row.items).map((item) => ({
      reservationId: asString(item.reservationId),
      publicCode: asString(item.publicCode),
      status: asString(item.status) as ReservationStatus,
      paymentStatus: asString(item.paymentStatus),
      reason: REVIEW_REASONS.has(asString(item.reason)) ? (asString(item.reason) as PaymentReviewReason) : null,
      quantity: asNumber(item.quantity),
      totalCents: asNumber(item.totalCents),
      createdAt: asString(item.createdAt),
      originalExpiresAt: nullableString(item.originalExpiresAt),
      expiresAt: nullableString(item.expiresAt),
      paymentHoldUntil: nullableString(item.paymentHoldUntil),
      reconciliationAttempts: asNumber(item.reconciliationAttempts),
      lastReconciledAt: nullableString(item.lastReconciledAt),
      lastReconciliationCode: nullableString(item.lastReconciliationCode),
      sessionId: asString(item.sessionId),
      startsAt: asString(item.startsAt),
      experienceTitle: asString(item.experienceTitle),
      availableSpots: asNumber(item.availableSpots),
      lastEventAt: nullableString(item.lastEventAt),
    })),
    orphanWebhooks: asRows(row.orphanWebhooks).map((item) => ({
      receivedAt: asString(item.receivedAt),
      requestId: asString(item.requestId),
      step: asString(item.step),
      outcome: nullableString(item.outcome),
      httpStatus: Number.isFinite(Number(item.httpStatus)) ? Number(item.httpStatus) : null,
      errorCode: nullableString(item.errorCode),
      orderIdMasked: nullableString(item.orderIdMasked),
    })),
    webhookFailures: asNumber(row.webhookFailures),
    generatedAt: nullableString(row.generatedAt),
  };
}

/**
 * Base de cada experiência, lida direto das tabelas com a service role.
 *
 * Fica fora de `admin_list_experiences` de propósito: mudar o RETURNS TABLE
 * daquela RPC exigiria recriá-la. Sem a migration multi-base as colunas não
 * existem, a leitura falha e o mapa volta vazio — quem consome trata ausência
 * como Base Lago Norte.
 */
async function readExperiencePlacements() {
  const client = adminClient();
  const [experiences, bases] = await Promise.all([
    client.from("experiences").select("id, base_id, is_exclusive"),
    client.from("bases").select("id, slug, name"),
  ]);
  const placements = new Map<string, { baseId: string; baseSlug: string; baseName: string; isExclusive: boolean }>();
  if (experiences.error || bases.error) return placements;
  const baseById = new Map(asRows(bases.data).map((base) => [asString(base.id), { slug: asString(base.slug), name: asString(base.name) }]));
  for (const row of asRows(experiences.data)) {
    const base = baseById.get(asString(row.base_id));
    if (base) placements.set(asString(row.id), { baseId: asString(row.base_id), baseSlug: base.slug, baseName: base.name, isExclusive: asBoolean(row.is_exclusive) });
  }
  return placements;
}

function fallbackAdminBases(): { bases: AdminBase[]; migrationPending: boolean } {
  return {
    migrationPending: true,
    bases: FALLBACK_BASES.map((base) => ({
      id: base.id, slug: base.slug, name: base.name, status: base.status,
      locationLabel: base.locationLabel, partnerName: base.partnerName, displayOrder: base.displayOrder,
    })),
  };
}

export async function listAdminBases(): Promise<{ bases: AdminBase[]; migrationPending: boolean }> {
  const client = getSupabaseAdminClient();
  if (!client) return fallbackAdminBases();
  const result = await client
    .from("bases")
    .select("id, slug, name, status, location_label, partner_name, display_order")
    .order("display_order")
    .order("name");
  if (result.error) return fallbackAdminBases();
  return {
    migrationPending: false,
    bases: asRows(result.data).map((row) => ({
      id: asString(row.id),
      slug: asString(row.slug),
      name: asString(row.name),
      status: (["ACTIVE", "COMING_SOON", "INACTIVE"].includes(asString(row.status)) ? asString(row.status) : "INACTIVE") as AdminBase["status"],
      locationLabel: asString(row.location_label),
      partnerName: nullableString(row.partner_name),
      displayOrder: asNumber(row.display_order),
    })),
  };
}

function validTimestamp(value: unknown) {
  const text = asString(value);
  return text && !text.includes("infinity") ? text : null;
}

/** Métricas de uma base (ou de todas, com `baseId` nulo). Nunca inventa dados: base sem operação volta zerada. */
export async function getAdminBaseDashboard(actorUserId: string, baseId: string | null): Promise<AdminBaseDashboard> {
  const result = await adminClient().rpc("admin_base_dashboard_metrics", { p_actor_id: actorUserId, p_base_id: baseId });
  if (result.error) throw new Error(result.error.message);
  const row = asRow(result.data) ?? {};
  const next = asRow(row.nextSession);
  return {
    nextSession: next
      ? { id: asString(next.id), experienceTitle: asString(next.experienceTitle), startsAt: asString(next.startsAt), remainingSpots: asNumber(next.remainingSpots) }
      : null,
    upcomingSessions: asRows(row.upcomingSessions).map((item) => ({
      id: asString(item.id),
      experienceTitle: asString(item.experienceTitle),
      startsAt: asString(item.startsAt),
      status: asString(item.status),
      capacity: asNumber(item.capacity),
      remainingSpots: asNumber(item.remainingSpots),
    })),
    experiencesCount: asNumber(row.experiencesCount),
    sessionsCount: asNumber(row.sessionsCount),
    futureSessions: asNumber(row.futureSessions),
    confirmedReservations: asNumber(row.confirmedReservations),
    cancelledReservations: asNumber(row.cancelledReservations),
    preReservations: asNumber(row.preReservations),
    expectedRevenueCents: asNumber(row.expectedRevenueCents),
    confirmedRevenueCents: asNumber(row.confirmedRevenueCents),
    totalParticipants: asNumber(row.totalParticipants),
    totalReservations: asNumber(row.totalReservations),
    averageOccupancyRate: asNumber(row.averageOccupancyRate),
    topExperience: nullableString(row.topExperience),
    monthlyRevenueCents: asNumber(row.monthlyRevenueCents),
    averageTicketCents: asNumber(row.averageTicketCents),
    revenueByMonth: asRows(row.revenueByMonth).map((item) => ({ month: asString(item.month), revenueCents: asNumber(item.revenueCents) })),
    lastUpdatedAt: validTimestamp(row.lastUpdatedAt),
  };
}

export async function listAdminExperiences(actorUserId: string): Promise<AdminExperience[]> {
  const [result, placements] = await Promise.all([
    adminClient().rpc("admin_list_experiences", { p_actor_id: actorUserId }),
    readExperiencePlacements(),
  ]);
  if (result.error) throw new Error(result.error.message);
  return asRows(result.data).map((row) => {
    const editorial = validateExperienceEditorial(row.editorial_content, false);
    const placement = placements.get(asString(row.id));
    return ({
    baseId: placement?.baseId ?? null,
    baseSlug: placement?.baseSlug ?? null,
    baseName: placement?.baseName ?? null,
    isExclusive: placement?.isExclusive ?? false,
    id: asString(row.id),
    slug: asString(row.slug),
    title: asString(row.title),
    summary: asString(row.summary),
    description: asString(row.description),
    durationMinutes: asNumber(row.duration_minutes),
    priceCents: asNumber(row.price_cents),
    defaultCapacity: asNumber(row.default_capacity),
    status: asString(row.status) as ExperienceStatus,
    imageUrl: nullableString(row.image_url),
    displayOrder: asNumber(row.display_order),
    editorialContent: editorial.success ? editorial.data : emptyExperienceEditorial(),
    sessionsCount: asNumber(row.sessions_count),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  }); });
}

export async function listAdminSessions(actorUserId: string, filter: SessionFilter = "ACTIVE"): Promise<AdminSession[]> {
  const result = await adminClient().rpc("admin_list_sessions", { p_actor_id: actorUserId, p_filter: filter });
  if (result.error) throw new Error(result.error.message);
  return asRows(result.data).map((row) => ({
    id: asString(row.id),
    experienceId: asString(row.experience_id),
    experienceTitle: asString(row.experience_title),
    startsAt: asString(row.starts_at),
    durationMinutes: asNumber(row.duration_minutes),
    priceCents: asNumber(row.price_cents),
    capacity: asNumber(row.capacity),
    remainingSpots: asNumber(row.remaining_spots),
    reservationsCount: asNumber(row.reservations_count),
    status: asString(row.status) as SessionLifecycleStatus,
    internalNotes: nullableString(row.internal_notes),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
    participants: asRows(row.participants).map((item) => ({ id: asString(item.id), name: asString(item.name), quantity: asNumber(item.quantity), status: mapReservationStatus(item.status) })),
  }));
}

// Busca e filtros da tela de sessões. A RPC só recorta arquivamento, então
// ela é chamada uma única vez com o recorte mais estreito possível e o
// restante (experiência, período, busca e ordenação) é aplicado aqui, sem
// consulta adicional.
export async function listAdminSessionsFiltered(
  actorUserId: string,
  filters: AdminSessionFilters,
  experiences: AdminExperience[] = [],
): Promise<AdminSession[]> {
  const sessions = await listAdminSessions(actorUserId, sessionListFilterFor(filters.status));
  return applySessionFilters(sessions, filters, new Date(), experienceBaseMap(experiences));
}

export async function createAdminSession(actorUserId: string, input: AdminSessionInput) {
  const result = await adminClient().rpc("admin_create_session", {
    p_actor_id: actorUserId,
    p_experience_id: input.experienceId,
    p_starts_at: input.startsAt,
    p_duration_minutes: input.durationMinutes,
    p_price_cents: input.priceCents,
    p_capacity: input.capacity,
    p_status: input.status,
    p_internal_notes: input.internalNotes,
  });
  if (result.error) throw new Error(result.error.message);
  return asString(result.data);
}

export async function updateAdminSession(actorUserId: string, sessionId: string, input: AdminSessionInput) {
  const result = await adminClient().rpc("admin_update_session", {
    p_actor_id: actorUserId,
    p_session_id: sessionId,
    p_experience_id: input.experienceId,
    p_starts_at: input.startsAt,
    p_duration_minutes: input.durationMinutes,
    p_price_cents: input.priceCents,
    p_capacity: input.capacity,
    p_status: input.status,
    p_internal_notes: input.internalNotes,
  });
  if (result.error) throw new Error(result.error.message);
  return asBoolean(result.data);
}

export async function deleteAdminSession(actorUserId: string, sessionId: string) {
  const result = await adminClient().rpc("admin_delete_session", {
    p_actor_id: actorUserId,
    p_session_id: sessionId,
  });
  if (result.error) throw new Error(result.error.message);
  return asBoolean(result.data);
}

export async function restoreAdminSession(actorUserId: string, sessionId: string) {
  const result = await adminClient().rpc("admin_restore_session", {
    p_actor_id: actorUserId,
    p_session_id: sessionId,
  });
  if (result.error) throw new Error(result.error.message);
  return asBoolean(result.data);
}

export async function createAdminExperience(actorUserId: string, slug: string, input: AdminExperienceInput) {
  const result = await adminClient().rpc("admin_create_experience", {
    p_actor_id: actorUserId,
    p_slug: slug,
    p_title: input.title,
    p_summary: input.summary,
    p_status: input.status,
    p_image_url: input.imageUrl,
    p_display_order: input.displayOrder,
    p_description: input.description,
    p_duration_minutes: input.durationMinutes,
    p_price_cents: input.priceCents,
    p_default_capacity: input.defaultCapacity,
    p_editorial_content: input.editorialContent,
    p_base_id: input.baseId,
  });
  if (result.error) throw new Error(result.error.message);
  return asString(result.data);
}

export async function updateAdminExperience(actorUserId: string, experienceId: string, input: AdminExperienceInput) {
  const result = await adminClient().rpc("admin_update_experience", {
    p_actor_id: actorUserId,
    p_experience_id: experienceId,
    p_title: input.title,
    p_summary: input.summary,
    p_status: input.status,
    p_image_url: input.imageUrl,
    p_display_order: input.displayOrder,
    p_description: input.description,
    p_duration_minutes: input.durationMinutes,
    p_price_cents: input.priceCents,
    p_default_capacity: input.defaultCapacity,
    p_editorial_content: input.editorialContent,
    p_base_id: input.baseId,
  });
  if (result.error) throw new Error(result.error.message);
  return asBoolean(result.data);
}

export async function listAdminReservations(
  actorUserId: string,
  filters: AdminReservationFilters,
): Promise<AdminReservation[]> {
  const result = await adminClient().rpc("admin_list_reservations", {
    p_actor_id: actorUserId,
    p_date: filters.date || null,
    p_experience_id: filters.experienceId || null,
    p_status: filters.status || null,
    p_name: filters.name,
    p_phone: filters.phone,
    p_cpf: filters.cpf,
    p_session_id: filters.sessionId || null,
    p_payment_status: filters.paymentStatus || null,
    p_query: filters.query,
    p_sort: filters.sort,
  });
  if (result.error) throw new Error(result.error.message);
  return asRows(result.data).map(mapReservation);
}

export async function getAdminReservation(actorUserId: string, reservationId: string): Promise<AdminReservationDetails | null> {
  const result = await adminClient().rpc("admin_get_reservation", {
    p_actor_id: actorUserId,
    p_reservation_id: reservationId,
  });
  if (result.error) throw new Error(result.error.message);
  const row = asRow(result.data);
  if (!row) return null;
  return {
    ...mapReservation(row),
    unitPriceCents: asNumber(row.unit_price_cents),
    checkoutUrl: nullableString(row.checkout_url),
    durationMinutes: asNumber(row.duration_minutes),
  };
}

// Confirmação e cancelamento administrativos passam pela mesma sincronização do
// webhook. A planilha é atualizada depois que o Supabase decidiu — e uma falha
// do Google não desfaz nem a confirmação nem o cancelamento.
export async function confirmAdminReservation(actorUserId: string, reservationId: string, reason: string) {
  const result = await adminClient().rpc("admin_confirm_reservation", {
    p_actor_id: actorUserId,
    p_reservation_id: reservationId,
    p_reason: reason,
  });
  if (result.error) throw new Error(result.error.message);
  const confirmed = asBoolean(result.data);
  if (confirmed) {
    await syncReservationAfterChange(reservationId, "ADMIN");
    await sendReservationConfirmationEmail(reservationId);
  }
  return confirmed;
}

export async function cancelAdminReservation(actorUserId: string, reservationId: string, reason: string) {
  const result = await adminClient().rpc("admin_cancel_reservation", {
    p_actor_id: actorUserId,
    p_reservation_id: reservationId,
    p_reason: reason,
  });
  if (result.error) throw new Error(result.error.message);
  const cancelled = asBoolean(result.data);
  // Não apaga o histórico: a linha da reserva permanece, com status Cancelada,
  // e as vagas dela saem da lista operacional da turma.
  if (cancelled) await syncReservationAfterChange(reservationId, "CANCELLED");
  return cancelled;
}

// --- Troca de turma de uma reserva confirmada -------------------------------

/**
 * Turmas que a reserva pode receber, já recortadas pelo banco.
 *
 * Lida no momento em que o admin abre o modal, e não junto com a listagem: as
 * vagas restantes mudam a cada reserva confirmada, e o número que importa é o
 * do instante da decisão.
 *
 * O recorte é a agenda inteira — toda experiência publicada, não só a da
 * reserva. Quem decide o que entra na lista é `admin_reservation_session_options`,
 * e quem autoriza a troca continua sendo a RPC de mudança.
 */
export async function getAdminReservationSessionOptions(
  actorUserId: string,
  reservationId: string,
): Promise<ReservationSessionOptions | null> {
  const result = await adminClient().rpc("admin_reservation_session_options", {
    p_actor_id: actorUserId,
    p_reservation_id: reservationId,
  });
  if (result.error) throw new Error(result.error.message);
  const parsed = parseReservationSessionOptions(result.data);
  if (!parsed) return null;
  // Evento especial e agenda regular não se misturam: o banco recusa a troca
  // (EVENT_KIND_MISMATCH) e a lista nem oferece turmas do outro tipo.
  const options = await filterSameKind(sessionKindsFromSupabase(adminClient()), parsed.current?.sessionId, parsed.options, (option) => option.sessionId);
  return { ...parsed, options };
}

/**
 * Move a reserva para outra turma — da mesma experiência ou de outra qualquer.
 *
 * A decisão é toda do Supabase: quando a RPC recusa, ela lança e nada é
 * sincronizado. Quando ela aceita, a mudança já está gravada — e a planilha vem
 * depois, do mesmo jeito que na confirmação e no cancelamento, porque uma falha
 * do Google não pode desfazer uma troca de turma já confirmada no banco.
 *
 * Nenhum e-mail é disparado aqui: o envio de confirmação é uma-vez-por-reserva
 * e já aconteceu. Trocar de turma — inclusive trocando de experiência — não
 * gera cobrança, estorno nem mensagem automática ao cliente. O aviso ao cliente
 * é feito pelo admin, com o texto que ele mesmo escolhe, pelas ações de
 * mensagem que já existem no painel.
 */
export async function changeAdminReservationSession(
  actorUserId: string,
  reservationId: string,
  targetSessionId: string,
  reason: string,
): Promise<SessionChangeResult | null> {
  const result = await adminClient().rpc("admin_change_reservation_session", {
    p_actor_id: actorUserId,
    p_reservation_id: reservationId,
    p_target_session_id: targetSessionId,
    p_reason: reason,
  });
  if (result.error) throw new Error(result.error.message);

  const change = parseSessionChangeResult(result.data);
  if (!change) return null;

  // Guarda final. As duas sincronizações já embrulham tudo e devolvem PENDING em
  // vez de propagar, mas nem uma exceção inesperada de importação pode virar um
  // 500 para uma troca que o Supabase já gravou — o admin leria "falhou" sobre
  // uma reserva que, de fato, mudou de turma.
  await syncReservationSessionChange(reservationId, change.previousSessionId).catch(() => undefined);
  return change;
}

/** Histórico administrativo de trocas de turma da reserva. Nunca é público. */
export async function listAdminReservationSessionChanges(
  actorUserId: string,
  reservationId: string,
): Promise<ReservationSessionChange[]> {
  const result = await adminClient().rpc("admin_list_reservation_session_changes", {
    p_actor_id: actorUserId,
    p_reservation_id: reservationId,
  });
  if (result.error) throw new Error(result.error.message);
  return asRows(result.data).map((row) => ({
    id: asString(row.id),
    createdAt: asString(row.created_at),
    actorUserId: nullableString(row.actor_user_id),
    actorName: asString(row.actor_name),
    previousSessionId: asString(row.previous_session_id),
    previousStartsAt: asString(row.previous_starts_at),
    previousExperienceId: asString(row.previous_experience_id),
    previousExperienceTitle: asString(row.previous_experience_title),
    targetSessionId: asString(row.target_session_id),
    targetStartsAt: asString(row.target_starts_at),
    targetExperienceId: asString(row.target_experience_id),
    targetExperienceTitle: asString(row.target_experience_title),
    experienceChanged: row.experience_changed === true,
    quantity: asNumber(row.quantity),
    unitPriceCents: asNumber(row.unit_price_cents),
    totalCents: asNumber(row.total_cents),
    previousSessionPriceCents: asNumber(row.previous_session_price_cents),
    targetSessionPriceCents: asNumber(row.target_session_price_cents),
    reason: nullableString(row.reason),
  }));
}

export async function getPlatformSettings(): Promise<PlatformSettings> {
  const result = await adminClient()
    .from("platform_settings")
    .select("company_name, whatsapp, email, pix_key, updated_at")
    .eq("singleton", true)
    .maybeSingle();
  if (result.error) throw new Error(result.error.message);
  const row = (result.data ?? {}) as Row;

  return {
    companyName: asString(row.company_name) || "Alma Azul Academy",
    whatsapp: nullableString(row.whatsapp),
    email: nullableString(row.email),
    pixKey: nullableString(row.pix_key),
    infinitePayConfigured: Boolean(process.env.INFINITEPAY_HANDLE?.trim()),
    domain: process.env.NEXT_PUBLIC_SITE_URL?.trim() || null,
    updatedAt: nullableString(row.updated_at),
  };
}

export async function listPaymentAlerts(actorUserId: string): Promise<PaymentAlert[]> {
  const result = await adminClient().rpc("admin_list_payment_alerts", { p_actor_id: actorUserId });
  // Antes da migration não há alerta para mostrar.
  if (result.error?.code === "PGRST202") return [];
  if (result.error) throw new Error(result.error.message);
  return asRows(result.data).map((item) => ({
    id: asString(item.id), alert: asString(item.alert), alertAt: nullableString(item.alertAt),
    reservationId: asString(item.reservationId), publicCode: asString(item.publicCode), status: asString(item.status),
    totalCents: asNumber(item.totalCents), chargedCents: item.chargedCents === null ? null : asNumber(item.chargedCents),
    transactionId: asString(item.transactionId), experienceTitle: asString(item.experienceTitle), startsAt: nullableString(item.startsAt),
  }));
}
