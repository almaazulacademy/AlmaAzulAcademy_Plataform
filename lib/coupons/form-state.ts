/**
 * Estado do campo "Tem um cupom de desconto?" no formulário de reserva.
 *
 * Regras que a tela segue (e que os testes fixam):
 * - o desconto só aparece depois que o servidor confirma (`/api/coupons/preview`),
 *   e só vale para a quantidade que foi conferida. Mudou a quantidade, a prévia
 *   deixa de valer e é conferida de novo; enquanto isso, nada de reservar;
 * - uma prévia que não vale mais nunca é mostrada como desconto garantido;
 * - código digitado e não aplicado, recusado ou com falha na conferência
 *   bloqueia o envio: o cliente aplica, corrige ou remove — nunca paga o preço
 *   cheio achando que tinha desconto;
 * - só o código vai para `POST /api/reservations`; valores são do banco;
 * - trocar ou remover o cupom depois de um envio começa uma tentativa nova
 *   (outra chave de idempotência): a anterior nunca muda de cupom nem de valor.
 */

import type { CouponPreview } from "./public-preview.ts";
import { normalizeCouponCode } from "./rules.ts";

export type CouponFieldState =
  | { kind: "IDLE" }
  | { kind: "CHECKING"; code: string; quantity: number }
  | { kind: "APPLIED"; coupon: CouponPreview }
  | { kind: "REJECTED"; code: string; quantity: number; reason: string; message: string; minQuantity?: number }
  | { kind: "ERROR"; code: string; quantity: number; message: string };

export const COUPON_FORM_MESSAGES = {
  CHECKING: "Aguarde a conferência do cupom.",
  NOT_APPLIED: "Clique em Aplicar para validar o cupom, ou apague o código para reservar sem desconto.",
  REJECTED: "O cupom não foi aplicado. Corrija o código ou remova o cupom para reservar sem desconto.",
  STALE: "A quantidade mudou: confirme o novo total do cupom antes de reservar.",
  TEMPORARY: "Não foi possível validar o cupom agora. Confira sua conexão e tente de novo.",
  FORM_ALERT: "Revise o cupom de desconto antes de reservar.",
} as const;

/** A prévia confirmada para esta quantidade, ou null. Só ela vira desconto na tela. */
export function freshPreview(state: CouponFieldState, quantity: number): CouponPreview | null {
  return state.kind === "APPLIED" && state.coupon.quantity === quantity ? state.coupon : null;
}

/** O que mandar no envio: o código (ou nada), ou o motivo para não enviar ainda. */
export function couponSubmission(state: CouponFieldState, draft: string, quantity: number): { ok: true; code: string | null } | { ok: false; message: string } {
  const typed = normalizeCouponCode(draft);
  if (state.kind === "CHECKING") return { ok: false, message: COUPON_FORM_MESSAGES.CHECKING };
  if (state.kind === "APPLIED") {
    if (state.coupon.quantity !== quantity) return { ok: false, message: COUPON_FORM_MESSAGES.STALE };
    if (typed && typed !== state.coupon.code) return { ok: false, message: COUPON_FORM_MESSAGES.NOT_APPLIED };
    return { ok: true, code: state.coupon.code };
  }
  if (state.kind === "REJECTED") return { ok: false, message: COUPON_FORM_MESSAGES.REJECTED };
  if (state.kind === "ERROR") return { ok: false, message: COUPON_FORM_MESSAGES.TEMPORARY };
  if (typed) return { ok: false, message: COUPON_FORM_MESSAGES.NOT_APPLIED };
  return { ok: true, code: null };
}

/**
 * A chave do envio. `sentCoupon` é o cupom do último envio (`undefined` se
 * nada foi enviado). Cupom diferente do último envio → chave nova: a tentativa
 * anterior fica como foi e vence sozinha se não for paga.
 */
export function attemptKey(currentKey: string, sentCoupon: string | null | undefined, code: string | null, newKey: () => string) {
  return sentCoupon !== undefined && sentCoupon !== code ? newKey() : currentKey;
}

