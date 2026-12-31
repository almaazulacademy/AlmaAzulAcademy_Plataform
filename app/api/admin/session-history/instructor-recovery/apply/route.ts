import { handleRecoveryApply } from "@/lib/admin/session-history-recovery-handlers";
import { runHistoryRoute } from "@/lib/admin/session-history-route";

/** Grava os instrutores confirmados, tudo ou nada. Só ADMIN, com a flag ligada. */
export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null);
  return runHistoryRoute(request, { write: true }, (deps) => handleRecoveryApply(deps, body));
}
