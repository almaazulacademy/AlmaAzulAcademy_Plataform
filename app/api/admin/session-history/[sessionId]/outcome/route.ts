import { handleOutcomeRecord } from "@/lib/admin/session-history-handlers";
import { runHistoryRoute } from "@/lib/admin/session-history-route";

type RouteContext = { params: Promise<{ sessionId: string }> };

/** Registra ou revisa a situação operacional (nova fotografia). Só ADMIN, com detalhe e escrita ligados. */
export async function POST(request: Request, context: RouteContext) {
  const { sessionId } = await context.params;
  const body: unknown = await request.json().catch(() => null);
  return runHistoryRoute(request, { write: true }, (deps) => handleOutcomeRecord(deps, sessionId, body));
}
