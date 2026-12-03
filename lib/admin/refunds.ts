/**
 * Estornos registrados à mão pelo administrador principal (Correção B).
 *
 * A InfinitePay não estorna nem informa estornos pela API, e o `payment_check`
 * continua dizendo `paid=true` depois de um estorno. Por isso o único estorno que o
 * site conhece é o que alguém conferiu no extrato ou no comprovante e registrou
 * aqui. O registro só acrescenta: corrigir é anular com outro registro.
 */

import { getSupabaseAdminClient } from "@/lib/supabase/server";

export type LedgerPayment = {
  transactionId: string;
  amountCents: number;
  confirmed: boolean;
  firstSeenAt: string;
  origin: string;
  refundedCents: number;
};

export type RefundEntry = {
  id: string;
  kind: "REFUND" | "VOID";
  transactionId: string;
  amountCents: number;
  refundedAt: string | null;
  reason: string;
  evidence: string | null;
  voidsRefundId: string | null;
  voided: boolean;
  recordedAt: string;
};

export type RefundState = "NONE" | "PARTIAL" | "FULL";

export type ReservationPayments = { refundState: RefundState; payments: LedgerPayment[]; refunds: RefundEntry[] };

export type LoosePayment = {
  reservationId: string;
  publicCode: string;
  status: string;
  transactionId: string;
  amountCents: number;
  refundedCents: number;
  origin: string;
  firstSeenAt: string;
};

export type CashSummary = {
  grossCents: number;
  refundedCents: number;
  netCents: number;
  monthGrossCents: number;
  monthRefundedCents: number;
  /** Confirmadas pelo painel sem dinheiro da InfinitePay registrado: fora do bruto. */
  manualOnlyCount: number;
  looseCount: number;
  looseCents: number;
  loose: LoosePayment[];
  confirmedFullyRefunded: Array<{ reservationId: string; publicCode: string; totalCents: number }>;
};

export type RefundInput = {
  transactionId: string;
  amountCents: number;
  confirmAmountCents: number;
  refundedAt: string;
  reason: string;
  evidence: string;
  idempotencyKey: string;
};

export type VoidInput = { reason: string; idempotencyKey: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TRANSACTION = /^[A-Za-z0-9._:-]{1,128}$/;
/** E-mail, CPF ou telefone não pertencem ao comprovante registrado: ele fica na auditoria. */
// Só formatos inequívocos: códigos de transação e NSU longos não podem ser barrados.
const PERSONAL_DATA = /[^\s@]+@[^\s@]+\.[^\s@]+|\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\(\d{2}\)\s?\d{4,5}-?\d{4}/;

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const integer = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) ? value : Number.NaN);

export type ParseResult<T> = { ok: true; value: T } | { ok: false; message: string };