/** O código que precisa ser conferido de novo depois que a quantidade mudou, ou null. */
export function codeToRecheck(state: CouponFieldState, quantity: number): string | null {
  if (state.kind === "APPLIED") return state.coupon.quantity === quantity ? null : state.coupon.code;
  if (state.kind === "ERROR" && state.quantity !== quantity) return state.code;
  // Só o mínimo de participantes depende da quantidade; as outras recusas não mudam.
  if (state.kind === "REJECTED" && state.reason === "COUPON_MIN_QUANTITY" && state.quantity !== quantity) return state.code;
  return null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isCount = (value: unknown, min = 0): value is number => typeof value === "number" && Number.isInteger(value) && value >= min;

function asPreview(value: unknown, code: string, quantity: number): CouponPreview | null {
  if (!isRecord(value)) return null;
  const keys = ["percentOff", "minQuantity", "quantity", "originalUnitPriceCents", "unitPriceCents", "originalTotalCents", "discountCents", "totalCents"] as const;
  if (value.code !== code || value.quantity !== quantity || !keys.every((key) => isCount(value[key]))) return null;
  if ((value.totalCents as number) + (value.discountCents as number) !== value.originalTotalCents) return null;
  return {
    code, percentOff: value.percentOff as number, minQuantity: value.minQuantity as number, quantity,
    originalUnitPriceCents: value.originalUnitPriceCents as number, unitPriceCents: value.unitPriceCents as number,
    originalTotalCents: value.originalTotalCents as number, discountCents: value.discountCents as number, totalCents: value.totalCents as number,
  };
}

/**
 * Resposta da prévia → novo estado. `payload` é null quando a rede falhou ou a
 * resposta não era JSON. Nada fora do formato vira desconto.
 */
export function stateFromPreview(status: number | null, payload: unknown, code: string, quantity: number): CouponFieldState {
  if (status === 200 && isRecord(payload) && payload.ok === true) {
    const coupon = asPreview(payload.coupon, code, quantity);
    return coupon ? { kind: "APPLIED", coupon } : { kind: "ERROR", code, quantity, message: COUPON_FORM_MESSAGES.TEMPORARY };
  }
  if (status === 422 && isRecord(payload) && payload.ok === false && typeof payload.reason === "string" && typeof payload.message === "string") {
    return { kind: "REJECTED", code, quantity, reason: payload.reason, message: payload.message, ...(isCount(payload.minQuantity, 1) ? { minQuantity: payload.minQuantity } : {}) };
  }
  if (status === 404) return { kind: "REJECTED", code, quantity, reason: "COUPON_UNAVAILABLE", message: "Cupons indisponíveis no momento." };
  const message = isRecord(payload) && typeof payload.message === "string" && status !== null && status < 500 ? payload.message : COUPON_FORM_MESSAGES.TEMPORARY;
  return { kind: "ERROR", code, quantity, message };
}

/**
 * Recusa do checkout por causa do cupom (esgotou entre a prévia e o envio,
 * venceu, mínimo, cupons desligados): o campo passa a mostrar a recusa e o
 * preço volta a ser o cheio até o cliente decidir. Outras recusas não mexem no cupom.
 */
export function stateAfterCheckoutRefusal(state: CouponFieldState, payload: unknown, quantity: number): CouponFieldState {
  if (!isRecord(payload) || state.kind !== "APPLIED") return state;
  const message = typeof payload.message === "string" ? payload.message : COUPON_FORM_MESSAGES.REJECTED;
  if (typeof payload.couponReason === "string") {
    return { kind: "REJECTED", code: state.coupon.code, quantity, reason: payload.couponReason, message, ...(isCount(payload.minQuantity, 1) ? { minQuantity: payload.minQuantity } : {}) };
  }
  if (payload.code === "COUPONS_DISABLED") return { kind: "REJECTED", code: state.coupon.code, quantity, reason: "COUPON_UNAVAILABLE", message };
  return state;
}

export function formatBRL(cents: number) {
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(cents / 100);
}

/** As três linhas da prévia: subtotal, desconto e total. */
export function couponBreakdownLines(coupon: CouponPreview) {
  const people = `${coupon.quantity} ${coupon.quantity === 1 ? "participante" : "participantes"}`;
  return {
    subtotal: `${people} × ${formatBRL(coupon.originalUnitPriceCents)} = ${formatBRL(coupon.originalTotalCents)}`,
    discountLabel: `Cupom de ${coupon.percentOff}%`,
    discount: `− ${formatBRL(coupon.discountCents)}`,
    total: formatBRL(coupon.totalCents),
  };
}
