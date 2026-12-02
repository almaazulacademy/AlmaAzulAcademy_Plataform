import { NextResponse } from "next/server";

import { authorizeHomologationApi, isSameOriginRequest } from "@/lib/admin/http";
import { handleAction } from "@/lib/admin/infinitepay-homologation";
import { applyCookies, homologationDeps } from "@/lib/admin/infinitepay-homologation-server";

export const dynamic = "force-dynamic";

const HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

/** Homologação 4B-2 (temporária): só ADMIN, só com INFINITEPAY_HOMOLOGATION_ENABLED=true. */
export async function POST(request: Request) {
  const authorization = await authorizeHomologationApi();
  if (!authorization.context) return authorization.response;
  const { userId, role } = authorization.context.profile;
  const body: unknown = await request.json().catch(() => null);
  try {
    const outcome = await handleAction(body, await homologationDeps({ userId, role }), isSameOriginRequest(request));
    const response = NextResponse.json(outcome.body, { status: outcome.status, headers: HEADERS });
    applyCookies(response, outcome.cookies);
    return response;
  } catch {
    console.error("[homologacao-4b] falha interna");
    return NextResponse.json({ message: "Não foi possível concluir agora." }, { status: 500, headers: HEADERS });
  }
}
