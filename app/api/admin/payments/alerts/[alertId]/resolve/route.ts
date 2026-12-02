import { NextResponse } from "next/server";

import { authorizeAdminApi, isSameOriginRequest } from "@/lib/admin/http";
import { isUuid } from "@/lib/admin/validation";
import { getSupabaseAdminClient } from "@/lib/supabase/server";

const HEADERS = { "cache-control": "no-store" };

/** Registra a conferência humana de um alerta. Só ADMIN; o banco confere de novo. */
export async function POST(request: Request, context: { params: Promise<{ alertId: string }> }) {
  if (!isSameOriginRequest(request)) return NextResponse.json({ message: "Origem da solicitação inválida." }, { status: 403, headers: HEADERS });
  const authorization = await authorizeAdminApi();
  if (!authorization.context) return authorization.response;
  if (authorization.context.profile.role !== "ADMIN") return NextResponse.json({ message: "Somente administradores registram a conferência." }, { status: 403, headers: HEADERS });
  const { alertId } = await context.params;
  if (!isUuid(alertId)) return NextResponse.json({ message: "Alerta inválido." }, { status: 404, headers: HEADERS });
  const body: unknown = await request.json().catch(() => null);
  const note = body && typeof body === "object" ? String((body as Record<string, unknown>).note ?? "").trim() : "";
  if (note.length < 3 || note.length > 500) return NextResponse.json({ message: "Descreva a conferência em 3 a 500 caracteres." }, { status: 400, headers: HEADERS });
  const admin = getSupabaseAdminClient();
  if (!admin) return NextResponse.json({ message: "Supabase administrativo não configurado." }, { status: 503, headers: HEADERS });
  const result = await admin.rpc("admin_resolve_payment_alert", { p_actor_id: authorization.context.profile.userId, p_reference_id: alertId, p_note: note });
  if (result.error) return NextResponse.json({ message: "Não foi possível registrar agora." }, { status: result.error.code === "42501" ? 403 : 503, headers: HEADERS });
  return result.data === true
    ? NextResponse.json({ message: "A reserva e o pagamento não mudaram." }, { headers: HEADERS })
    : NextResponse.json({ message: "Este alerta já foi conferido ou não existe." }, { status: 409, headers: HEADERS });
}
