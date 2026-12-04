import { NextResponse } from "next/server";

import { isCouponsCheckoutEnabled } from "@/lib/coupons/flags";
import { previewCoupon } from "@/lib/coupons/public-preview";
import { getSupabaseAdminClient } from "@/lib/supabase/server";

/**
 * Prévia do cupom no formulário de reserva. Só informa: não reserva vaga nem
 * conta uso. O checkout (`POST /api/reservations`) confere tudo de novo e o
 * valor cobrado é o que ele gravar. Desligada (`COUPONS_CHECKOUT_ENABLED`), 404.
 */
export async function POST(request: Request) {
  const enabled = isCouponsCheckoutEnabled();
  const body: unknown = enabled ? await request.json().catch(() => null) : null;
  const admin = enabled ? getSupabaseAdminClient() : null;
  const result = await previewCoupon(body, enabled, admin ? (name, args) => admin.rpc(name, args) : null);
  if (result.status === 503) console.error("[coupons] prévia indisponível");
  return NextResponse.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } });
}
