import { handleBatchPreview } from "@/lib/admin/session-history-batch-handlers";
import { runHistoryRoute } from "@/lib/admin/session-history-route";

/** Prévia da validação em lote (não grava). Só ADMIN, com a flag do lote ligada. */
export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null);
  return runHistoryRoute(request, { write: true }, (deps) => handleBatchPreview(deps, body));
}
