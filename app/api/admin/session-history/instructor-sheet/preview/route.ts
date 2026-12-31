import { runHistoryRoute } from "@/lib/admin/session-history-route";
import { handleSheetPreview } from "@/lib/admin/session-history-sheet-handlers";

/** Estado atual das experiências escolhidas e sugestão da planilha. Não grava. Só ADMIN, com a flag ligada. */
export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null);
  return runHistoryRoute(request, { write: true }, (deps) => handleSheetPreview(deps, body));
}
