import { NextResponse } from "next/server";

import { authorizeAdminApi, isSessionHistoryAdminEnabledForApi, isSameOriginRequest } from "@/lib/admin/http";
import { fetchHistoryInstructorOptions, type AdminUsersReader, type HistoryRpc } from "@/lib/admin/session-history-data";
import { fetchCancelledCounts, type CancelledReader } from "@/lib/admin/session-history-batch-data";
import type { BatchHandlerDeps } from "@/lib/admin/session-history-batch-handlers";
import type { HandlerResult } from "@/lib/admin/session-history-handlers";
import { fetchCheckins, type CheckinReader } from "@/lib/admin/session-history-recovery-data";
import type { RecoveryHandlerDeps } from "@/lib/admin/session-history-recovery-handlers";
import { getSupabaseAdminClient } from "@/lib/supabase/server";

const NO_STORE = { "cache-control": "no-store" };

/**
 * Casca comum das rotas da F3: flag principal (404), origem (só nas escritas),
 * sessão de ADMIN/OPERATOR (401/403 — instrutor e conta desativada não passam)
 * e o ator sempre da sessão do servidor. O resto é das funções de
 * `session-history-handlers.ts`. Respostas sem cache (`no-store`).
 */
export async function runHistoryRoute(
  request: Request,
  options: { write: boolean },
  handler: (deps: BatchHandlerDeps & RecoveryHandlerDeps) => Promise<HandlerResult>,
) {
  if (!isSessionHistoryAdminEnabledForApi()) {
    return NextResponse.json({ message: "Recurso não disponível." }, { status: 404, headers: NO_STORE });
  }
  if (options.write && !isSameOriginRequest(request)) {
    return NextResponse.json({ message: "Origem da solicitação inválida." }, { status: 403, headers: NO_STORE });
  }
  const authorization = await authorizeAdminApi();
  if (!authorization.context) return authorization.response;
  const client = getSupabaseAdminClient();
  if (!client) return NextResponse.json({ message: "Supabase não configurado." }, { status: 503, headers: NO_STORE });
  const rpc: HistoryRpc = (name, args) => (client.rpc as unknown as HistoryRpc)(name, args);
  const { userId, role } = authorization.context.profile;
  const result = await handler({
    rpc,
    actor: { userId, role },
    // Só o lote usa: contagem de reservas canceladas, sem dado de cliente.
    cancelledCounts: (sessionIds) => fetchCancelledCounts(client as unknown as CancelledReader, sessionIds),
    // Só a recuperação de instrutores usa: quem registrou cada check-in, sem dado de cliente.
    checkins: (sessionIds) => fetchCheckins(client as unknown as CheckinReader, sessionIds),
    staff: () => fetchHistoryInstructorOptions(client as unknown as AdminUsersReader),
  });
  return NextResponse.json(result.body, { status: result.status, headers: NO_STORE });
}
