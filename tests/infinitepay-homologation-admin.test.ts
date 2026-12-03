/**
 * Homologação 4B-2 pelo painel (temporária). Sem rede, sem banco, sem a chave real.
 * Cada achado da revisão de 02/12/2026 tem um teste de regressão (A1–A3, M1–M5, B1–B5).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { beforeEach } from "node:test";

import {
  COOKIE_BUDGET, COOKIE_NAMES, GATEWAY_TIMEOUT_MS, HOMOLOGATION_PATH, LIMITS, PRICE_CENTS, RETURN_PATH, SESSION_MS, classify, cookieName,
  handleAction, handleReturn, isHomologationEnabled, parseAction, readState, resetMemoryLimits, seal, sendStatus, summarize, unseal, type Deps,
} from "../lib/admin/infinitepay-homologation.ts";
import { MAX_BODY_BYTES, actionResponse, authorize, parseCookieHeader, readLimitedJson, returnResponse, type HttpEnv } from "../lib/admin/infinitepay-homologation-http.ts";
import { TAB_CHANNEL, createTabSync, runExclusive, type ChannelLike } from "../lib/admin/infinitepay-homologation-tabs.ts";

const KEY = "inchk_chave_ficticia_homologacao_123456";
const ADMIN = { userId: "a0000000-0000-4000-8000-000000000001", role: "ADMIN" };
const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const code = (path: string) => source(path).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const nonce = () => crypto.randomUUID();
const T0 = Date.parse("2026-12-03T13:00:20.000Z");

type Reply = { status: number; body: unknown } | "timeout" | "network" | "processed-then-timeout" | { raw: string; status: number };
function harness(overrides: Partial<Deps> = {}, replies: Reply[] = []) {
  const jar = new Map<string, string>();
  const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const logs: string[] = [];
  let clock = T0;
  const queue = [...replies];
  const deps: Deps = {
    enabled: true,
    actor: ADMIN,
    apiKey: KEY,
    handle: "alma-azul-test",
    cookies: (name) => jar.get(name),
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url: String(url), headers: init.headers as Record<string, string>, body: String(init.body) });
      const reply = queue.shift() ?? { status: 200, body: { url: `https://checkout.infinitepay.io/alma/${sent.length}` } };
      // "processed-then-timeout": a InfinitePay recebeu e processou; a resposta não volta.
      if (reply === "timeout" || reply === "processed-then-timeout") throw Object.assign(new Error("tempo"), { name: "TimeoutError" });
      if (reply === "network") throw new TypeError("fetch failed");
      if ("raw" in reply) return new Response(reply.raw, { status: reply.status });
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
    now: () => new Date(clock),
    log: (line) => { logs.push(line); },
    ...overrides,
  };
  const apply = <T extends { cookies: Array<{ name: string; value: string; expires: number }> }>(outcome: T) => {
    for (const item of outcome.cookies) if (item.expires === 0 || !item.value) jar.delete(item.name); else jar.set(item.name, item.value);
    return outcome;
  };
  return {
    deps, jar, sent, logs,
    tick: (ms = 6_000) => { clock += ms; },
    act: async (body: Record<string, unknown>, sameOrigin = true) => apply(await handleAction({ nonce: nonce(), ...body }, deps, sameOrigin)),
    raw: (body: unknown) => handleAction(body, deps, true),
    back: async (query: string) => apply(await handleReturn(new URLSearchParams(query), deps)),
    state: () => readState(deps),
    total: () => [...jar].reduce((sum, [name, value]) => sum + name.length + value.length + 2, 0),
  };
}
type H = ReturnType<typeof harness>;
const everything = (h: H) => JSON.stringify({ cookies: [...h.jar.values()], logs: h.logs });
/** Prepara e envia, como o botão “Preparar e enviar”. */
async function create(h: H, test: "t1" | "t3" | "t4" | "t5") {
  const prepared = await h.act({ action: "preparar", test, ...(test === "t3" || test === "t4" ? { confirmation: "AUTORIZO" } : {}) });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  h.tick();
  return sendLink(h, test);
}
/** Arma e envia, como os botões de envio: o token só existe na resposta do armar. */
async function sendLink(h: H, test: "t1" | "t3" | "t4" | "t5", resend = false) {
  const armed = await h.act({ action: "armar", test, resend });
  if (armed.status !== 200) return armed;
  return h.act({ action: "enviar", test, token: String(armed.body.token) });
}

beforeEach(() => resetMemoryLimits());

// --- A1: listas fechadas, nada de protótipo -----------------------------------------

test("A1: nomes herdados e valores inesperados são recusados antes de qualquer efeito", async () => {
  const h = harness();
  const bad: unknown[] = [];
  const hostile = ["__proto__", "constructor", "prototype", "toString", "hasOwnProperty", "valueOf", "T1", " t1", "", null, 1, true, [], {}];
  for (const value of [...hostile, "t2", "t2b", "t6", "t7"]) {
    bad.push({ action: "preparar", test: value }, { action: "armar", test: value, resend: false }, { action: "enviar", test: value, token: "0123456789abcdef" }, { action: "descartar", test: value, confirmation: "DESCARTAR" });
  }
  for (const value of hostile) {
    bad.push({ action: "anotar", slot: value, verdict: "APROVADO", note: "" }, { action: "anotar", slot: "t1", verdict: value, note: "" });
    bad.push({ action: "consultar", target: value, record: "t6", mode: "SEM_CHAVE" }, { action: "consultar", target: "t3", record: value, mode: "SEM_CHAVE" }, { action: "consultar", target: "t3", record: "t6", mode: value });
    bad.push({ action: value });
  }
  bad.push(
    { action: "preparar", test: "t1", price: 5000 },
    { action: "preparar", test: "t1", minutes: 120 },
    { action: "preparar", test: "t3", confirmation: "x".repeat(17) },
    { action: "repetir", extra: 1 },
    { action: "enviar", test: "t1", token: "curto" },
    { action: "enviar", test: "t1", token: "0123456789ABCDEF" },
    { action: "enviar", test: "t1", resend: true },
    { action: "armar", test: "t1", resend: "sim" },
    { action: "anotar", slot: "t1", verdict: "APROVADO", note: "x".repeat(LIMITS.noteChars + 1) },
    { action: "reiniciar", confirmation: "REINICIAR", checked: "sim" },
  );
  for (const body of bad) {
    const outcome = await h.raw({ nonce: nonce(), ...(body as object) });
    assert.equal(outcome.status, 400, JSON.stringify(body));
    assert.deepEqual(outcome.cookies, []);
  }
  for (const text of ['{"action":"preparar","test":"t1","nonce":"x","__proto__":{"polluted":true}}', '{"__proto__":{"test":"t1"},"action":"preparar"}']) {
    assert.equal((await h.raw(JSON.parse(text))).status, 400, text);
  }
  const nullProto = Object.assign(Object.create(null), { action: "preparar", test: "t1", nonce: nonce() });
  assert.equal(parseAction(nullProto), null);
  assert.equal((await h.raw({ action: "preparar", test: "t1", nonce: "nao-e-uuid" })).status, 400);
  for (const value of ["__proto__", "constructor", "prototype", "toString", "t2", "T3"]) {
    const back = await h.back(`teste=${encodeURIComponent(value)}&order_nsu=a&slug=b&transaction_nsu=c`);
    assert.equal(back.redirect, `${HOMOLOGATION_PATH}?retorno=invalido`, value);
    assert.deepEqual(back.cookies, []);
  }
  assert.equal(h.sent.length, 0, "nenhuma chamada à InfinitePay");
  assert.equal(h.jar.size, 0, "nenhum estado gravado");
  assert.equal(({} as Record<string, unknown>).polluted, undefined, "protótipo intacto");
});

