/**
 * Prévia pública do cupom ("Tem um cupom de desconto?" → Aplicar).
 *
 * O navegador manda sessão, quantidade e código; quem decide é o banco
 * (`preview_coupon`, só service_role). A prévia é informativa: nada é
 * reservado, nenhum uso é contado, e o checkout confere tudo de novo
 * (`begin_reservation_checkout_with_coupon`) antes de criar o link. O valor
 * cobrado é sempre o que o checkout gravar, nunca o que a prévia mostrou.
 *
 * Com `COUPONS_CHECKOUT_ENABLED` desligada a rota responde 404 e nem chega ao
 * banco — o formulário também não mostra o campo.
 *
 * Limite de tentativas: a prévia passa por `preview_coupon_limited`, que conta
 * o pedido no balde da origem, confere e registra a recusa na mesma transação
 * (`./rate-limit.ts`). Acima do limite: 429 com `Retry-After`. Sem o limite
 * (origem desconhecida na Vercel, função ausente, banco fora): 503, nunca uma
 * prévia sem proteção.
 */

import { RATE_LIMIT_MESSAGES, rateLimitedMessage, retryAfterFrom } from "./rate-limit.ts";
import { COUPON_INVALID_PUBLIC_MESSAGE, COUPON_REJECTIONS, couponRejectionMessage, isValidCouponCode, normalizeCouponCode, publicCouponReason, type CouponRejection } from "./rules.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const PREVIEW_QUANTITY_MAX = 20;

export type CouponPreview = {
  code: string;
  percentOff: number;
  minQuantity: number;
  quantity: number;
  originalUnitPriceCents: number;
  unitPriceCents: number;
  originalTotalCents: number;
  discountCents: number;
  totalCents: number;
};

/** Motivos que a tela conhece: os do cupom, a turma fechada e a falha passageira. */
export type PreviewRejection = CouponRejection | "SESSION_UNAVAILABLE";

export type PreviewBody =
  | { ok: true; coupon: CouponPreview }
  | { ok: false; reason: PreviewRejection | "TEMPORARY" | "INVALID_REQUEST" | "DISABLED" | "RATE_LIMITED"; message: string; minQuantity?: number; retryAfterSeconds?: number };

/**
 * `log` é só para o servidor: o motivo exato (inclusive "inativo") e a causa de
 * uma falha. Nunca leva código do cupom, IP, CPF ou sessão.
 */
export type PreviewLog = { event: "PREVIEW_REJECTED" | "PREVIEW_UNAVAILABLE" | "PREVIEW_RATE_LIMITED"; reason?: string; cause?: string };
export type PreviewResponse = { status: number; body: PreviewBody; log?: PreviewLog; retryAfterSeconds?: number };

export const PREVIEW_MESSAGES = {
  SESSION_UNAVAILABLE: "Esta turma não está mais disponível para reserva.",
  TEMPORARY: "Não foi possível validar o cupom agora. Confira sua conexão e tente de novo.",
  INVALID_REQUEST: "Não foi possível validar o cupom. Atualize a página e tente de novo.",
  DISABLED: "Cupons indisponíveis no momento.",
  EMPTY: "Digite o código do cupom.",
} as const;

export type PreviewRequest = { sessionId: string; quantity: number; code: string };

/** Pedido de prévia válido, ou a resposta pronta para um pedido malformado. */
export function parsePreviewRequest(body: unknown): { ok: true; value: PreviewRequest } | { ok: false; response: PreviewResponse } {
  const value = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const invalid = { ok: false as const, response: { status: 400, body: { ok: false as const, reason: "INVALID_REQUEST" as const, message: PREVIEW_MESSAGES.INVALID_REQUEST } } };
  if (typeof value.sessionId !== "string" || !UUID_PATTERN.test(value.sessionId)) return invalid;
  if (typeof value.quantity !== "number" || !Number.isInteger(value.quantity) || value.quantity < 1 || value.quantity > PREVIEW_QUANTITY_MAX) return invalid;
  if (typeof value.couponCode !== "string") return invalid;
  const code = normalizeCouponCode(value.couponCode);
  if (!code) return { ok: false, response: { status: 422, body: { ok: false, reason: "COUPON_NOT_FOUND", message: PREVIEW_MESSAGES.EMPTY } } };
  // Formato impossível: nem consulta o banco, e responde como um código inexistente.
  if (!isValidCouponCode(code)) return { ok: false, response: { status: 422, body: { ok: false, reason: "COUPON_NOT_FOUND", message: COUPON_INVALID_PUBLIC_MESSAGE } } };
  return { ok: true, value: { sessionId: value.sessionId, quantity: value.quantity, code } };
}

function rejected(reason: PreviewRejection, minQuantity?: number): PreviewResponse {
  if (reason === "SESSION_UNAVAILABLE") {
    return { status: 422, body: { ok: false, reason, message: PREVIEW_MESSAGES.SESSION_UNAVAILABLE }, log: { event: "PREVIEW_REJECTED", reason } };
  }
  const visible = publicCouponReason(reason);
  return {
    status: 422,
    body: { ok: false, reason: visible, message: couponRejectionMessage(visible, minQuantity), ...(visible === "COUPON_MIN_QUANTITY" && minQuantity ? { minQuantity } : {}) },
    log: { event: "PREVIEW_REJECTED", reason },
  };
}

