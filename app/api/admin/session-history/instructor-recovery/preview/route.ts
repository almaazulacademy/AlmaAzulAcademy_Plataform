import { handleRecoveryPreview } from "@/lib/admin/session-history-recovery-handlers";
import { runHistoryRoute } from "@/lib/admin/session-history-route";

/** Prévia da recuperação de instrutores (não grava). Só ADMIN, com a flag ligada. */
export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null);
  return runHistoryRoute(request, { write: true }, (deps) => handleRecoveryPreview(deps, body));
}
