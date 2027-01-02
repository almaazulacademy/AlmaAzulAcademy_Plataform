import { NextResponse } from "next/server";

import { listAdminBases, listAdminExperiences } from "@/lib/admin/data";
import { authorizeAdminApi } from "@/lib/admin/http";
import { isInstructorReportEnabled, reportTypes } from "@/lib/admin/instructor-report";
import { handleReportExport } from "@/lib/admin/instructor-report-handlers";
import { fetchHistoryInstructorOptions, type AdminUsersReader, type HistoryRpc } from "@/lib/admin/session-history-data";
import { getSupabaseAdminClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const HEADERS = { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" };

/** Baixa o relatório dos instrutores em CSV. Só leitura; o ator vem da sessão do servidor. */
export async function GET(request: Request) {
  if (!isInstructorReportEnabled()) return new NextResponse("Recurso não disponível.", { status: 404, headers: HEADERS });
  const authorization = await authorizeAdminApi();
  if (!authorization.context) return authorization.response;
  const client = getSupabaseAdminClient();
  if (!client) return new NextResponse("Supabase não configurado.", { status: 503, headers: HEADERS });
  const { userId, role } = authorization.context.profile;
  const result = await handleReportExport({
    rpc: ((name, args) => (client.rpc as unknown as HistoryRpc)(name, args)) as HistoryRpc,
    actor: { userId, role },
    options: async () => {
      const [{ bases }, experiences, instructors] = await Promise.all([listAdminBases(), listAdminExperiences(userId), fetchHistoryInstructorOptions(client as unknown as AdminUsersReader)]);
      return { bases, types: reportTypes(experiences), instructors };
    },
  }, new URL(request.url).searchParams);
  if (result.status !== 200) return new NextResponse(result.message, { status: result.status, headers: HEADERS });
  return new NextResponse(result.csv, { headers: { ...HEADERS, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${result.filename}"` } });
}