// --- Acesso e rotas de verdade (B3) ----------------------------------------------------

function httpEnv(overrides: Partial<HttpEnv> & { role?: string | null; replies?: Reply[] } = {}) {
  const h = harness({}, overrides.replies ?? []);
  let lookups = 0;
  const env: HttpEnv = {
    enabled: true,
    production: true,
    lookup: async () => { lookups += 1; return overrides.role === null ? null : { profile: { userId: ADMIN.userId, role: overrides.role ?? "ADMIN" } }; },
    sameOrigin: (request) => request.headers.get("origin") === new URL(request.url).origin,
    deps: (actor, read) => ({ ...h.deps, actor, cookies: read }),
    ...overrides,
  };
  return { env, h, lookups: () => lookups };
}
const SITE = "https://www.almaazulacademy.com.br";
const post = (body: unknown, headers: Record<string, string> = { origin: SITE }, cookie = "") =>
  new Request(`${SITE}${HOMOLOGATION_PATH}/acao`, { method: "POST", headers: { "content-type": "application/json", ...headers, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
const get = (query: string, cookie = "") => new Request(`${SITE}${RETURN_PATH}?${query}`, { headers: cookie ? { cookie } : {} });
const cookieHeader = (response: Response) => response.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ");
function parseJar(header: string) {
  const jar = new Map<string, string>();
  for (const part of header.split("; ")) { const index = part.indexOf("="); if (index > 0) jar.set(part.slice(0, index), part.slice(index + 1)); }
  return jar;
}

test("B3: régua das rotas executada de verdade — variável, sessão, papel, origem, tamanho", async () => {
  const off = httpEnv({ enabled: false });
  assert.equal((await actionResponse(post({ action: "preparar", test: "t1", nonce: nonce() }), off.env)).status, 404);
  assert.equal((await returnResponse(get("teste=t3"), off.env)).status, 404);
  assert.equal(off.lookups(), 0, "desligada: nem consulta a sessão");
  for (const [role, status] of [[null, 401], ["OPERATOR", 403], ["INSTRUCTOR", 403]] as const) {
    const scenario = httpEnv({ role });
    assert.equal((await actionResponse(post({ action: "preparar", test: "t1", nonce: nonce() }), scenario.env)).status, status, String(role));
    assert.equal(scenario.h.sent.length, 0);
  }
  const anonymous = await returnResponse(get("teste=t3&order_nsu=x&slug=y&transaction_nsu=z&receipt_url=https%3A%2F%2Frecibo"), httpEnv({ role: null }).env);
  assert.deepEqual([anonymous.status, anonymous.headers.get("location")], [303, `${SITE}/login?next=%2Fadmin%2Fhomologacao-infinitepay`]);
  assert.equal((await returnResponse(get("teste=t3"), httpEnv({ role: "OPERATOR" }).env)).status, 403);
  const admin = httpEnv();
  assert.equal((await actionResponse(post({ action: "preparar", test: "t1", nonce: nonce() }, { origin: "https://evil.example" }), admin.env)).status, 403);
  assert.equal((await actionResponse(post({ action: "preparar", test: "t1", nonce: nonce() }, {}), admin.env)).status, 403, "sem Origin");
  assert.equal((await actionResponse(post({ action: "anotar", slot: "t1", verdict: "APROVADO", note: "x".repeat(5_000), nonce: nonce() }, { origin: SITE, "content-length": "5000" }), admin.env)).status, 413);
  const ok = await actionResponse(post({ action: "preparar", test: "t1", nonce: nonce() }), admin.env);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal(ok.headers.get("referrer-policy"), "no-referrer");
  assert.ok(!(await ok.clone().text()).includes(KEY));
  assert.deepEqual(await authorize({ ...admin.env, lookup: async () => ({ profile: { userId: "u", role: "ADMIN" } }) }), { actor: { userId: "u", role: "ADMIN" } });
});

test("B3/A3: as rotas reais respondem 404 com a variável ausente e declaram maxDuration 30", async () => {
  const previous = process.env.INFINITEPAY_HOMOLOGATION_ENABLED;
  delete process.env.INFINITEPAY_HOMOLOGATION_ENABLED;
  try {
    const action = await import("../app/admin/homologacao-infinitepay/acao/route.ts");
    const back = await import("../app/admin/homologacao-infinitepay/retorno/route.ts");
    assert.equal((await action.POST(post({ action: "preparar", test: "t1", nonce: nonce() }))).status, 404);
    assert.equal((await back.GET(get("teste=t3"))).status, 404);
    assert.deepEqual([action.maxDuration, back.maxDuration, action.dynamic, back.dynamic], [30, 30, "force-dynamic", "force-dynamic"]);
  } finally {
    if (previous !== undefined) process.env.INFINITEPAY_HOMOLOGATION_ENABLED = previous;
  }
  assert.ok(GATEWAY_TIMEOUT_MS <= 30_000 - 15_000, "folga para gravar o estado antes do limite da função");
  for (const [value, expected] of [[undefined, false], ["1", false], ["TRUE", false], ["true", true], [" true ", true]] as const) {
    assert.equal(isHomologationEnabled({ INFINITEPAY_HOMOLOGATION_ENABLED: value }), expected, String(value));
  }
});

// --- A2: cookies restritos e pequenos -----------------------------------------------------

test("A2: cookies só no caminho da homologação, HttpOnly, SameSite=Lax, Secure e vencimento único", async () => {
  const { env } = httpEnv();
  const first = await actionResponse(post({ action: "anotar", slot: "t1", verdict: "APROVADO", note: "ok", nonce: nonce() }), env);
  const cookies = first.headers.getSetCookie();
  assert.ok(cookies.length >= 2);
  for (const item of cookies) {
    assert.match(item, /; Path=\/admin\/homologacao-infinitepay; /);
    assert.match(item, /; HttpOnly; SameSite=Lax; Secure$/);
    assert.doesNotMatch(item, /Path=\/;/);
  }
  const expiries = new Set(cookies.map((item) => item.match(/Expires=([^;]+)/)?.[1]));
  assert.equal(expiries.size, 1, "todos vencem juntos");
  const second = await actionResponse(post({ action: "anotar", slot: "t5", verdict: "APROVADO", note: "ok", nonce: nonce() }, { origin: SITE }, cookieHeader(first)), env);
  assert.deepEqual(new Set(second.headers.getSetCookie().map((item) => item.match(/Expires=([^;]+)/)?.[1])), expiries, "o vencimento não renova");
  const local = await actionResponse(post({ action: "anotar", slot: "t1", verdict: "APROVADO", note: "ok", nonce: nonce() }), { ...env, production: false });
  assert.ok(local.headers.getSetCookie().every((item) => !item.includes("Secure")));
  // Reinício apaga os cookies no caminho da homologação e qualquer resíduo em Path=/.
  const reset = await actionResponse(post({ action: "reiniciar", confirmation: "REINICIAR", checked: true, nonce: nonce() }, { origin: SITE }, "aa_h4b_meta=lixo"), env);
  const cleared = reset.headers.getSetCookie().filter((item) => /^aa_h4b_\w+=;/.test(item));
  for (const name of COOKIE_NAMES) {
    assert.ok(cleared.some((item) => item.startsWith(`${name}=;`) && item.includes(`Path=${HOMOLOGATION_PATH};`)), name);
    assert.ok(cleared.some((item) => item.startsWith(`${name}=;`) && item.includes("Path=/;")), `${name} em Path=/`);
  }
});

test("A2: pior caso completo de T1–T7 cabe no teto; o teto é conferido antes de gravar", async () => {
  const longUrl = { status: 200, body: { url: `https://checkout.infinitepay.io/alma-azul-test/${"x".repeat(200)}`, ...Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`campo_${index}`, index])) } };
  const check = { status: 200, body: { success: true, paid: true, amount: 100, paid_amount: 100, installments: 1, capture_method: "pix", ...Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`extra_${index}`, "x"])) } };
  const h = harness({}, Array.from({ length: 60 }, (_, index) => (index < 10 ? longUrl : check)));
  for (const test of ["t1", "t3", "t4", "t5"] as const) { await create(h, test); h.tick(); }
  for (let index = 0; index < LIMITS.repeatsPerKind; index += 1) { await h.act({ action: "repetir" }); h.tick(); await h.act({ action: "variar" }); h.tick(); }
  for (const test of ["t3", "t4"] as const) {
    const nsu = h.state().slots[test]?.link?.orderNsu ?? "";
    await h.back(`teste=${test}&order_nsu=${nsu}&slug=${"s".repeat(128)}&transaction_nsu=${"T".repeat(128)}&capture_method=credit_card&receipt_url=https%3A%2F%2Frecibo`);
    h.tick();
  }
  for (let round = 0; round < 6; round += 1) {
    for (const [record, target, mode] of [["t3", "t3", "SEM_CHAVE"], ["t4", "t4", "SEM_CHAVE"], ["t6", "t3", "COM_CHAVE"], ["t6", "t3", "CONTROLE"], ["t7", "t4", "SEM_CHAVE"]] as const) {
      await h.act({ action: "consultar", target, record, mode });
      h.tick();
    }
  }
  const note = "Observação com acentuação: ção, ã, é, ü — ".repeat(10).slice(0, LIMITS.noteChars);
  for (const slot of ["t1", "t2", "t2b", "t3", "t4", "t5", "t6", "t7"]) assert.equal((await h.act({ action: "anotar", slot, verdict: "INCONCLUSIVO", note })).status, 200, slot);
  assert.equal(h.state().health, "VALIDO");
  assert.equal(h.jar.size, COOKIE_NAMES.length);
  assert.ok(h.total() <= COOKIE_BUDGET, `total ${h.total()} > ${COOKIE_BUDGET}`);
  console.info(`[medida] cookies da homologação no pior caso: ${h.total()} bytes`);
});

