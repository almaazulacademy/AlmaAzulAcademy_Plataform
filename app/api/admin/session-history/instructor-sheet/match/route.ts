import { runHistoryRoute } from "@/lib/admin/session-history-route";
import { handleSheetMatch } from "@/lib/admin/session-history-sheet-handlers";

/** Cruza as linhas da planilha com as turmas encerradas. Não grava nem guarda a planilha. Só ADMIN, com a flag ligada. */
export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null);
  return runHistoryRoute(request, { write: true }, (deps) => handleSheetMatch(deps, body));
}
