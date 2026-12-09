import { handleInstructorsSet } from "@/lib/admin/session-history-handlers";
import { runHistoryRoute } from "@/lib/admin/session-history-route";

type RouteContext = { params: Promise<{ sessionId: string }> };

/** Define os instrutores da turma (lista desejada, revisão esperada, motivo se houver remoção). Só ADMIN. */
export async function PUT(request: Request, context: RouteContext) {
  const { sessionId } = await context.params;
  const body: unknown = await request.json().catch(() => null);
  return runHistoryRoute(request, { write: true }, (deps) => handleInstructorsSet(deps, sessionId, body));
}
