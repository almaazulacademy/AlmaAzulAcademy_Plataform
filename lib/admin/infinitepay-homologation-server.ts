import { isHomologationEnabled, type Actor, type Deps } from "@/lib/admin/infinitepay-homologation";
import type { HttpEnv } from "@/lib/admin/infinitepay-homologation-http";

/** Dependências reais (só servidor). A chave nunca sai daqui para o navegador. */
export function realDeps(actor: Actor, read: (name: string) => string | undefined): Deps {
  return {
    enabled: isHomologationEnabled(),
    actor,
    apiKey: process.env.INFINITEPAY_API_KEY,
    handle: process.env.INFINITEPAY_HANDLE,
    cookies: read,
    fetch: globalThis.fetch,
    now: () => new Date(),
    log: (line) => console.info(line),
  };
}

/**
 * Ambiente das rotas. Sessão e origem são carregadas sob demanda: com a variável
 * desligada a rota responde 404 sem nem carregar o módulo de login.
 */
export function realHttpEnv(): HttpEnv {
  return {
    enabled: isHomologationEnabled(),
    production: process.env.NODE_ENV === "production",
    lookup: async () => (await import("@/lib/admin/auth")).getStaffContext(),
    sameOrigin: async (request) => (await import("@/lib/admin/http")).isSameOriginRequest(request),
    deps: realDeps,
  };
}

/** Para a página: lê os cookies pelo Next. */
export async function pageDeps(actor: Actor) {
  const { cookies } = await import("next/headers");
  const store = await cookies();
  return realDeps(actor, (name) => store.get(name)?.value);
}