// --- M1: resultado desconhecido nunca vira identificador novo ----------------------------

test("M1: a InfinitePay processou mas a resposta não chegou — reenvio só do mesmo pedido, com confirmação", async () => {
  const h = harness({}, ["processed-then-timeout"]);
  await h.act({ action: "preparar", test: "t3", confirmation: "AUTORIZO" });
  h.tick();
  const lost = await sendLink(h, "t3");
  assert.deepEqual([lost.status, h.state().slots.t3?.link?.attempts[0]?.outcome, sendStatus(h.state().slots.t3?.link)], [504, "INCONCLUSIVA", "INCONCLUSIVO"]);
  h.tick();
  assert.equal((await h.act({ action: "preparar", test: "t3", confirmation: "AUTORIZO" })).status, 409, "não prepara outro por cima");
  const blocked = await sendLink(h, "t3");
  assert.deepEqual([blocked.status, blocked.body.needsResend], [409, true]);
  assert.equal(h.sent.length, 1);
  const again = await sendLink(h, "t3", true);
  assert.equal(again.status, 201);
  assert.equal(h.sent[1].body, h.sent[0].body, "mesmos bytes: mesmo order_nsu e mesma validade");
  assert.match(JSON.parse(h.sent[0].body).order_nsu, /^homolog-4b-t3-[0-9a-f]{12}-1$/);
  assert.equal(h.state().slots.t3?.link?.attempts[1]?.resend, true, "o reenvio fica registrado como confirmado");
});

