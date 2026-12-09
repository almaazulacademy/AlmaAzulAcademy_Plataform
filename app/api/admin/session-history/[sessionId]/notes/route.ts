import { handleNotesUpdate } from "@/lib/admin/session-history-handlers";
import { runHistoryRoute } from "@/lib/admin/session-history-route";

type RouteContext = { params: Promise<{ sessionId: string }> };

/** Grava ou limpa a observação interna da turma. Só ADMIN, com detalhe e escrita ligados. */
export async function PUT(request: Request, context: RouteContext) {
  const { sessionId } = await context.params;
  const body: unknown = await request.json().catch(() => null);
  return runHistoryRoute(request, { write: true }, (deps) => handleNotesUpdate(deps, sessionId, body));
}
