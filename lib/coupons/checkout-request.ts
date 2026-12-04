/**
 * O código de cupom no pedido de reserva (`POST /api/reservations`).
 *
 * Só o código vem do navegador; percentual, desconto e total são do banco.
 * Com `COUPONS_CHECKOUT_ENABLED` desligada, um código enviado é recusado:
 * nunca cobra o preço cheio em silêncio no lugar de um desconto pedido. Sem
 * código (ausente, nulo ou em branco), o pedido segue exatamente como antes.
 */

import { couponRejectionMessage, isValidCouponCode, normalizeCouponCode } from "./rules.ts";

export type CouponRequest =
  | { ok: true; code: string | null }
  | { ok: false; status: number; code: string; message: string; field: "couponCode" };

export function couponFromReservationRequest(body: unknown, checkoutEnabled: boolean): CouponRequest {
  const raw = body && typeof body === "object" ? (body as Record<string, unknown>).couponCode : undefined;
  if (raw === undefined || raw === null) return { ok: true, code: null };
  if (typeof raw !== "string") return { ok: false, status: 400, code: "COUPON_INVALID", message: "Cupom inválido.", field: "couponCode" };
  const code = normalizeCouponCode(raw);
  if (!code) return { ok: true, code: null };
  if (!checkoutEnabled) {
    return { ok: false, status: 409, code: "COUPONS_DISABLED", message: couponRejectionMessage("COUPON_UNAVAILABLE"), field: "couponCode" };
  }
  if (!isValidCouponCode(code)) {
    return { ok: false, status: 422, code: "COUPON_REJECTED", message: couponRejectionMessage("COUPON_NOT_FOUND"), field: "couponCode" };
  }
  return { ok: true, code };
}