test("M1: envio armado sem resultado (resposta perdida, recarga, aba fechada, função interrompida) exige confirmação já — sem esperar tempo nenhum", async () => {
  const h = harness();
  await h.act({ action: "preparar", test: "t1" });
  assert.equal(sendStatus(h.state().slots.t1?.link), "NUNCA_ENVIADO");
  const armed = await h.act({ action: "armar", test: "t1", resend: false });
  assert.equal(armed.status, 200);
  assert.equal(sendStatus(h.state().slots.t1?.link), "ENVIO_SEM_RESULTADO", "armado: o envio pode ter começado");
  h.tick();
  // A requisição de envio sai, mas o cookie da resposta nunca chega ao navegador.
  await handleAction({ action: "enviar", test: "t1", token: String(armed.body.token), nonce: nonce() }, h.deps, true);
  assert.equal(h.sent.length, 1);
  assert.equal(sendStatus(h.state().slots.t1?.link), "ENVIO_SEM_RESULTADO");
  assert.equal(summarize(h.state()).sendStatus.t1, "ENVIO_SEM_RESULTADO", "a página mostra o estado conservador");
  const blocked = await h.act({ action: "armar", test: "t1", resend: false });
  assert.deepEqual([blocked.status, blocked.body.needsResend], [409, true], "sem confirmação, não arma de novo — no mesmo instante");
  // Repetir o mesmo envio (mesmo token) é barrado nesta instância.
  assert.equal((await h.act({ action: "enviar", test: "t1", token: String(armed.body.token) })).status, 409);
  // Armado e nunca enviado (aba fechada antes do envio) também exige confirmação.
  const closed = harness();
  await closed.act({ action: "preparar", test: "t5" });
  await closed.act({ action: "armar", test: "t5", resend: false });
  assert.equal((await closed.act({ action: "armar", test: "t5", resend: false })).status, 409);
  assert.equal(closed.sent.length, 0);
  h.tick();
  const again = await sendLink(h, "t1", true);
  assert.equal(again.status, 201);
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1].body, h.sent[0].body, "o reenvio confirmado manda o mesmo pedido");
});

test("M1: token de envio — obrigatório, do envio armado agora, de uso único e com prazo", async () => {
  const h = harness();
  await h.act({ action: "preparar", test: "t1" });
  assert.equal((await h.act({ action: "enviar", test: "t1", token: "0123456789abcdef" })).status, 409, "sem armar");
  const armed = await h.act({ action: "armar", test: "t1", resend: false });
  const token = String(armed.body.token);
  assert.match(token, /^[0-9a-f]{16}$/);
  assert.equal((await h.act({ action: "enviar", test: "t1", token: "fedcba9876543210" })).status, 409, "token errado");
  assert.equal((await h.act({ action: "enviar", test: "t5", token })).status, 409, "token de outro teste");
  h.tick(LIMITS.armedTtlMs + 1_000);
  assert.equal((await h.act({ action: "enviar", test: "t1", token })).status, 409, "armado há muito tempo: arma-se de novo, com confirmação");
  assert.equal(h.sent.length, 0);
  assert.equal((await h.act({ action: "armar", test: "t1", resend: false })).status, 409);
  const ok = await sendLink(h, "t1", true);
  assert.equal(ok.status, 201);
  const reused = await h.act({ action: "enviar", test: "t1", token: String(h.state().slots.t1?.link?.armed?.token) });
  assert.equal(reused.status, 409, "token usado não envia de novo");
  assert.equal(h.sent.length, 1);
});

test("M1: recusa certa x inconclusiva; validade acabando; descarte explícito; limite de envios", async () => {
  assert.equal(classify({ http: 401 }, null), "DEFINITIVA");
  for (const http of [0, 408, 429, 500, 502, 503, 200]) assert.equal(classify({ http }, null), "INCONCLUSIVA", String(http));
  assert.equal(classify({ http: 201 }, "https://x"), "SUCESSO");
  const h = harness({}, [{ status: 403, body: {} }, "network", "timeout", "timeout"]);
  await h.act({ action: "preparar", test: "t5" });
  h.tick();
  assert.equal((await sendLink(h, "t5")).status, 502);
  assert.equal(sendStatus(h.state().slots.t5?.link), "RECUSADO");
  h.tick();
  assert.equal((await sendLink(h, "t5")).status, 504, "depois de recusa certa, pode enviar de novo sem confirmação");
  h.tick(90_000);
  assert.equal((await sendLink(h, "t5", true)).status, 409, "validade de 3 min acabando: não reenvia");
  assert.equal(h.sent.length, 2);
  resetMemoryLimits();
  const roomy = harness({}, [{ status: 403, body: {} }, "network", "timeout", "timeout"]);
  await roomy.act({ action: "preparar", test: "t1" });
  for (const [resend, status] of [[false, 502], [false, 504], [true, 504], [true, 429]] as const) {
    roomy.tick();
    assert.equal((await sendLink(roomy, "t1", resend)).status, status);
  }
  assert.equal(new Set(roomy.sent.map((item) => item.body)).size, 1, "todos os envios com os mesmos bytes");
  assert.equal((await roomy.act({ action: "descartar", test: "t1", confirmation: "descartar" })).status, 400);
  assert.equal((await roomy.act({ action: "descartar", test: "t1", confirmation: "DESCARTAR" })).status, 200);
  assert.equal(roomy.state().slots.t1?.discarded?.length, 1);
  assert.equal((await roomy.act({ action: "preparar", test: "t1" })).status, 200);
  assert.match(roomy.state().slots.t1?.link?.orderNsu ?? "", /-2$/, "só um pedido novo explícito ganha identificador novo");
});

// --- M2: concorrência ----------------------------------------------------------------------

test("M2: duas instâncias preparam o mesmo pedido; o mesmo envio não sai duas vezes na mesma instância", async () => {
  const h = harness();
  await h.act({ action: "anotar", slot: "t1", verdict: "PENDENTE", note: "" });
  const snapshot = new Map(h.jar);
  const prepare = async () => {
    const copy = new Map(snapshot);
    const outcome = await handleAction({ action: "preparar", test: "t1", nonce: nonce() }, { ...h.deps, cookies: (name) => copy.get(name) }, true);
    for (const item of outcome.cookies) copy.set(item.name, item.value);
    return copy;
  };
  const [a, b] = await Promise.all([prepare(), prepare()]);
  const linkOf = (jar: Map<string, string>) => unseal<{ link: { orderNsu: string; validUntil: string; bodyHash: string } }>(jar.get(cookieName("t1")), KEY, cookieName("t1"), ADMIN.userId)?.link;
  assert.equal(linkOf(a)?.orderNsu, linkOf(b)?.orderNsu);
  assert.equal(linkOf(a)?.validUntil, linkOf(b)?.validUntil, "validade arredondada ao minuto");
  assert.equal(linkOf(a)?.bodyHash, linkOf(b)?.bodyHash, "mesmos bytes");
  resetMemoryLimits();
  const same = harness();
  await same.act({ action: "preparar", test: "t1" });
  const armed = await same.act({ action: "armar", test: "t1", resend: false });
  same.tick();
  const token = String(armed.body.token);
  const [x, y] = await Promise.all([handleAction({ action: "enviar", test: "t1", token, nonce: nonce() }, same.deps, true), handleAction({ action: "enviar", test: "t1", token, nonce: nonce() }, same.deps, true)]);
  assert.deepEqual([x.status, y.status].sort(), [201, 409]);
  assert.equal(same.sent.length, 1);
  // Residual documentado: em OUTRA instância, o mesmo token ainda não usado no cookie passaria.
  resetMemoryLimits();
  same.tick();
  const other = await handleAction({ action: "enviar", test: "t1", token, nonce: nonce() }, same.deps, true);
  assert.equal(other.status, 201, "limite conhecido: sem armazenamento compartilhado, a outra instância não sabe do uso");
  assert.equal(same.sent[1].body, same.sent[0].body);
});

