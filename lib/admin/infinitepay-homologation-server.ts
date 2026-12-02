import { cookies } from "next/headers";

import { COOKIE_MAX_AGE, isHomologationEnabled, type Actor, type CookieWrite, type Deps } from "@/lib/admin/infinitepay-homologation";

/**
 * Dependências reais da homologação (só servidor). Quem chama já passou pela
 * régua (`authorizeHomologationApi` nas rotas, `requireAdmin` na página) e
 * informa o usuário; o núcleo confere de novo. A chave nunca sai daqui.
 */
export async function homologationDeps(actor: Actor | null): Promise<Deps> {
  const store = await cookies();
  return {
    enabled: isHomologationEnabled(),
    actor,
    apiKey: process.env.INFINITEPAY_API_KEY,
    handle: process.env.INFINITEPAY_HANDLE,
    cookies: (name) => store.get(name)?.value,
    fetch: globalThis.fetch,
    now: () => new Date(),
    log: (line) => console.info(line),
  };
}

export const HOMOLOGATION_COOKIE = {
  httpOnly: true,
  // `lax`: a volta da InfinitePay é uma navegação de outro site e precisa levar a sessão.
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
  maxAge: COOKIE_MAX_AGE,
};

export function applyCookies(response: { cookies: { set: (name: string, value: string, options: typeof HOMOLOGATION_COOKIE) => unknown } }, writes: CookieWrite[]) {
  for (const item of writes) response.cookies.set(item.name, item.value, HOMOLOGATION_COOKIE);
}
