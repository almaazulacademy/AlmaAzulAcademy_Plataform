/** Homologação 4B-2 pelo painel: acesso, limites, cifra, validação e segurança. Sem rede, sem banco. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { beforeEach } from "node:test";

import {
  COOKIE_MAX_AGE, LIMITS, PRICE_CENTS, RETURN_PATH, cookieName, handleAction, handleReturn, isHomologationEnabled, readState, resetMemoryLimits, seal, unseal,
  type Deps,
} from "../lib/admin/infinitepay-homologation.ts";

const KEY = "inchk_chave_ficticia_homologacao_123456";
const ADMIN = { userId: "a0000000-0000-4000-8000-000000000001", role: "ADMIN" };
const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const nonce = () => crypto.randomUUID();

type Sent = { url: string; headers: Record<string, string>; body: string };
function harness(overrides: Partial<Deps> = {}, replies: Array<{ status: number; body: unknown } | Error> = []) {
  const jar = new Map<string, string>();
  const sent: Sent[] = [];
  const logs: string[] = [];
  let clock = Date.parse("2026-12-03T13:00:00.000Z");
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
      if (reply instanceof Error) throw reply;
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
    now: () => new Date(clock),
    log: (line) => { logs.push(line); },
    random: () => "a1b2c3d4",
    ...overrides,
  };
  const apply = <T extends { cookies: Array<{ name: string; value: string }> }>(outcome: T) => { for (const item of outcome.cookies) jar.set(item.name, item.value); return outcome; };
  return {
    deps, jar, sent, logs,
    tick: (ms = 6_000) => { clock += ms; },
    act: async (body: Record<string, unknown>, sameOrigin = true) => apply(await handleAction({ nonce: nonce(), ...body }, deps, sameOrigin)),
    back: async (query: string) => apply(await handleReturn(new URLSearchParams(query), deps)),
    state: () => readState(deps),
  };
}
const everything = (h: ReturnType<typeof harness>) => JSON.stringify({ cookies: [...h.jar.values()], logs: h.logs });

beforeEach(() => resetMemoryLimits());

test("desligada: tudo é 404, inclusive o retorno, e nada sai para a rede", async () => {
  const h = harness({ enabled: false });
  assert.equal((await h.act({ action: "criar", test: "t1" })).status, 404);
  assert.equal((await h.back("teste=t3&order_nsu=x&slug=y&transaction_nsu=z")).status, 404);
  assert.equal(h.sent.length, 0);
  for (const [value, expected] of [[undefined, false], ["1", false], ["TRUE", false], ["true", true], [" true ", true]] as const) {
    assert.equal(isHomologationEnabled({ INFINITEPAY_HOMOLOGATION_ENABLED: value }), expected, String(value));
  }
});

test("acesso: só ADMIN; OPERATOR, instrutor, sem sessão e outra origem são recusados antes de qualquer coisa", async () => {
  const cases: Array<[Partial<Deps>, boolean, number]> = [
    [{ actor: null }, true, 401],
    [{ actor: { userId: ADMIN.userId, role: "OPERATOR" } }, true, 403],
    [{ actor: { userId: ADMIN.userId, role: "INSTRUCTOR" } }, true, 403],
    [{}, false, 403],
    [{ apiKey: undefined }, true, 503],
    [{ apiKey: "curta" }, true, 503],
    [{ handle: "$com espaço" }, true, 503],
  ];
  for (const [overrides, sameOrigin, status] of cases) {
    const h = harness(overrides);
    assert.equal((await h.act({ action: "criar", test: "t1" }, sameOrigin)).status, status, JSON.stringify(overrides));
    assert.equal(h.sent.length, 0);
  }
  const anonymous = harness({ actor: null });
  const back = await anonymous.back("teste=t3&order_nsu=x&slug=y&transaction_nsu=z");
  assert.equal(back.redirect, "/login?next=%2Fadmin%2Fhomologacao-infinitepay");
  assert.equal((await harness({ actor: { userId: ADMIN.userId, role: "OPERATOR" } }).back("teste=t3")).status, 403);
});

test("T1: pedido de R$ 1,00 com pagamento único e validade, chave só no cabeçalho, sem webhook nem cliente", async () => {
  const h = harness();
  const outcome = await h.act({ action: "criar", test: "t1" });
  assert.equal(outcome.status, 201);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].url, "https://api.checkout.infinitepay.io/links");
  assert.deepEqual(h.sent[0].headers, { "Content-Type": "application/json", "X-Api-Key": KEY });
  const body = JSON.parse(h.sent[0].body);
  assert.equal(PRICE_CENTS, 100);
  assert.deepEqual(body.items, [{ quantity: 1, price: 100, description: "Homologação 4B (t1) — teste, não é reserva" }]);
  assert.deepEqual(body.options, { single_payment: true, valid_until: "2026-12-03T11:00:00-03:00" });
  assert.equal(body.order_nsu, "homolog-4b-t1-20261203130000-a1b2c3d4");
  assert.equal(body.redirect_url, `https://www.almaazulacademy.com.br${RETURN_PATH}?teste=t1`);
  for (const field of ["webhook_url", "webhook", "customer", "address"]) assert.ok(!(field in body), field);
  assert.ok(!h.sent[0].body.includes(KEY));
  const link = h.state().slots.t1.link;
  assert.equal(link?.url, "https://checkout.infinitepay.io/alma/1");
  assert.equal(link?.minutes, 60);
  assert.ok(!JSON.stringify(outcome.body).includes(KEY));
});

test("cada teste tem validade fixa; parâmetros extras, testes inexistentes e valores livres são recusados", async () => {
  const h = harness();
  for (const body of [
    { action: "criar", test: "t1", minutes: 120 },
    { action: "criar", test: "t1", price: 5000 },
    { action: "criar", test: "t9" },
    { action: "criar", test: "t2" },
    { action: "pagar", test: "t3" },
    { action: "consultar", target: "t3", record: "t3", mode: "COM_CHAVE" },
    { action: "consultar", target: "t1", record: "t6", mode: "SEM_CHAVE" },
    { action: "anotar", slot: "t1", verdict: "OK", note: "" },
    { action: "anotar", slot: "t1", verdict: "APROVADO", note: "x".repeat(LIMITS.noteChars + 1) },
  ]) {
    assert.equal((await h.act(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await handleAction({ action: "criar", test: "t1", nonce: "nao-e-uuid" }, h.deps, true)).status, 400);
  assert.equal(h.sent.length, 0);
  for (const [test, minutes] of [["t5", 3], ["t4", 5], ["t3", 60]] as const) {
    h.tick();
    await h.act({ action: "criar", test, ...(test === "t5" ? {} : { confirmation: "AUTORIZO" }) });
    assert.equal(h.state().slots[test].link?.minutes, minutes);
  }
});

test("testes com dinheiro exigem AUTORIZO; um link por teste; ação repetida não chama a InfinitePay de novo", async () => {
  const h = harness();
  assert.equal((await h.act({ action: "criar", test: "t3" })).status, 400);
  assert.equal((await h.act({ action: "criar", test: "t3", confirmation: "sim" })).status, 400);
  assert.equal(h.sent.length, 0);
  const id = nonce();
  const first = await handleAction({ action: "criar", test: "t3", confirmation: "AUTORIZO", nonce: id }, h.deps, true);
  for (const item of first.cookies) h.jar.set(item.name, item.value);
  assert.equal(first.status, 201);
  h.tick();
  assert.equal((await handleAction({ action: "criar", test: "t3", confirmation: "AUTORIZO", nonce: id }, h.deps, true)).status, 409, "mesmo nonce");
  assert.equal((await h.act({ action: "criar", test: "t3", confirmation: "AUTORIZO" })).status, 409, "já tem link");
  assert.equal(h.sent.length, 1);
  assert.ok(h.state().slots.t3.authorizedAt);
});

test("limites: intervalo mínimo, teto diário e tentativas de link por teste", async () => {
  const h = harness({}, [{ status: 500, body: {} }, { status: 500, body: {} }]);
  assert.equal((await h.act({ action: "criar", test: "t1" })).status, 502);
  assert.equal((await h.act({ action: "criar", test: "t5" })).status, 429, "menos de 5 s");
  h.tick();
  assert.equal((await h.act({ action: "criar", test: "t1" })).status, 502);
  h.tick();
  assert.equal((await h.act({ action: "criar", test: "t1" })).status, 429, "duas tentativas por teste");
  assert.equal(h.sent.length, 2);
  // Teto diário vindo do estado cifrado.
  resetMemoryLimits();
  const full = harness();
  const now = full.deps.now().getTime();
  full.jar.set(cookieName("meta"), seal({ ops: Array.from({ length: LIMITS.gatewayCallsPerDay }, (_, index) => now - 3_600_000 - index * 1_000), nonces: [] }, KEY, cookieName("meta"), ADMIN.userId));
  const capped = await full.act({ action: "criar", test: "t1" });
  assert.deepEqual([capped.status, capped.body.message], [429, "Limite diário de chamadas da homologação atingido."]);
  assert.equal(full.sent.length, 0);
  // Apagar os cookies não zera o limite: a instância também lembra.
  resetMemoryLimits();
  const forgetful = harness();
  await forgetful.act({ action: "criar", test: "t1" });
  forgetful.jar.clear();
  forgetful.tick(1_000);
  assert.equal((await forgetful.act({ action: "criar", test: "t5" })).status, 429);
  assert.equal(forgetful.sent.length, 1);
});

test("T2 repete o pedido byte a byte; T2b muda só a validade; com limite", async () => {
  const h = harness({}, [
    { status: 200, body: { url: "https://checkout.infinitepay.io/alma/x" } },
    { status: 200, body: { url: "https://checkout.infinitepay.io/alma/x" } },
    { status: 200, body: { url: "https://checkout.infinitepay.io/alma/y" } },
  ]);
  assert.equal((await h.act({ action: "repetir" })).status, 409, "sem T1");
  await h.act({ action: "criar", test: "t1" });
  h.tick();
  await h.act({ action: "repetir" });
  h.tick();
  await h.act({ action: "variar" });
  assert.equal(h.sent[1].body, h.sent[0].body);
  const varied = JSON.parse(h.sent[2].body);
  assert.equal(varied.options.valid_until, "2026-12-03T11:01:00-03:00");
  assert.deepEqual({ ...varied, options: null }, { ...JSON.parse(h.sent[0].body), options: null });
  const state = h.state();
  assert.deepEqual([state.slots.t2.repeats?.[0].sameLinkAsT1, state.slots.t2.repeats?.[0].identicalBody], [true, true]);
  assert.deepEqual([state.slots.t2b.repeats?.[0].sameLinkAsT1, state.slots.t2b.repeats?.[0].identicalBody], [false, false]);
  for (let index = 0; index < LIMITS.repeatsPerKind; index += 1) { h.tick(); await h.act({ action: "repetir" }); }
  assert.equal(h.state().slots.t2.repeats?.length, LIMITS.repeatsPerKind);
});

test("retorno: guarda só os identificadores (cifrados), consulta sem chave e volta sem nada na URL", async () => {
  const h = harness();
  await h.act({ action: "criar", test: "t3", confirmation: "AUTORIZO" });
  const nsu = h.state().slots.t3.link?.orderNsu ?? "";
  h.tick();
  assert.equal((await h.back(`teste=t3&order_nsu=outro&slug=abc&transaction_nsu=tx1`)).redirect, "/admin/homologacao-infinitepay?retorno=invalido");
  assert.equal((await h.back(`teste=t9&order_nsu=${nsu}&slug=abc&transaction_nsu=tx1`)).redirect, "/admin/homologacao-infinitepay?retorno=invalido");
  assert.equal((await h.back(`teste=t3&order_nsu=${nsu}&slug=a<b&transaction_nsu=tx1`)).redirect, "/admin/homologacao-infinitepay?retorno=invalido");
  const back = await h.back(`teste=t3&receipt_url=https%3A%2F%2Frecibo.infinitepay.io%2Fsegredo&order_nsu=${nsu}&slug=abc123&capture_method=pix&transaction_nsu=tx-1`);
  assert.equal(back.status, 303);
  assert.equal(back.redirect, "/admin/homologacao-infinitepay?retorno=t3");
  const check = h.sent.at(-1);
  assert.equal(check?.url, "https://api.checkout.infinitepay.io/payment_check");
  assert.deepEqual(check?.headers, { "Content-Type": "application/json" }, "como o site: sem chave");
  assert.deepEqual(JSON.parse(check?.body ?? "{}"), { handle: "alma-azul-test", order_nsu: nsu, transaction_nsu: "tx-1", slug: "abc123" });
  const state = h.state();
  assert.deepEqual(state.slots.t3.payment && { ...state.slots.t3.payment, returnedAt: "" }, { transactionNsu: "tx-1", slug: "abc123", captureMethod: "pix", returnedAt: "" });
  assert.ok(!everything(h).includes("recibo") && !everything(h).includes("tx-1") && !everything(h).includes(nsu), "nada legível nos cookies nem nos logs");
  // Segunda transação no mesmo link: alarme, sem sobrescrever a primeira.
  h.tick();
  assert.equal((await h.back(`teste=t3&order_nsu=${nsu}&slug=abc123&transaction_nsu=tx-2`)).redirect, "/admin/homologacao-infinitepay?retorno=segunda-transacao");
  assert.equal(h.state().slots.t3.payment?.transactionNsu, "tx-1");
  assert.equal(h.state().slots.t3.checks?.at(-1)?.error, "SEGUNDA_TRANSACAO_NO_MESMO_LINK");
});

test("T6: sem chave, com chave e controle; só os campos documentados são guardados", async () => {
  const h = harness({}, [
    { status: 200, body: { url: "https://checkout.infinitepay.io/alma/t3" } },
    { status: 200, body: { success: true, paid: true, amount: 100, paid_amount: 100, capture_method: "pix", payer_name: "Fulano", document: "000" } },
    { status: 200, body: { success: true, paid: true, amount: 100, paid_amount: 100 } },
    { status: 200, body: { success: true, paid: false } },
  ]);
  assert.equal((await h.act({ action: "consultar", target: "t3", record: "t6", mode: "SEM_CHAVE" })).status, 409, "sem pagamento");
  await h.act({ action: "criar", test: "t3", confirmation: "AUTORIZO" });
  const nsu = h.state().slots.t3.link?.orderNsu ?? "";
  h.tick();
  await h.back(`teste=t3&order_nsu=${nsu}&slug=abc123&transaction_nsu=tx-1`);
  h.tick();
  await h.act({ action: "consultar", target: "t3", record: "t6", mode: "COM_CHAVE" });
  h.tick();
  await h.act({ action: "consultar", target: "t3", record: "t6", mode: "CONTROLE" });
  assert.equal(h.sent[2].headers["X-Api-Key"], KEY);
  assert.equal(JSON.parse(h.sent[3].body).slug, "abc123x");
  assert.equal(h.sent[3].headers["X-Api-Key"], undefined);
  const first = h.state().slots.t3.checks?.[0];
  assert.deepEqual([first?.paid, first?.amount, first?.paidAmount, first?.otherFields], [true, 100, 100, ["payer_name", "document"]]);
  assert.ok(!JSON.stringify(h.state()).includes("Fulano"));
  assert.deepEqual(h.state().slots.t6.checks?.map((item) => [item.mode, item.paid]), [["COM_CHAVE", true], ["CONTROLE", false]]);
});

test("falha de rede e resposta sem link ficam registradas sem a chave; anotação limpa caracteres de controle", async () => {
  const h = harness({}, [new TypeError("fetch failed"), { status: 403, body: { message: `forbidden ${KEY}` } }]);
  assert.equal((await h.act({ action: "criar", test: "t1" })).status, 502);
  assert.equal(h.state().slots.t1.link?.error, "FALHA_DE_REDE");
  h.tick();
  assert.equal((await h.act({ action: "criar", test: "t1" })).status, 502);
  assert.equal(h.state().slots.t1.link?.http, 403);
  await h.act({ action: "anotar", slot: "t1", verdict: "REPROVADO", note: "chave\u0000recusada\nhoje" });
  assert.deepEqual([h.state().slots.t1.verdict, h.state().slots.t1.note], ["REPROVADO", "chave recusada hoje"]);
  assert.ok(!everything(h).includes(KEY));
  assert.ok(h.logs.every((line) => line.startsWith("[homologacao-4b]") && !line.includes(KEY)));
});

test("estado cifrado e preso ao usuário: adulterado, de outro usuário ou de outra chave vira vazio", () => {
  const name = cookieName("t1");
  const sealed = seal({ verdict: "APROVADO", note: "ok" }, KEY, name, ADMIN.userId);
  assert.ok(!sealed.includes("APROVADO"));
  assert.deepEqual(unseal(sealed, KEY, name, ADMIN.userId), { verdict: "APROVADO", note: "ok" });
  assert.equal(unseal(sealed, KEY, name, "outro-usuario"), null);
  assert.equal(unseal(sealed, `${KEY}x`, name, ADMIN.userId), null);
  assert.equal(unseal(sealed, KEY, cookieName("t3"), ADMIN.userId), null, "não serve em outro teste");
  assert.equal(unseal(`${sealed.slice(0, -2)}AA`, KEY, name, ADMIN.userId), null);
  assert.equal(COOKIE_MAX_AGE, 86_400);
});

test("rotas, página e fronteiras: régua em cada rota, sem banco, sem reserva, checkout intocado", () => {
  const core = source("lib/admin/infinitepay-homologation.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(core, /supabase|\.rpc\(|\.from\("|reservations|payment_events|webhook_url|customer|NEXT_PUBLIC/i);
  assert.deepEqual([...new Set([...core.matchAll(/call\(deps, "([^"]+)"/g)].map((item) => item[1]))].sort(), ["/links", "/payment_check"]);
  const post = source("app/api/admin/homologacao-infinitepay/route.ts");
  assert.match(post, /await authorizeHomologationApi\(\);[\s\S]*handleAction\(body, await homologationDeps\(\{ userId, role \}\), isSameOriginRequest\(request\)\)/);
  assert.match(source("app/api/admin/homologacao-infinitepay/retorno/route.ts"), /await authorizeHomologationApi\(\);[\s\S]*handleReturn\(/);
  const http = source("lib/admin/http.ts");
  const homologationGate = http.slice(http.indexOf("export async function authorizeHomologationApi"));
  assert.match(homologationGate, /if \(!isHomologationEnabled\(\)\)[\s\S]*status: 404[\s\S]*await authorizeAdminApi\(\)[\s\S]*role !== "ADMIN"\) return \{ context: null, response: denied\(403\) \}/);
  const page = source("app/admin/homologacao-infinitepay/page.tsx");
  assert.match(page, /if \(!isHomologationEnabled\(\)\) notFound\(\);[\s\S]*requireAdmin\(\);[\s\S]*role !== "ADMIN"\) notFound\(\)/);
  assert.match(page, /robots: \{ index: false, follow: false \}/);
  const panel = source("components/admin/infinitepay-homologation-panel.tsx");
  assert.match(panel, /^"use client";/);
  assert.match(panel, /^import type \{[^}]+\} from "@\/lib\/admin\/infinitepay-homologation";$/m, "o navegador só recebe tipos");
  assert.doesNotMatch(panel, /INFINITEPAY_API_KEY|process\.env|infinitepay-homologation-server/);
  assert.match(panel, /rel="noopener noreferrer"/);
  for (const file of ["app/api/reservations/route.ts", "lib/reservations/checkout.ts", "lib/payments/infinitepay.ts", "app/api/payments/infinitepay/webhook/route.ts", "components/admin/admin-shell.tsx"]) {
    assert.doesNotMatch(source(file), /homologacao|homologation/i, file);
  }
  assert.match(source(".env.example"), /^# INFINITEPAY_HOMOLOGATION_ENABLED=true$/m);
});