// --- M3: estado perdido, corrompido ou parcial ----------------------------------------

test("M3: estado inicial, adulterado, de outra sessão, parcialmente perdido e vencido; só reiniciar explícito libera", async () => {
  assert.equal(harness().state().health, "INICIAL");
  const make = async () => { const h = harness(); await create(h, "t3"); h.tick(); return h; };
  const tampered = await make();
  tampered.jar.set(cookieName("t3"), `${tampered.jar.get(cookieName("t3"))!.slice(0, -4)}AAAA`);
  const meta = await make();
  meta.jar.set(cookieName("meta"), "lixo");
  const lost = await make();
  lost.jar.delete(cookieName("t3"));
  const foreign = await make();
  foreign.jar.set(cookieName("t3"), seal({ sid: "000000000000", verdict: "PENDENTE", note: "" }, KEY, cookieName("t3"), ADMIN.userId));
  const expired = await make();
  expired.tick(SESSION_MS);
  for (const [name, h, problem] of [["adulterado", tampered, /T3 ilegível/], ["meta", meta, /principal ilegível/], ["perdido", lost, /T3 perdido/], ["outra sessão", foreign, /outra sessão/], ["vencido", expired, /venceu/]] as const) {
    const state = h.state();
    assert.equal(state.health, "INCONSISTENTE", name);
    assert.match(state.problems.join(" "), problem, name);
    const calls = h.sent.length;
    for (const body of [{ action: "preparar", test: "t3", confirmation: "AUTORIZO" }, { action: "armar", test: "t3", resend: true }, { action: "anotar", slot: "t1", verdict: "APROVADO", note: "" }]) {
      assert.equal((await h.act(body)).status, 409, `${name}: ${body.action}`);
    }
    assert.equal(h.sent.length, calls, `${name}: nada sai para a rede`);
    assert.equal((await h.act({ action: "reiniciar", confirmation: "REINICIAR", checked: false })).status, 400);
    assert.equal((await h.act({ action: "reiniciar", confirmation: "reiniciar", checked: true })).status, 400);
    assert.equal((await h.act({ action: "reiniciar", confirmation: "REINICIAR", checked: true })).status, 200);
    assert.equal(h.state().health, "VALIDO", `${name}: reiniciado`);
    assert.equal(h.state().slots.t3, null, `${name}: o T3 recomeça vazio, só depois do reinício explícito`);
  }
  const wiped = await make();
  wiped.jar.clear();
  assert.equal(wiped.state().health, "INICIAL", "limitação: apagar tudo é indistinguível do começo");
});

// --- M4/M5: retorno --------------------------------------------------------------------

test("M4/M5: retorno processa, guarda só identificadores cifrados e redireciona na hora sem parâmetros", async () => {
  const { env, h } = httpEnv();
  const prepared = await actionResponse(post({ action: "preparar", test: "t3", confirmation: "AUTORIZO", nonce: nonce() }), env);
  h.tick();
  const armed = await actionResponse(post({ action: "armar", test: "t3", resend: false, nonce: nonce() }, { origin: SITE }, cookieHeader(prepared)), env);
  const token = String((await armed.clone().json()).token);
  const sent = await actionResponse(post({ action: "enviar", test: "t3", token, nonce: nonce() }, { origin: SITE }, cookieHeader(armed)), env);
  assert.equal(sent.status, 201);
  const jar = new Map([...parseJar(cookieHeader(prepared)), ...parseJar(cookieHeader(armed)), ...parseJar(cookieHeader(sent))]);
  const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
  const nsu = unseal<{ link: { orderNsu: string } }>(jar.get(cookieName("t3")), KEY, cookieName("t3"), ADMIN.userId)?.link.orderNsu ?? "";
  h.tick();
  const back = await returnResponse(get(`teste=t3&receipt_url=https%3A%2F%2Frecibo.infinitepay.io%2Fsegredo&order_nsu=${nsu}&slug=abc123&capture_method=pix&transaction_nsu=tx-1`, cookie), env);
  assert.equal(back.status, 303);
  assert.equal(back.headers.get("location"), `${SITE}${HOMOLOGATION_PATH}?retorno=t3`);
  assert.equal(back.headers.get("cache-control"), "no-store");
  assert.equal(back.headers.get("referrer-policy"), "no-referrer");
  assert.ok(back.headers.getSetCookie().every((item) => item.includes(`Path=${HOMOLOGATION_PATH}`)));
  const check = h.sent.at(-1);
  assert.equal(check?.url, "https://api.checkout.infinitepay.io/payment_check");
  assert.deepEqual(check?.headers, { "Content-Type": "application/json" }, "como o site: sem chave");
  const stored = JSON.stringify([...back.headers.getSetCookie(), ...h.logs]);
  for (const secret of ["recibo", "tx-1", "abc123", nsu, KEY]) assert.ok(!stored.includes(secret), secret);
  assert.equal((await returnResponse(get(`teste=t3&order_nsu=outro&slug=abc&transaction_nsu=tx`, cookie), env)).headers.get("location"), `${SITE}${HOMOLOGATION_PATH}?retorno=invalido`);
  assert.equal((await returnResponse(get(`teste=t3&order_nsu=${nsu}&slug=a<b&transaction_nsu=tx`, cookie), env)).headers.get("location"), `${SITE}${HOMOLOGATION_PATH}?retorno=invalido`);
  assert.equal((await returnResponse(get(`teste=t3&order_nsu=${nsu}&slug=abc&transaction_nsu=tx`, "aa_h4b_meta=lixo"), env)).headers.get("location"), `${SITE}${HOMOLOGATION_PATH}?retorno=inconsistente`);
});