/** Converte "70", "70,5", "70,50" ou "1.070,00" em centavos. Nada além disso. */
export function parseReaisToCents(value: string): number | null {
  const clean = value.trim().replace(/^R\$\s*/i, "");
  if (!/^\d{1,3}(\.\d{3})*(,\d{1,2})?$|^\d+(,\d{1,2})?$/.test(clean)) return null;
  const [whole, cents = ""] = clean.replace(/\./g, "").split(",");
  const total = Number(whole) * 100 + Number(cents.padEnd(2, "0"));
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

export function parseRefundInput(body: unknown, now = Date.now()): ParseResult<RefundInput> {
  const row = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const transactionId = text(row.transactionId);
  const amountCents = integer(row.amountCents);
  const confirmAmountCents = integer(row.confirmAmountCents);
  const refundedAt = text(row.refundedAt);
  const reason = text(row.reason);
  const evidence = text(row.evidence);
  const idempotencyKey = text(row.idempotencyKey);
  if (!TRANSACTION.test(transactionId)) return { ok: false, message: "Escolha a transação estornada." };
  if (!(amountCents > 0) || amountCents > 10_000_000) return { ok: false, message: "Informe o valor estornado." };
  if (confirmAmountCents !== amountCents) return { ok: false, message: "O valor digitado na confirmação não é igual ao valor estornado." };
  const when = Date.parse(refundedAt);
  if (!refundedAt || Number.isNaN(when)) return { ok: false, message: "Informe a data e a hora do estorno, como aparecem na InfinitePay." };
  if (when > now + 5 * 60_000) return { ok: false, message: "A data do estorno não pode estar no futuro." };
  if (reason.length < 3 || reason.length > 500) return { ok: false, message: "Descreva o motivo em 3 a 500 caracteres." };
  if (evidence.length < 3 || evidence.length > 300) return { ok: false, message: "Identifique o comprovante ou a linha do extrato em 3 a 300 caracteres." };
  if (PERSONAL_DATA.test(evidence) || PERSONAL_DATA.test(reason)) {
    return { ok: false, message: "Não inclua e-mail, CPF ou telefone do cliente. Use o código do estorno, a data e o valor." };
  }
  if (!UUID.test(idempotencyKey)) return { ok: false, message: "Recarregue a página e tente de novo." };
  return { ok: true, value: { transactionId, amountCents, confirmAmountCents, refundedAt: new Date(when).toISOString(), reason, evidence, idempotencyKey } };
}

export function parseVoidInput(body: unknown): ParseResult<VoidInput> {
  const row = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const reason = text(row.reason);
  const idempotencyKey = text(row.idempotencyKey);
  if (reason.length < 3 || reason.length > 500) return { ok: false, message: "Descreva por que o registro está errado em 3 a 500 caracteres." };
  if (PERSONAL_DATA.test(reason)) return { ok: false, message: "Não inclua e-mail, CPF ou telefone do cliente." };
  if (!UUID.test(idempotencyKey)) return { ok: false, message: "Recarregue a página e tente de novo." };
  return { ok: true, value: { reason, idempotencyKey } };
}

/** Tradução das recusas do banco. O código vem na mensagem da exceção. */
const DATABASE_MESSAGES: Array<[string, number, string]> = [
  ["ADMIN_FORBIDDEN", 403, "Só o administrador principal registra estornos."],
  ["AMOUNT_NOT_CONFIRMED", 400, "O valor digitado na confirmação não é igual ao valor estornado."],
  ["REFUND_EXCEEDS_PAYMENT", 409, "O total estornado passaria do valor pago nesta transação."],
  ["TRANSACTION_NOT_IN_RESERVATION", 404, "Esta transação não pertence a esta reserva."],
  ["REFUND_BEFORE_PAYMENT", 400, "A data do estorno é anterior ao pagamento."],
  ["INVALID_REFUND_DATE", 400, "A data do estorno não pode estar no futuro."],
  ["IDEMPOTENCY_CONFLICT", 409, "Este envio já foi usado para outro registro. Recarregue a página."],
  ["REFUND_ALREADY_VOIDED", 409, "Este registro já foi anulado."],
  ["REFUND_NOT_FOUND", 404, "Registro de estorno não encontrado."],
  ["RESERVATION_NOT_FOUND", 404, "Reserva não encontrada."],
  ["EVIDENCE_REQUIRED", 400, "Identifique o comprovante ou a linha do extrato."],
  ["REASON_REQUIRED", 400, "Descreva o motivo."],
];

export function refundDatabaseError(error: { message?: string; code?: string } | null) {
  const message = error?.message ?? "";
  const hit = DATABASE_MESSAGES.find(([code]) => message.includes(code));
  return hit ? { status: hit[1], message: hit[2] } : { status: 503, message: "Não foi possível registrar agora. Nada foi gravado; tente de novo." };
}

const num = (value: unknown) => (typeof value === "number" ? value : Number(value ?? 0)) || 0;
const str = (value: unknown) => (typeof value === "string" ? value : "");
const rows = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object") : []);

export function parseReservationPayments(value: unknown): ReservationPayments {
  const row = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const state = str(row.refundState);
  return {
    refundState: state === "FULL" || state === "PARTIAL" ? state : "NONE",
    payments: rows(row.payments).map((item) => ({
      transactionId: str(item.transactionId), amountCents: num(item.amountCents), confirmed: item.confirmed === true,
      firstSeenAt: str(item.firstSeenAt), origin: str(item.origin), refundedCents: num(item.refundedCents),
    })),
    refunds: rows(row.refunds).map((item) => ({
      id: str(item.id), kind: item.kind === "VOID" ? "VOID" : "REFUND", transactionId: str(item.transactionId),
      amountCents: num(item.amountCents), refundedAt: str(item.refundedAt) || null, reason: str(item.reason),
      evidence: str(item.evidence) || null, voidsRefundId: str(item.voidsRefundId) || null, voided: item.voided === true,
      recordedAt: str(item.recordedAt),
    })),
  };
}

export function parseCashSummary(value: unknown): CashSummary {
  const row = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    grossCents: num(row.grossCents), refundedCents: num(row.refundedCents), netCents: num(row.netCents),
    monthGrossCents: num(row.monthGrossCents), monthRefundedCents: num(row.monthRefundedCents),
    manualOnlyCount: num(row.manualOnlyCount),
    looseCount: num(row.looseCount), looseCents: num(row.looseCents),
    loose: rows(row.loose).map((item) => ({
      reservationId: str(item.reservationId), publicCode: str(item.publicCode), status: str(item.status),
      transactionId: str(item.transactionId), amountCents: num(item.amountCents), refundedCents: num(item.refundedCents),
      origin: str(item.origin), firstSeenAt: str(item.firstSeenAt),
    })),
    confirmedFullyRefunded: rows(row.confirmedFullyRefunded).map((item) => ({
      reservationId: str(item.reservationId), publicCode: str(item.publicCode), totalCents: num(item.totalCents),
    })),
  };
}

