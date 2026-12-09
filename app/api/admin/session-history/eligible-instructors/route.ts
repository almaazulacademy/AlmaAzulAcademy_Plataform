import { handleEligibleInstructors } from "@/lib/admin/session-history-handlers";
import { runHistoryRoute } from "@/lib/admin/session-history-route";

export const dynamic = "force-dynamic";

/** Instrutores elegíveis para vincular (só ADMIN, com a escrita do histórico ligada). */
export async function GET(request: Request) {
  return runHistoryRoute(request, { write: false }, (deps) => handleEligibleInstructors(deps));
}