export function temporaryFailure(cause = "UNKNOWN"): PreviewResponse {
  return { status: 503, body: { ok: false, reason: "TEMPORARY", message: PREVIEW_MESSAGES.TEMPORARY }, log: { event: "PREVIEW_UNAVAILABLE", cause } };
}

/** Limite de tentativas indisponível: sem prévia, e o cliente pode reservar sem desconto. */
export function rateLimitUnavailable(cause: string): PreviewResponse {
  return { status: 503, body: { ok: false, reason: "TEMPORARY", message: RATE_LIMIT_MESSAGES.UNAVAILABLE }, log: { event: "PREVIEW_UNAVAILABLE", cause } };
}

const isCount = (value: unknown, min = 0): value is number => typeof value === "number" && Number.isInteger(value) && value >= min;

/**
 * Converte a resposta de `preview_coupon`. Qualquer coisa fora do formato — ou
 * contas que não fecham — vira falha passageira: a tela nunca mostra um
 * desconto que o banco não confirmou por inteiro.
 */
export function previewFromDatabase(data: unknown, request: PreviewRequest): PreviewResponse {
  if (!data || typeof data !== "object") return temporaryFailure("MALFORMED_RESPONSE");
  const row = data as Record<string, unknown>;
  if (row.ok === false && row.reason === "RATE_LIMITED") {
    const retryAfterSeconds = retryAfterFrom(row.retryAfterSeconds);
    if (!retryAfterSeconds) return rateLimitUnavailable("MALFORMED_RESPONSE");
    return {
      status: 429,
      retryAfterSeconds,
      body: { ok: false, reason: "RATE_LIMITED", message: rateLimitedMessage(retryAfterSeconds), retryAfterSeconds },
      log: { event: "PREVIEW_RATE_LIMITED", reason: row.limit === "REJECTIONS" ? "REJECTIONS" : "REQUESTS" },
    };
  }
  if (row.ok === false) {
    const reason = String(row.reason ?? "");
    if (reason === "SESSION_UNAVAILABLE") return rejected("SESSION_UNAVAILABLE");
    if (!(COUPON_REJECTIONS as readonly string[]).includes(reason)) return temporaryFailure("UNKNOWN_REASON");
    return rejected(reason as CouponRejection, isCount(row.minQuantity, 1) ? row.minQuantity : undefined);
  }
  if (row.ok !== true) return temporaryFailure("MALFORMED_RESPONSE");
  const coupon = {
    code: row.code, percentOff: row.percentOff, minQuantity: row.minQuantity, quantity: row.quantity,
    originalUnitPriceCents: row.originalUnitPriceCents, unitPriceCents: row.unitPriceCents,
    originalTotalCents: row.originalTotalCents, discountCents: row.discountCents, totalCents: row.totalCents,
  };
  const consistent = typeof coupon.code === "string" && coupon.code === request.code
    && isCount(coupon.percentOff, 1) && coupon.percentOff <= 99
    && isCount(coupon.minQuantity, 1)
    && coupon.quantity === request.quantity
    && isCount(coupon.originalUnitPriceCents, 1) && isCount(coupon.unitPriceCents, 1)
    && coupon.unitPriceCents < coupon.originalUnitPriceCents
    && coupon.originalTotalCents === coupon.originalUnitPriceCents * request.quantity
    && coupon.totalCents === coupon.unitPriceCents * request.quantity
    && coupon.discountCents === (coupon.originalTotalCents as number) - (coupon.totalCents as number);
  if (!consistent) return temporaryFailure("INCONSISTENT_VALUES");
  return { status: 200, body: { ok: true, coupon: coupon as CouponPreview } };
}

type Rpc = (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string; code?: string } | null }>;

/** Código técnico do erro (Postgres/PostgREST), nunca a mensagem, que pode conter dados. */
function errorCause(error: { code?: string }) {
  return typeof error.code === "string" && /^[A-Z0-9]{1,12}$/.test(error.code) ? `DATABASE_${error.code}` : "DATABASE_ERROR";
}

/**
 * A prévia inteira: pedido → limite + banco → resposta. Erro do banco ou da
 * rede vira 503. `client`: o identificador da origem (`couponClientIdentifier`);
 * null = limite indisponível.
 */
export async function previewCoupon(body: unknown, checkoutEnabled: boolean, rpc: Rpc | null, client: string | null): Promise<PreviewResponse> {
  if (!checkoutEnabled) return { status: 404, body: { ok: false, reason: "DISABLED", message: PREVIEW_MESSAGES.DISABLED } };
  const parsed = parsePreviewRequest(body);
  if (!parsed.ok) return parsed.response;
  if (!rpc) return temporaryFailure("NOT_CONFIGURED");
  if (!client) return rateLimitUnavailable("NO_CLIENT_ADDRESS");
  try {
    const { data, error } = await rpc("preview_coupon_limited", { p_client: client, p_session_id: parsed.value.sessionId, p_quantity: parsed.value.quantity, p_code: parsed.value.code });
    // Sem a função do limite (migration ausente) ou banco fora: nada de prévia sem proteção.
    if (error) return rateLimitUnavailable(errorCause(error));
    return previewFromDatabase(data, parsed.value);
  } catch {
    return temporaryFailure("NETWORK");
  }
}
