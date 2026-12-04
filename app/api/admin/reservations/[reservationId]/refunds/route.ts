import { NextResponse } from "next/server";

import { authorizeAdminApi, isSameOriginRequest } from "@/lib/admin/http";
import { parseRefundInput, refundDatabaseError } from "@/lib/admin/refunds";
import { isUuid } from "@/lib/admin/validation";
import { getSupabaseAdminClient } from "@/lib/supabase/server";

const HEADERS = { "cache-control": "no-store" };

/**
 * Registra um estorno conferido no extrato ou no comprovante da InfinitePay.
 * Não estorna nada: o estorno é feito no app da InfinitePay. Só o administrador
 * principal; o banco confere de novo, trava a reserva e grava a auditoria.
 */
export async function POST(request: Request, context: { params: Promise<{ reservationId: string }> }) {
  if (!isSameOriginRequest(request)) return NextResponse.json({ message: "Origem da solicitação inválida." }, { status: 403, headers: HEADERS });
  const authorization = await authorizeAdminApi();
  if (!authorization.context) return authorization.response;
  if (authorization.context.profile.role !== "ADMIN") {
    return NextResponse.json({ message: "Só o administrador principal registra estornos." }, { status: 403, headers: HEADERS });
  }
  const { reservationId } = await context.params;
  if (!isUuid(reservationId)) return NextResponse.json({ message: "Reserva inválida." }, { status: 404, headers: HEADERS });
  const parsed = parseRefundInput(await request.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ message: parsed.message }, { status: 400, headers: HEADERS });
  const admin = getSupabaseAdminClient();
  if (!admin) return NextResponse.json({ message: "Supabase administrativo não configurado." }, { status: 503, headers: HEADERS });
  const input = parsed.value;
  const result = await admin.rpc("admin_record_payment_refund", {
    p_actor_id: authorization.context.profile.userId,
    p_reservation_id: reservationId,
    p_transaction_id: input.transactionId,
    p_amount_cents: input.amountCents,
    p_confirm_amount_cents: input.confirmAmountCents,
    p_refunded_at: input.refundedAt,
    p_reason: input.reason,
    p_evidence: input.evidence,
    p_idempotency_key: input.idempotencyKey,
  });
  if (result.error) {
    const failure = refundDatabaseError(result.error);
    return NextResponse.json({ message: failure.message }, { status: failure.status, headers: HEADERS });
  }
  const data = (result.data ?? {}) as { duplicate?: boolean };
  return NextResponse.json({
    message: data.duplicate ? "Este estorno já estava registrado. Nada foi duplicado." : "Estorno registrado. O pagamento original continua no histórico.",
  }, { headers: HEADERS });
}
