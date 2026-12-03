/**
 * Camada HTTP da homologação (fase 4B-2, TEMPORÁRIA): Request → Response padrão,
 * sem Next, para os testes exercitarem as rotas de verdade.
 *
 * Ordem da régua em toda rota: variável (404) → sessão (401) → só ADMIN (403) →
 * mesma origem nos POST (403) → núcleo, que confere tudo de novo. Antes disso, o
 * middleware do painel já exige sessão em `/admin/*`.
 *
 * Os cookies só valem em `/admin/homologacao-infinitepay` (página, ação e
 * retorno): não acompanham o site público, o checkout nem o resto do painel.
 */

import {
  HOMOLOGATION_PATH, handleAction, handleReturn, type Actor, type CookieWrite, type Deps, type Outcome,
} from "@/lib/admin/infinitepay-homologation";

export type StaffLookup = () => Promise<{ profile: { userId: string; role: string } } | null>;

export type HttpEnv = {
  enabled: boolean;
  production: boolean;
  lookup: StaffLookup;
  sameOrigin: (request: Request) => boolean | Promise<boolean>;
  deps: (actor: Actor, cookies: (name: string) => string | undefined) => Deps;
};

const HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer", "content-type": "application/json; charset=utf-8" };

function json(status: number, body: Record<string, unknown>, cookies: CookieWrite[] = [], production = true) {
  const headers = new Headers(HEADERS);
  appendCookies(headers, cookies, production);
  return new Response(JSON.stringify(body), { status, headers });
}

/** Ao apagar (reinício), apaga também qualquer resíduo do mesmo nome em `Path=/`. */
function appendCookies(headers: Headers, cookies: CookieWrite[], production: boolean) {
  for (const item of cookies) {
    headers.append("set-cookie", serializeCookie(item, production));
    if (!item.expires) headers.append("set-cookie", `${item.name}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; SameSite=Lax${production ? "; Secure" : ""}`);
  }
}

export function serializeCookie(item: CookieWrite, production: boolean) {
  const maxAge = item.expires ? Math.max(0, Math.floor((item.expires - Date.now()) / 1000)) : 0;
  return [
    `${item.name}=${item.value}`,
    `Path=${HOMOLOGATION_PATH}`,
    `Expires=${new Date(item.expires || 0).toUTCString()}`,
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(production ? ["Secure"] : []),
  ].join("; ");
}

/** Teto do corpo da ação, contado nos bytes realmente recebidos. */
export const MAX_BODY_BYTES = 4_096;

/**
 * Lê o corpo em partes e para assim que passar do teto, sem carregar o resto na
 * memória. O `Content-Length` declarado só serve para recusar mais cedo; o que
 * vale é o que chega. JSON inválido vira `null` (recusado adiante como 400).
 */
export async function readLimitedJson(request: Request, limit: number): Promise<{ tooLarge: boolean; value: unknown }> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return { tooLarge: true, value: null };
  if (!request.body) return { tooLarge: false, value: null };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        return { tooLarge: true, value: null };
      }
      chunks.push(value);
    }
  } catch {
    return { tooLarge: false, value: null };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    return { tooLarge: false, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) };
  } catch {
    return { tooLarge: false, value: null };
  }
}

export function parseCookieHeader(header: string | null) {
  const jar = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) jar.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return (name: string) => jar.get(name);
}

/** Régua das rotas. Ninguém passa sem a variável, sem sessão ou sem ser ADMIN. */
export async function authorize(env: HttpEnv): Promise<{ actor: Actor } | { status: 401 | 403 | 404; message: string }> {
  if (!env.enabled) return { status: 404, message: "Recurso não disponível." };
  const staff = await env.lookup();
  if (!staff) return { status: 401, message: "Sessão administrativa inválida ou expirada." };
  if (staff.profile.role !== "ADMIN") return { status: 403, message: "Somente o administrador principal usa a homologação." };
  return { actor: { userId: staff.profile.userId, role: staff.profile.role } };
}

function fromOutcome(outcome: Outcome, production: boolean) {
  return json(outcome.status, outcome.body, outcome.cookies, production);
}

export async function actionResponse(request: Request, env: HttpEnv): Promise<Response> {
  const access = await authorize(env);
  if (!("actor" in access)) return json(access.status, { message: access.message });
  const sameOrigin = await env.sameOrigin(request);
  if (!sameOrigin) return json(403, { message: "Origem da solicitação inválida." });
  const read = await readLimitedJson(request, MAX_BODY_BYTES);
  if (read.tooLarge) return json(413, { message: "Solicitação grande demais." });
  const body = read.value;
  try {
    return fromOutcome(await handleAction(body, env.deps(access.actor, parseCookieHeader(request.headers.get("cookie"))), sameOrigin), env.production);
  } catch {
    console.error("[homologacao-4b] falha interna");
    return json(500, { message: "Não foi possível concluir. Se havia um envio em andamento, o resultado é desconhecido: confira Suas vendas." });
  }
}

/** Volta da InfinitePay: processa e redireciona na hora para a página, sem parâmetros. */
export async function returnResponse(request: Request, env: HttpEnv): Promise<Response> {
  const headers = new Headers({ "cache-control": "no-store", "referrer-policy": "no-referrer" });
  const redirect = (path: string, cookies: CookieWrite[] = []) => {
    headers.set("location", new URL(path, request.url).toString());
    appendCookies(headers, cookies, env.production);
    return new Response(null, { status: 303, headers });
  };
  const access = await authorize(env);
  if (!("actor" in access)) {
    // Sem sessão o middleware já teria levado ao login; aqui é a segunda barreira.
    if (access.status === 401) return redirect(`/login?next=${encodeURIComponent(HOMOLOGATION_PATH)}`);
    return json(access.status, { message: access.message });
  }
  try {
    const outcome = await handleReturn(new URL(request.url).searchParams, env.deps(access.actor, parseCookieHeader(request.headers.get("cookie"))));
    return outcome.redirect ? redirect(outcome.redirect, outcome.cookies) : fromOutcome(outcome, env.production);
  } catch {
    console.error("[homologacao-4b] falha interna no retorno");
    return redirect(`${HOMOLOGATION_PATH}?retorno=nao-registrado`);
  }
}