test("M4: retorno de pedido cujo envio ficou sem resposta prova que o link existiu; segunda transação vira alarme", async () => {
  const h = harness({}, ["processed-then-timeout"]);
  await h.act({ action: "preparar", test: "t4", confirmation: "AUTORIZO" });
  h.tick();
  await sendLink(h, "t4");
  const nsu = h.state().slots.t4?.link?.orderNsu ?? "";
  h.tick();
  assert.equal((await h.back(`teste=t4&order_nsu=${nsu}&slug=s1&transaction_nsu=tx-1`)).redirect, `${HOMOLOGATION_PATH}?retorno=t4`);
  assert.equal(h.state().slots.t4?.link?.returnSeen, true);
  assert.equal((await h.act({ action: "descartar", test: "t4", confirmation: "DESCARTAR" })).status, 409, "com retorno, não se descarta");
  h.tick();
  assert.equal((await h.back(`teste=t4&order_nsu=${nsu}&slug=s1&transaction_nsu=tx-2`)).redirect, `${HOMOLOGATION_PATH}?retorno=segunda-transacao`);
  assert.equal(h.state().slots.t4?.payment?.transactionNsu, "tx-1");
  assert.equal(h.state().slots.t4?.checks?.at(-1)?.error, "SEGUNDA_TRANSACAO_NO_MESMO_LINK");
});

// --- Financeiro ---------------------------------------------------------------------------

test("dinheiro: todo pedido sai com R$ 1,00, pagamento único e sem webhook; T3/T4 só com AUTORIZO", async () => {
  const h = harness();
  assert.equal((await h.act({ action: "preparar", test: "t3" })).status, 400);
  assert.equal((await h.act({ action: "preparar", test: "t4", confirmation: "autorizo" })).status, 400);
  for (const test of ["t1", "t3", "t4", "t5"] as const) { await create(h, test); h.tick(); }
  await h.act({ action: "repetir" }); h.tick();
  await h.act({ action: "variar" });
  const links = h.sent.filter((item) => item.url.endsWith("/links"));
  assert.equal(links.length, 6);
  for (const item of links) {
    const body = JSON.parse(item.body);
    assert.deepEqual(Object.keys(body), ["handle", "order_nsu", "items", "redirect_url", "options"]);
    assert.deepEqual(body.items, [{ quantity: 1, price: PRICE_CENTS, description: body.items[0].description }]);
    assert.equal(body.items[0].price, 100);
    assert.deepEqual(Object.keys(body.options), ["single_payment", "valid_until"]);
    assert.equal(body.options.single_payment, true);
    assert.match(body.redirect_url, /^https:\/\/www\.almaazulacademy\.com\.br\/admin\/homologacao-infinitepay\/retorno\?teste=t[1345]$/);
    assert.deepEqual(item.headers, { "Content-Type": "application/json", "X-Api-Key": KEY });
  }
  assert.deepEqual([...new Set(links.map((item) => JSON.parse(item.body).options.valid_until.slice(-6)))], ["-03:00"]);
});

// --- B4: respostas sanitizadas ----------------------------------------------------------

test("B4: respostas da InfinitePay entram só como dados conferidos; a chave nunca é gravada", async () => {
  const h = harness({}, [
    { status: 200, body: { url: `https://checkout.infinitepay.io/x?k=${KEY}` } },
    { status: 200, body: { url: "javascript:alert(1)" } },
    { raw: "<html>erro</html>", status: 502 },
  ]);
  await h.act({ action: "preparar", test: "t1" });
  for (let index = 0; index < 3; index += 1) {
    h.tick();
    await sendLink(h, "t1", true);
    assert.equal(h.state().slots.t1?.link?.attempts.at(-1)?.outcome, "INCONCLUSIVA");
  }
  assert.equal(h.state().slots.t1?.link?.attempts.at(-1)?.error, "RESPOSTA_ILEGIVEL");
  const decrypted = JSON.stringify(h.state());
  assert.ok(!decrypted.includes(KEY) && !decrypted.includes("javascript:"));
  assert.ok(!everything(h).includes(KEY));
  assert.ok(h.logs.every((line) => line.startsWith("[homologacao-4b]")));
  resetMemoryLimits();
  const c = harness({}, [{ status: 200, body: { url: "https://checkout.infinitepay.io/a" } }, { status: 200, body: { paid: "true", amount: "100", paid_amount: { x: 1 }, payer_name: "Fulano", "campo estranho": 1 } }]);
  await create(c, "t3");
  const nsu = c.state().slots.t3?.link?.orderNsu ?? "";
  c.tick();
  await c.back(`teste=t3&order_nsu=${nsu}&slug=abc&transaction_nsu=tx`);
  const check = c.state().slots.t3?.checks?.[0];
  assert.deepEqual([check?.paid, check?.amount, check?.paidAmount, check?.extra], [null, null, null, ["payer_name"]]);
  assert.ok(!JSON.stringify(c.state()).includes("Fulano"));
});

// --- Limites e repetições -------------------------------------------------------------------

test("limites: ação repetida não é processada duas vezes; teto de chamadas da sessão", async () => {
  const h = harness();
  const id = nonce();
  assert.equal((await h.act({ action: "preparar", test: "t1", nonce: id })).status, 200);
  assert.equal((await handleAction({ action: "preparar", test: "t1", nonce: id }, h.deps, true)).status, 409);
  const meta = unseal<Record<string, unknown>>(h.jar.get(cookieName("meta")), KEY, cookieName("meta"), ADMIN.userId)!;
  h.jar.set(cookieName("meta"), seal({ ...meta, calls: LIMITS.gatewayCallsPerSession }, KEY, cookieName("meta"), ADMIN.userId));
  h.tick();
  const capped = await sendLink(h, "t1");
  assert.deepEqual([capped.status, capped.body.message], [429, "Limite de chamadas desta sessão de homologação atingido."]);
  assert.equal(h.sent.length, 0);
});

