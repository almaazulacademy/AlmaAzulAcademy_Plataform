import { runHistoryRoute } from "@/lib/admin/session-history-route";
import { handleSheetApply } from "@/lib/admin/session-history-sheet-handlers";

/** Grava os instrutores confirmados, tudo ou nada. Só ADMIN, com a flag ligada. */
export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null);
  return runHistoryRoute(request, { write: true }, (deps) => handleSheetApply(deps, body));
}
