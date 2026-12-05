/**
 * O que o formulário faz antes de reservar com cupom (Etapa 3.1): manda o total
 * que a prévia mostrou (`expectedTotalCents`). Calculado uma vez por tentativa
 * (chave + código + quantidade): o reenvio da mesma tentativa repete o pedido
 * original, como o formulário faz depois de um resultado incerto (A4).
 *
 * Prévia recusada → sem valor esperado: o banco não cria nada e o servidor
 * explica o motivo pela prévia — o mesmo resultado que o cliente veria.
 * Pedido que já traz `expectedTotalCents` (inclusive null) segue como está.
 */
import { normalizeCouponCode } from "../../lib/coupons/rules.ts";
import type { ReservationRequest } from "../../lib/reservations/checkout.ts";

type Rpc = (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>;

export function formExpected(rpc: Rpc) {
  const seen = new Map<string, number | null>();
  return async function withExpected(input: ReservationRequest): Promise<ReservationRequest> {
    const code = typeof input.couponCode === "string" ? normalizeCouponCode(input.couponCode) : "";
    if (!code || "expectedTotalCents" in input) return input;
    const key = `${input.idempotencyKey}|${code}|${input.quantity}`;
    if (!seen.has(key)) {
      const { data } = await rpc("preview_coupon", { p_session_id: input.sessionId, p_quantity: input.quantity, p_code: code });
      const row = data && typeof data === "object" ? data as Record<string, unknown> : {};
      seen.set(key, row.ok === true && Number.isInteger(row.totalCents) ? row.totalCents as number : null);
    }
    return { ...input, expectedTotalCents: seen.get(key) ?? null };
  };
}
