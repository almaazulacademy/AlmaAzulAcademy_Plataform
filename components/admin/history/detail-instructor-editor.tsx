"use client";

import { InstructorQuickEdit } from "@/components/admin/history/instructor-quick-edit";
import type { HistoryInstructor } from "@/lib/admin/session-history";

/** O mesmo editor da listagem; no detalhe, quando ele termina (salvou ou o banco mudou), a página é relida para mostrar o estado e o histórico atuais. */
export function DetailInstructorEditor(props: { sessionId: string; sessionLabel: string; instructors: HistoryInstructor[]; revision: number }) {
  return <InstructorQuickEdit {...props} onSettled={() => window.location.reload()} />;
}
