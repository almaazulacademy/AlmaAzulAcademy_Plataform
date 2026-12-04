import { NextResponse } from "next/server";

import { authorizeAdminApi, isSameOriginRequest } from "@/lib/admin/http";
import { parseVoidInput, refundDatabaseError } from "@/lib/admin/refunds";
import { isUuid } from "@/lib/admin/validation";
import { getSupabaseAdminClient } from "@/lib/supabase/server";

const HEADERS = { "cache-control": "no-store" };

/** Anula um registro de estorno feito por engano. Não apaga: grava um registro de anulação. */
export async function POST(request: Request, context: { params: Promise<{ reservationId: string; refundId: string }> }) {
  if (!isSameOriginRequest(request)) return NextResponse.json({ message: "Origem da solicitação inválida." }, { status: 403, headers: HEADERS });
  const authorization = await authorizeAdminApi();
  if (!authorization.context) return authorization.response;
  if (authorization.context.profile.role !== "ADMIN") {
    return NextResponse.json({ message: "Só o administrador principal anula registros de estorno." }, { status: 403, headers: HEADERS });
  }
  const { reservationId, refundId } = await context.params;
  if (!isUuid(reservationId) || !isUuid(refundId)) return NextResponse.json({ message: "Registro inválido." }, { status: 404, headers: HEADERS });
  const parsed = parseVoidInput(await request.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ message: parsed.message }, { status: 400, headers: HEADERS });
  const admin = getSupabaseAdminClient();
  if (!admin) return NextResponse.json({ message: "Supabase administrativo não configurado." }, { status: 503, headers: HEADERS });
  const result = await admin.rpc("admin_void_payment_refund", {
    p_actor_id: authorization.context.profile.userId,
    p_refund_id: refundId,
    p_reason: parsed.value.reason,
    p_idempotency_key: parsed.value.idempotencyKey,
  });
  if (result.error) {
    const failure = refundDatabaseError(result.error);
    return NextResponse.json({ message: failure.message }, { status: failure.status, headers: HEADERS });
  }
  return NextResponse.json({ message: "Registro anulado. O registro original e a anulação ficam no histórico." }, { headers: HEADERS });
}
