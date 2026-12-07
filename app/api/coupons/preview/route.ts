import { NextResponse } from "next/server";

import { isCouponsCheckoutEnabled } from "@/lib/coupons/flags";
import { previewCoupon } from "@/lib/coupons/public-preview";
import { couponClientIdentifier } from "@/lib/coupons/rate-limit";
import { getSupabaseAdminClient } from "@/lib/supabase/server";

/**
 * Prévia do cupom no formulário de reserva. Só informa: não reserva vaga nem
 * conta uso. O checkout (`POST /api/reservations`) confere tudo de novo e o
 * valor cobrado é o que ele gravar. Desligada (`COUPONS_CHECKOUT_ENABLED`), 404.
 *
 * Limite de tentativas por origem, compartilhado com o checkout com cupom: 429
 * com `Retry-After` acima dele; 503 se o limite não puder ser conferido.
 *
 * Log: só o evento, o motivo interno (inclusive "inativo", que o cliente vê como
 * inválido) e a causa técnica de uma falha. Nunca o código, IP, CPF ou sessão.
 */
export async function POST(request: Request) {
  const enabled = isCouponsCheckoutEnabled();
  const body: unknown = enabled ? await request.json().catch(() => null) : null;
  const admin = enabled ? getSupabaseAdminClient() : null;
  const result = await previewCoupon(body, enabled, admin ? (name, args) => admin.rpc(name, args) : null, couponClientIdentifier(request.headers));
  if (result.log?.event === "PREVIEW_UNAVAILABLE") console.error("[coupons] preview_unavailable", result.log.cause);
  else if (result.log?.event === "PREVIEW_REJECTED") console.info("[coupons] preview_rejected", result.log.reason);
  else if (result.log?.event === "PREVIEW_RATE_LIMITED") console.warn("[coupons] rate_limited", "PREVIEW", result.log.reason);
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (result.retryAfterSeconds) headers["Retry-After"] = String(result.retryAfterSeconds);
  return NextResponse.json(result.body, { status: result.status, headers });
}
