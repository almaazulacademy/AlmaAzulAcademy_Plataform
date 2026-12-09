import { handleWriteState } from "@/lib/admin/session-history-handlers";
import { runHistoryRoute } from "@/lib/admin/session-history-route";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ sessionId: string }> };

/** Estado atual da turma para as escritas: revisões, instrutores ativos e números. Sem dado de cliente. */
export async function GET(request: Request, context: RouteContext) {
  const { sessionId } = await context.params;
  return runHistoryRoute(request, { write: false }, (deps) => handleWriteState(deps, sessionId));
}
