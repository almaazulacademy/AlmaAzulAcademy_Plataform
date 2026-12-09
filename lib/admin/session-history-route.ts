import { NextResponse } from "next/server";

import { authorizeAdminApi, isSessionHistoryAdminEnabledForApi, isSameOriginRequest } from "@/lib/admin/http";
import type { HistoryRpc } from "@/lib/admin/session-history-data";
import type { HandlerResult, HistoryHandlerDeps } from "@/lib/admin/session-history-handlers";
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
  handler: (deps: HistoryHandlerDeps) => Promise<HandlerResult>,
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
  const result = await handler({ rpc, actor: { userId, role } });
  return NextResponse.json(result.body, { status: result.status, headers: NO_STORE });
}