test("T2 repete o pedido do T1 byte a byte; T2b muda só a validade", async () => {
  const h = harness({}, [
    { status: 200, body: { url: "https://checkout.infinitepay.io/alma/x" } },
    { status: 200, body: { url: "https://checkout.infinitepay.io/alma/x" } },
    { status: 200, body: { url: "https://checkout.infinitepay.io/alma/y" } },
  ]);
  assert.equal((await h.act({ action: "repetir" })).status, 409, "sem T1");
  await create(h, "t1");
  h.tick();
  await h.act({ action: "repetir" });
  h.tick();
  await h.act({ action: "variar" });
  assert.equal(h.sent[1].body, h.sent[0].body);
  const varied = JSON.parse(h.sent[2].body);
  assert.equal(Date.parse(varied.options.valid_until) - Date.parse(JSON.parse(h.sent[0].body).options.valid_until), 60_000);
  const state = h.state();
  assert.deepEqual([state.slots.t2?.repeats?.[0].sameLinkAsT1, state.slots.t2?.repeats?.[0].identicalBody], [true, true]);
  assert.deepEqual([state.slots.t2b?.repeats?.[0].sameLinkAsT1, state.slots.t2b?.repeats?.[0].identicalBody], [false, false]);
});

test("T6: sem chave, com chave e controle", async () => {
  const h = harness({}, [
    { status: 200, body: { url: "https://checkout.infinitepay.io/alma/t3" } },
    { status: 200, body: { success: true, paid: true, amount: 100, paid_amount: 100 } },
    { status: 200, body: { success: true, paid: true, amount: 100, paid_amount: 100 } },
    { status: 200, body: { success: true, paid: false } },
  ]);
  await create(h, "t3");
  const nsu = h.state().slots.t3?.link?.orderNsu ?? "";
  h.tick();
  await h.back(`teste=t3&order_nsu=${nsu}&slug=abc123&transaction_nsu=tx-1`);
  h.tick();
  await h.act({ action: "consultar", target: "t3", record: "t6", mode: "COM_CHAVE" });
  h.tick();
  await h.act({ action: "consultar", target: "t3", record: "t6", mode: "CONTROLE" });
  assert.equal(h.sent[2].headers["X-Api-Key"], KEY);
  assert.equal(JSON.parse(h.sent[3].body).slug, "abc123x");
  assert.equal(h.sent[3].headers["X-Api-Key"], undefined);
  assert.deepEqual(h.state().slots.t6?.checks?.map((item) => [item.mode, item.paid]), [["COM_CHAVE", true], ["CONTROLE", false]]);
});

test("cifra presa ao usuário, ao teste e à chave", () => {
  const name = cookieName("t1");
  const sealed = seal({ sid: "abcdefabcdef", verdict: "APROVADO", note: "ok" }, KEY, name, ADMIN.userId);
  assert.ok(!sealed.includes("APROVADO"));
  assert.deepEqual(unseal(sealed, KEY, name, ADMIN.userId), { sid: "abcdefabcdef", verdict: "APROVADO", note: "ok" });
  assert.equal(unseal(sealed, KEY, name, "outro-usuario"), null);
  assert.equal(unseal(sealed, `${KEY}x`, name, ADMIN.userId), null);
  assert.equal(unseal(sealed, KEY, cookieName("t3"), ADMIN.userId), null);
  assert.equal(parseCookieHeader("a=1; aa_h4b_t1=xyz")(name), "xyz");
});

// --- Fronteiras -------------------------------------------------------------------------------