/** Função ainda não criada no banco (migration não aplicada): a seção some, sem alarme falso. */
const MISSING_FUNCTION = "PGRST202";

/**
 * undefined = migration ainda não aplicada (a seção não aparece).
 * null = leitura indisponível: o painel avisa e nunca mostra isso como "sem estornos".
 */
export async function getReservationPayments(actorUserId: string, reservationId: string): Promise<ReservationPayments | null | undefined> {
  const admin = getSupabaseAdminClient();
  if (!admin) return null;
  const result = await admin.rpc("admin_reservation_payments", { p_actor_id: actorUserId, p_reservation_id: reservationId });
  if (result.error) return result.error.code === MISSING_FUNCTION ? undefined : null;
  return parseReservationPayments(result.data);
}

export async function getCashSummary(actorUserId: string): Promise<CashSummary | null | undefined> {
  const admin = getSupabaseAdminClient();
  if (!admin) return null;
  const result = await admin.rpc("admin_payment_cash_summary", { p_actor_id: actorUserId, p_limit: 20 });
  if (result.error) return result.error.code === MISSING_FUNCTION ? undefined : null;
  return parseCashSummary(result.data);
}

export const PAYMENT_ORIGIN_LABELS: Record<string, string> = {
  PAYMENT_CONFIRMED: "Confirmou a reserva",
  PAYMENT_CONFIRMED_RECONCILED: "Confirmou a reserva (reconciliado)",
  PAYMENT_CONFIRMED_MANUAL: "Confirmação manual",
  PAYMENT_AFTER_EXPIRATION: "Pago depois de expirar",
  PAYMENT_AFTER_EXPIRATION_NO_CAPACITY: "Pago sem vaga",
  PAYMENT_AFTER_SESSION_START: "Pago depois do início",
  PAYMENT_AMOUNT_MISMATCH: "Valor divergente",
  PAYMENT_REFUNDED_NOT_CONFIRMED: "Aviso de transação já estornada",
  PAYMENT_REFERENCE_APPROVED: "Pagamento extra (não confirmou)",
  PAYMENT_REFERENCE_PENDING: "Transação ainda não verificada",
};
