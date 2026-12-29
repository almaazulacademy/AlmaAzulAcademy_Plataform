import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";

import { SheetRecovery } from "@/components/admin/history/sheet-recovery";
import { AdminPageHeader } from "@/components/admin/page-header";
import { requireAdmin } from "@/lib/admin/auth";
import { canWriteSessionHistory } from "@/lib/admin/session-history";
import { SESSION_HISTORY_RECOVERY_PATH } from "@/lib/admin/session-history-recovery";
import { isInstructorSheetEnabled, sheetLimit } from "@/lib/admin/session-history-sheet";

export const metadata = { title: "Instrutores pela planilha — Histórico" };
export const dynamic = "force-dynamic";

/** Recuperação de instrutores pela planilha de controle (F4-C). Mesmas portas da F4-B, com flag própria. */
export default async function AdminInstructorSheetPage() {
  const context = await requireAdmin();
  if (!isInstructorSheetEnabled() || !canWriteSessionHistory(context.profile.role)) notFound();
  return (
    <div>
      <a href={SESSION_HISTORY_RECOVERY_PATH} className="mb-5 inline-flex items-center gap-2 text-sm font-semibold text-lake hover:underline"><ArrowLeft className="size-4" aria-hidden /> Recuperar instrutores</a>
      <AdminPageHeader eyebrow="Operação" title="Instrutores pela planilha" description="Cruze a planilha de controle de aulas com as experiências encerradas que ainda não têm instrutor. Vínculos existentes, reservas, pagamentos, check-ins e situações não são alterados." />
      <SheetRecovery limit={sheetLimit()} />
    </div>
  );
}
