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
 */

import { COUPON_REJECTIONS, couponRejectionMessage, isValidCouponCode, normalizeCouponCode, type CouponRejection } from "./rules.ts";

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
  | { ok: false; reason: PreviewRejection | "TEMPORARY" | "INVALID_REQUEST" | "DISABLED"; message: string; minQuantity?: number };

export type PreviewResponse = { status: number; body: PreviewBody };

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
  // Formato impossível: nem consulta o banco.
  if (!isValidCouponCode(code)) return { ok: false, response: rejected("COUPON_NOT_FOUND") };
  return { ok: true, value: { sessionId: value.sessionId, quantity: value.quantity, code } };
}

function rejected(reason: PreviewRejection, minQuantity?: number): PreviewResponse {
  const message = reason === "SESSION_UNAVAILABLE" ? PREVIEW_MESSAGES.SESSION_UNAVAILABLE : couponRejectionMessage(reason, minQuantity);
  return { status: 422, body: { ok: false, reason, message, ...(reason === "COUPON_MIN_QUANTITY" && minQuantity ? { minQuantity } : {}) } };
}

export function temporaryFailure(): PreviewResponse {
  return { status: 503, body: { ok: false, reason: "TEMPORARY", message: PREVIEW_MESSAGES.TEMPORARY } };
}

const isCount = (value: unknown, min = 0): value is number => typeof value === "number" && Number.isInteger(value) && value >= min;

/**
 * Converte a resposta de `preview_coupon`. Qualquer coisa fora do formato — ou
 * contas que não fecham — vira falha passageira: a tela nunca mostra um
 * desconto que o banco não confirmou por inteiro.
 */
export function previewFromDatabase(data: unknown, request: PreviewRequest): PreviewResponse {
  if (!data || typeof data !== "object") return temporaryFailure();
  const row = data as Record<string, unknown>;
  if (row.ok === false) {
    const reason = String(row.reason ?? "");
    if (reason === "SESSION_UNAVAILABLE") return rejected("SESSION_UNAVAILABLE");
    if (!(COUPON_REJECTIONS as readonly string[]).includes(reason)) return temporaryFailure();
    return rejected(reason as CouponRejection, isCount(row.minQuantity, 1) ? row.minQuantity : undefined);
  }
  if (row.ok !== true) return temporaryFailure();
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
  if (!consistent) return temporaryFailure();
  return { status: 200, body: { ok: true, coupon: coupon as CouponPreview } };
}

type Rpc = (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string } | null }>;

/** A prévia inteira: pedido → banco → resposta. Erro do banco ou da rede vira 503. */
export async function previewCoupon(body: unknown, checkoutEnabled: boolean, rpc: Rpc | null): Promise<PreviewResponse> {
  if (!checkoutEnabled) return { status: 404, body: { ok: false, reason: "DISABLED", message: PREVIEW_MESSAGES.DISABLED } };
  const parsed = parsePreviewRequest(body);
  if (!parsed.ok) return parsed.response;
  if (!rpc) return temporaryFailure();
  try {
    const { data, error } = await rpc("preview_coupon", { p_session_id: parsed.value.sessionId, p_quantity: parsed.value.quantity, p_code: parsed.value.code });
    if (error) return temporaryFailure();
    return previewFromDatabase(data, parsed.value);
  } catch {
    return temporaryFailure();
  }
}