test("fronteiras: sem banco, sem reserva, checkout intocado; navegador só recebe tipos; rotas fora de /api/admin", () => {
  const core = code("lib/admin/infinitepay-homologation.ts");
  assert.doesNotMatch(core, /supabase|\.rpc\(|\.from\("|reservations|payment_events|webhook_url|customer|NEXT_PUBLIC/i);
  assert.deepEqual([...new Set([...core.matchAll(/call\(deps, "([^"]+)"/g)].map((item) => item[1]))].sort(), ["/links", "/payment_check"]);
  assert.doesNotMatch(core, /\bin LINK_TESTS\b|LINK_TESTS\[/, "nenhum acesso por chave dinâmica sem lista fechada");
  const panel = source("components/admin/infinitepay-homologation-panel.tsx");
  assert.match(panel, /^"use client";/);
  assert.match(panel, /^import type \{[^}]+\} from "@\/lib\/admin\/infinitepay-homologation";$/m);
  assert.doesNotMatch(panel, /INFINITEPAY_API_KEY|process\.env|infinitepay-homologation-(server|http)/);
  assert.match(panel, /rel="noopener noreferrer"/);
  assert.match(panel, /createTabSync\(\(\) => router\.refresh\(\)\)[\s\S]*return \(\) => \{ sync\.close\(\)/, "um canal por página, fechado ao sair");
  assert.match(panel, /tabs\.current\?\.notify\(\)/);
  assert.match(panel, /await runExclusive\(job,/);
  assert.doesNotMatch(panel, /new BroadcastChannel|navigator\.locks|locks\.request/, "nada de canal ou trava criado por operação no painel");
  assert.match(panel, /action: "armar"[\s\S]*action: "enviar", test, token/, "o painel sempre arma antes de enviar");
  assert.doesNotMatch(panel, /action: "enviar", test, resend/);
  assert.match(panel, /Use uma aba só/);
  assert.match(panel, /Isto não prova pagamento/);
  const page = code("app/admin/homologacao-infinitepay/page.tsx");
  assert.match(page, /if \(!isHomologationEnabled\(\)\) notFound\(\);[\s\S]*requireAdmin\(\);[\s\S]*role !== "ADMIN"\) notFound\(\)/);
  for (const file of ["app/api/reservations/route.ts", "lib/reservations/checkout.ts", "lib/payments/infinitepay.ts", "app/api/payments/infinitepay/webhook/route.ts", "components/admin/admin-shell.tsx", "lib/admin/http.ts", "middleware.ts"]) {
    assert.doesNotMatch(source(file), /homologacao|homologation/i, file);
  }
  assert.match(source(".env.example"), /^# INFINITEPAY_HOMOLOGATION_ENABLED=true$/m);
});

// --- Limite do corpo (correção 2) ------------------------------------------------------

function streamed(chunks: Uint8Array[], headers: Record<string, string> = {}) {
  let index = 0;
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) { pulled += 1; controller.enqueue(chunks[index++]); } else controller.close();
    },
  });
  const request = new Request(`${SITE}${HOMOLOGATION_PATH}/acao`, { method: "POST", headers: { "content-type": "application/json", origin: SITE, ...headers }, body, duplex: "half" } as RequestInit);
  return { request, pulled: () => pulled };
}
const bytes = (text: string) => new TextEncoder().encode(text);

test("corpo: o teto de 4 KB vale para o que chega, com ou sem Content-Length, inteiro ou em partes", async () => {
  assert.equal(MAX_BODY_BYTES, 4_096);
  const valid = { action: "anotar", slot: "t1", verdict: "APROVADO", note: "ok", nonce: nonce() };
  // Corpo válido.
  assert.deepEqual(await readLimitedJson(post(valid), MAX_BODY_BYTES), { tooLarge: false, value: valid });
  // Acima do teto, com Content-Length verdadeiro.
  const big = JSON.stringify({ ...valid, note: "x".repeat(5_000) });
  assert.equal((await readLimitedJson(new Request(`${SITE}/x`, { method: "POST", body: big, headers: { "content-length": String(big.length) } }), MAX_BODY_BYTES)).tooLarge, true);
  // Sem Content-Length (corpo em stream).
  const noLength = streamed([bytes(big)]);
  assert.equal(noLength.request.headers.get("content-length"), null);
  assert.equal((await readLimitedJson(noLength.request, MAX_BODY_BYTES)).tooLarge, true);
  // Content-Length mentiroso (declara pouco, manda muito).
  const lying = streamed([bytes(big)], { "content-length": "10" });
  assert.equal((await readLimitedJson(lying.request, MAX_BODY_BYTES)).tooLarge, true);
  // Em partes: para de ler assim que passa do teto.
  const pieces = Array.from({ length: 50 }, () => bytes("x".repeat(1_000)));
  const chunked = streamed(pieces);
  assert.equal((await readLimitedJson(chunked.request, MAX_BODY_BYTES)).tooLarge, true);
  assert.ok(chunked.pulled() <= 6, `leu ${chunked.pulled()} de 50 partes`);
  // Em partes e dentro do teto: aceito, montado na ordem.
  const ok = JSON.stringify(valid);
  const split = streamed([bytes(ok.slice(0, 10)), bytes(ok.slice(10, 40)), bytes(ok.slice(40))]);
  assert.deepEqual(await readLimitedJson(split.request, MAX_BODY_BYTES), { tooLarge: false, value: valid });
  // UTF-8 inválido ou JSON inválido: não é "grande demais", é recusado adiante.
  assert.deepEqual(await readLimitedJson(streamed([new Uint8Array([0xff, 0xfe])]).request, MAX_BODY_BYTES), { tooLarge: false, value: null });
});

test("corpo: a rota responde 413 pelo tamanho real, mantendo a régua de acesso antes", async () => {
  const { env, h } = httpEnv();
  const big = JSON.stringify({ action: "anotar", slot: "t1", verdict: "APROVADO", note: "x".repeat(5_000), nonce: nonce() });
  for (const request of [
    streamed([bytes(big)]).request,
    streamed([bytes(big)], { "content-length": "10" }).request,
    streamed(Array.from({ length: 10 }, (_, index) => bytes(big.slice(index * 600, (index + 1) * 600)))).request,
  ]) {
    assert.equal((await actionResponse(request, env)).status, 413);
  }
  assert.equal(h.sent.length, 0);
  assert.equal((await actionResponse(streamed([bytes(big)]).request, httpEnv({ role: "OPERATOR" }).env)).status, 403, "papel antes do corpo");
  assert.equal((await actionResponse(streamed([bytes(big)]).request, httpEnv({ enabled: false }).env)).status, 404, "variável antes de tudo");
  const cross = streamed([bytes(big)], { origin: "https://evil.example" }).request;
  assert.equal((await actionResponse(cross, env)).status, 403, "origem antes do corpo");
  const fine = await actionResponse(streamed([bytes(JSON.stringify({ action: "anotar", slot: "t1", verdict: "APROVADO", note: "ok", nonce: nonce() }))]).request, env);
  assert.equal(fine.status, 200);
});

// --- Canal entre abas (correção 3) ---------------------------------------------------------

function fakeChannels() {
  const created: Array<ChannelLike & { listeners: number; closed: boolean; posted: number }> = [];
  const factory = () => {
    const listeners = new Set<() => void>();
    const channel = {
      listeners: 0, closed: false, posted: 0,
      postMessage() { channel.posted += 1; },
      close() { channel.closed = true; },
      addEventListener(_type: "message", listener: () => void) { listeners.add(listener); channel.listeners = listeners.size; },
      removeEventListener(_type: "message", listener: () => void) { listeners.delete(listener); channel.listeners = listeners.size; },
      fire() { for (const listener of listeners) listener(); },
    };
    created.push(channel);
    return channel;
  };
  return { created, factory };
}

test("abas: um canal por página, avisos sem criar canais novos, ouvinte removido e canal fechado ao sair", () => {
  const { created, factory } = fakeChannels();
  let changes = 0;
  const sync = createTabSync(() => { changes += 1; }, factory);
  for (let index = 0; index < 50; index += 1) sync.notify();
  assert.equal(created.length, 1, "50 operações, um canal só");
  assert.equal(created[0].posted, 50);
  assert.equal(created[0].listeners, 1);
  (created[0] as unknown as { fire(): void }).fire();
  assert.equal(changes, 1, "aviso de outra aba atualiza a página");
  sync.close();
  sync.close();
  assert.deepEqual([created[0].closed, created[0].listeners], [true, 0]);
  sync.notify();
  assert.equal(created[0].posted, 50, "fechado não avisa mais");
  // Montar e desmontar várias vezes (navegação, modo estrito): nenhum canal fica aberto.
  for (let index = 0; index < 5; index += 1) createTabSync(() => undefined, factory).close();
  assert.ok(created.every((item) => item.closed && item.listeners === 0));
  // Sem suporte no navegador: segue sem erro.
  const none = createTabSync(() => undefined, () => null);
  none.notify();
  none.close();
  const throwing = createTabSync(() => undefined, () => { throw new Error("sem suporte"); });
  throwing.notify();
  assert.equal(TAB_CHANNEL, "alma-azul-homologacao-4b");
});

test("abas: uma operação por vez com trava do navegador; sem trava, roda direto", async () => {
  let held = false;
  const order: string[] = [];
  const locks = {
    async request(_name: string, _options: { ifAvailable: boolean }, callback: (lock: unknown) => Promise<void>) {
      if (held) return callback(null);
      held = true;
      try { return await callback({}); } finally { held = false; }
    },
  };
  let release!: () => void;
  const first = runExclusive(() => new Promise<void>((done) => { order.push("primeira"); release = done; }), () => order.push("ocupada-1"), locks);
  await runExclusive(async () => { order.push("segunda"); }, () => order.push("ocupada-2"), locks);
  release();
  await first;
  assert.deepEqual(order, ["primeira", "ocupada-2"]);
  const direct: string[] = [];
  await runExclusive(async () => { direct.push("rodou"); }, () => direct.push("ocupada"), null);
  assert.deepEqual(direct, ["rodou"]);
});
