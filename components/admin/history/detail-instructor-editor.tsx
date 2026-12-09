"use client";

import { InstructorQuickEdit } from "@/components/admin/history/instructor-quick-edit";
import type { HistoryInstructor } from "@/lib/admin/session-history";

/** O mesmo editor da listagem; no detalhe, depois de salvar, a página é recarregada para mostrar o histórico novo. */
export function DetailInstructorEditor(props: { sessionId: string; sessionLabel: string; instructors: HistoryInstructor[]; revision: number }) {
  return <InstructorQuickEdit {...props} onSaved={() => window.location.reload()} onRefreshed={() => undefined} />;
}
