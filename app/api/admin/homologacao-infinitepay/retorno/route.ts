import { NextResponse } from "next/server";

import { authorizeHomologationApi } from "@/lib/admin/http";
import { HOMOLOGATION_PATH, handleReturn } from "@/lib/admin/infinitepay-homologation";
import { applyCookies, homologationDeps } from "@/lib/admin/infinitepay-homologation-server";

export const dynamic = "force-dynamic";

const HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

/**
 * Volta da InfinitePay depois de um pagamento de homologação. Guarda só os
 * identificadores (cifrados) e redireciona para a página sem eles na URL.
 */
export async function GET(request: Request) {
  const authorization = await authorizeHomologationApi();
  if (!authorization.context) {
    if (authorization.response.status === 401) {
      return NextResponse.redirect(new URL(`/login?next=${encodeURIComponent(HOMOLOGATION_PATH)}`, request.url), { status: 303, headers: HEADERS });
    }
    return authorization.response;
  }
  const { userId, role } = authorization.context.profile;
  try {
    const outcome = await handleReturn(new URL(request.url).searchParams, await homologationDeps({ userId, role }));
    if (!outcome.redirect) return NextResponse.json(outcome.body, { status: outcome.status, headers: HEADERS });
    const response = NextResponse.redirect(new URL(outcome.redirect, request.url), { status: 303, headers: HEADERS });
    applyCookies(response, outcome.cookies);
    return response;
  } catch {
    console.error("[homologacao-4b] falha interna no retorno");
    return NextResponse.json({ message: "Não foi possível concluir agora." }, { status: 500, headers: HEADERS });
  }
}
