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

/** Teto do total esperado: 20 participantes × R$ 5.000,00, muito acima de qualquer turma. */
export const EXPECTED_TOTAL_MAX_CENTS = 10_000_000;

export type ExpectedTotalRequest =
  | { ok: true; value: number | null }
  | { ok: false; status: 400; code: "INVALID_EXPECTED_TOTAL"; message: string };

/**
 * `expectedTotalCents`: o total que o formulário mostrou com o cupom. Só
 * condição de consistência — o banco compara com o que gravar e nunca o usa
 * para calcular. Ausente vira `null` (o banco não cria reserva nova sem ele);
 * presente, precisa ser inteiro em centavos entre 1 e o teto.
 */
export function expectedTotalFromRequest(body: unknown): ExpectedTotalRequest {
  const raw = body && typeof body === "object" ? (body as Record<string, unknown>).expectedTotalCents : undefined;
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > EXPECTED_TOTAL_MAX_CENTS) {
    return { ok: false, status: 400, code: "INVALID_EXPECTED_TOTAL", message: "Não foi possível conferir o valor da reserva. Atualize a página e tente de novo." };
  }
  return { ok: true, value: raw };
}
