import type { ReservationStatus } from "@/lib/reservations/types";
import type { ExperienceEditorial } from "@/lib/editorial/experience";

export const SESSION_STATUSES = ["OPEN", "CLOSED", "CANCELLED"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

// Estado de exibição de uma sessão, incluindo ARCHIVED. Não usar para o
// formulário de criação/edição: arquivar e restaurar têm RPCs próprias
// com suas regras de negócio, então o status de arquivamento nunca deve
// ser enviado pelo formulário genérico.
export const SESSION_LIFECYCLE_STATUSES = [...SESSION_STATUSES, "ARCHIVED"] as const;
export type SessionLifecycleStatus = (typeof SESSION_LIFECYCLE_STATUSES)[number];

export const SESSION_FILTERS = ["ACTIVE", "ARCHIVED", "ALL"] as const;
export type SessionFilter = (typeof SESSION_FILTERS)[number];

// Filtros da listagem administrativa de sessões. O status vai além de
// SESSION_FILTERS (usado pela RPC) porque a tela também recorta por status
// operacional; a conversão para o filtro da RPC fica em session-filters.ts.
export const SESSION_STATUS_FILTERS = ["ACTIVE", "OPEN", "CLOSED", "CANCELLED", "ARCHIVED", "ALL"] as const;
export type SessionStatusFilter = (typeof SESSION_STATUS_FILTERS)[number];

export const SESSION_PERIOD_FILTERS = ["ALL", "UPCOMING", "PAST", "TODAY"] as const;
export type SessionPeriodFilter = (typeof SESSION_PERIOD_FILTERS)[number];

export const SESSION_SORTS = ["UPCOMING", "RECENT", "OLDEST"] as const;
export type SessionSort = (typeof SESSION_SORTS)[number];

export type AdminSessionFilters = {
  query: string;
  status: SessionStatusFilter;
  experienceId: string;
  /** Slug da base (`?base=`). Vazio = todas as bases. */
  base: string;
  period: SessionPeriodFilter;
  from: string;
  to: string;
  sort: SessionSort;
};

// COMING_SOON: aparece no site como "em breve", sem agenda nem reserva.
export const EXPERIENCE_STATUSES = ["DRAFT", "PUBLISHED", "COMING_SOON", "ARCHIVED"] as const;
export type ExperienceStatus = (typeof EXPERIENCE_STATUSES)[number];

export const ADMIN_ROLES = ["ADMIN", "OPERATOR"] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

// Equipe com login: os papéis administrativos mais o instrutor, que só opera a
// Lista de Presença. O papel vem sempre de `admin_users`, nunca do cliente.
export const STAFF_ROLES = [...ADMIN_ROLES, "INSTRUCTOR"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export const PAYMENT_STATUSES = ["PENDING", "PAID", "PAID_AFTER_EXPIRATION", "NOT_PAID"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export type AdminProfile = {
  userId: string;
  email: string;
  displayName: string;
  role: AdminRole;
};

export type AdminContext = {
  profile: AdminProfile;
};

export type StaffProfile = Omit<AdminProfile, "role"> & { role: StaffRole };

export type StaffContext = {
  profile: StaffProfile;
};

export type AdminDashboardMetrics = {
  nextSession: {
    id: string;
    experienceTitle: string;
    startsAt: string;
    remainingSpots: number;
  } | null;
  futureSessions: number;
  confirmedReservations: number;
  preReservations: number;
  expectedRevenueCents: number;
  confirmedRevenueCents: number;
  totalParticipants: number;
  totalReservations: number;
  averageOccupancyRate: number;
  topExperience: string | null;
  monthlyRevenueCents: number;
  averageTicketCents: number;
  revenueByMonth: Array<{ month: string; revenueCents: number }>;
  paymentReview: PaymentReviewCounters;
  lastUpdatedAt: string | null;
};

/**
 * Contadores de "Pagamentos para revisar".
 *
 * Existem para eliminar a conferência manual do extrato da InfinitePay: qualquer
 * número diferente de zero aqui é uma situação que precisa de olho humano.
 */
export type PaymentReviewCounters = {
  /** Reservas não confirmadas com algum sinal de pagamento. */
  needsReview: number;
  /** Pagamento aprovado sem vaga disponível. Nunca some sozinho. */
  approvedNoCapacity: number;
  /** Pagamento identificado depois do início da turma. Nunca confirma sozinho. */
  paidAfterSessionStart: number;
  /** Pré-reservas seguras na janela de segurança neste instante. */
  onHold: number;
  /** Webhooks respondidos com erro HTTP nos últimos 7 dias. */
  webhookFailures: number;
  /** Webhooks recebidos que não casaram com nenhuma reserva. */
  orphanWebhooks: number;
};

/** Motivo pelo qual uma reserva entrou na fila de revisão. */
export type PaymentReviewReason =
  | "PAID_AFTER_SESSION_START"
  | "APPROVED_NO_CAPACITY"
  | "PAID_NOT_CONFIRMED"
  | "AMOUNT_MISMATCH"
  | "HOLD_EXHAUSTED"
  | "RECONCILIATION_FAILING"
  | "EXPIRED_WITH_PAYMENT_SIGNAL";

export type PaymentReviewItem = {
  reservationId: string;
  publicCode: string;
  status: ReservationStatus;
  paymentStatus: string;
  reason: PaymentReviewReason | null;
  quantity: number;
  totalCents: number;
  createdAt: string;
  originalExpiresAt: string | null;
  expiresAt: string | null;
  paymentHoldUntil: string | null;
  reconciliationAttempts: number;
  lastReconciledAt: string | null;
  lastReconciliationCode: string | null;
  sessionId: string;
  startsAt: string;
  experienceTitle: string;
  availableSpots: number;
  lastEventAt: string | null;
};

export type PaymentReviewOrphanWebhook = {
  receivedAt: string;
  requestId: string;
  step: string;
  outcome: string | null;
  httpStatus: number | null;
  errorCode: string | null;
  /** Já chega mascarado do banco: só as pontas do identificador. */
  orderIdMasked: string | null;
};

export type PaymentReviewReport = {
  items: PaymentReviewItem[];
  orphanWebhooks: PaymentReviewOrphanWebhook[];
  webhookFailures: number;
  generatedAt: string | null;
};

export type AdminExperience = {
  id: string;
  slug: string;
  title: string;
  summary: string;
  description: string;
  durationMinutes: number;
  priceCents: number;
  defaultCapacity: number;
  status: ExperienceStatus;
  imageUrl: string | null;
  displayOrder: number;
  editorialContent: ExperienceEditorial;
  sessionsCount: number;
  createdAt: string;
  updatedAt: string;
  /** Ausentes enquanto a migration multi-base não estiver aplicada (tudo é Lago Norte). */
  baseId?: string | null;
  baseSlug?: string | null;
  baseName?: string | null;
  isExclusive?: boolean;
};

export type AdminBase = {
  id: string;
  slug: string;
  name: string;
  status: "ACTIVE" | "COMING_SOON" | "INACTIVE";
  locationLabel: string;
  partnerName: string | null;
  displayOrder: number;
};

export type AdminBaseDashboard = Omit<AdminDashboardMetrics, "paymentReview"> & {
  experiencesCount: number;
  sessionsCount: number;
  cancelledReservations: number;
  upcomingSessions: Array<{
    id: string;
    experienceTitle: string;
    startsAt: string;
    status: string;
    capacity: number;
    remainingSpots: number;
  }>;
};

export type AdminSession = {
  id: string;
  experienceId: string;
  experienceTitle: string;
  startsAt: string;
  durationMinutes: number;
  priceCents: number;
  capacity: number;
  remainingSpots: number;
  reservationsCount: number;
  status: SessionLifecycleStatus;
  internalNotes: string | null;
  createdAt: string;
  updatedAt: string;
  participants: Array<{ id: string; name: string; quantity: number; status: ReservationStatus }>;
};

export type AdminReservation = {
  id: string;
  publicCode: string;
  status: ReservationStatus;
  fullName: string;
  cpfLast4: string;
  phone: string;
  email: string;
  quantity: number;
  totalCents: number;
  notes: string | null;
  expiresAt: string;
  paymentProvider: string | null;
  providerReference: string | null;
  paymentStatus: PaymentStatus;
  confirmedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
  sessionId: string;
  startsAt: string;
  experienceId: string;
  experienceTitle: string;
};

export type AdminReservationDetails = AdminReservation & {
  unitPriceCents: number;
  checkoutUrl: string | null;
  durationMinutes: number;
};

export type AdminReservationFilters = {
  date: string;
  /** Slug da base (`?base=`), aplicado sobre a experiência da reserva. */
  base: string;
  experienceId: string;
  status: ReservationStatus | "";
  name: string;
  phone: string;
  cpf: string;
  sessionId: string;
  paymentStatus: PaymentStatus | "";
  query: string;
  sort: "recent" | "oldest" | "session";
};

export type PlatformSettings = {
  companyName: string;
  whatsapp: string | null;
  email: string | null;
  pixKey: string | null;
  infinitePayConfigured: boolean;
  domain: string | null;
  updatedAt: string | null;
};

export type AdminSessionInput = {
  experienceId: string;
  startsAt: string;
  durationMinutes: number;
  priceCents: number;
  capacity: number;
  status: SessionStatus;
  internalNotes: string;
};

export type AdminExperienceInput = {
  /** Obrigatória: nenhuma experiência é criada ou salva sem base explícita. */
  baseId: string;
  title: string;
  summary: string;
  description: string;
  durationMinutes: number;
  priceCents: number;
  defaultCapacity: number;
  status: ExperienceStatus;
  imageUrl: string;
  displayOrder: number;
  editorialContent: ExperienceEditorial;
};

/** Pagamento que precisa de conferência humana (`payment_references.alert`). */
export type PaymentAlert = {
  id: string; alert: string; alertAt: string | null; reservationId: string; publicCode: string; status: string;
  totalCents: number; chargedCents: number | null; transactionId: string; experienceTitle: string; startsAt: string | null;
};
