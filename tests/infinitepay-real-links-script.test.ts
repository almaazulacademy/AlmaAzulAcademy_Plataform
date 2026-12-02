/** Script da homologação real (4B-2): sem rede, com a InfinitePay simulada e pasta temporária. */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  PRICE_CENTS, RETURN_URL, assertNoSecret, buildLinkBody, buildPaymentCheckBody, cleanPastedSecret, formatValidUntil, makeOrderNsu, parseReturnUrl, pickPaymentCheck, run, type Deps,
} from "../scripts/homologation/infinitepay-real-links.ts";

const KEY = "inchk_chave_ficticia_do_teste_987654321";
const NOW = new Date("2026-12-03T13:00:00.000Z");

type Call = { url: string; headers: Record<string, string>; body: string };
function deps(overrides: Partial<Deps> & { answers?: string[]; replies?: Array<{ status: number; body: unknown }> } = {}) {
  const calls: Call[] = [];
  const lines: string[] = [];
  const answers = overrides.answers ?? ["SIM"];
  const replies = [...(overrides.replies ?? [{ status: 200, body: { url: "https://checkout.infinitepay.io/alma/abc" } }])];
  const value: Deps = {
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), headers: init.headers as Record<string, string>, body: String(init.body) });
      const reply = replies.shift() ?? { status: 200, body: { url: "https://checkout.infinitepay.io/alma/abc" } };
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
    readSecret: async () => KEY,
    readLine: async () => answers.shift() ?? "",
    now: () => NOW,
    random: () => "a1b2c3",
    dir: mkdtempSync(join(tmpdir(), "homolog-4b-")),
    log: (line) => { lines.push(line); },
    env: { INFINITEPAY_HANDLE: "alma-azul-test" },
    ...overrides,
  };
  return { deps: value, calls, lines };
}
const files = (dir: string) => readdirSync(dir).sort();
const everything = (dir: string) => files(dir).map((file) => readFileSync(join(dir, file), "utf8")).join("\n");

test("pedido: R$ 1,00 fixo, um item, pagamento único e validade; sem webhook, sem cliente, sem desconto", () => {
  const body = JSON.parse(buildLinkBody({ handle: "alma-azul-test", orderNsu: "homolog-4b-t1-20261203130000-a1b2c3", label: "t1", validUntil: "2026-12-03T11:00:00-03:00" }));
  assert.equal(PRICE_CENTS, 100);
  assert.deepEqual(body.items, [{ quantity: 1, price: 100, description: "Homologação 4B (t1) — teste, não é reserva" }]);
  assert.deepEqual(body.options, { single_payment: true, valid_until: "2026-12-03T11:00:00-03:00" });
  assert.equal(body.redirect_url, RETURN_URL);
  assert.equal(new URL(RETURN_URL).pathname, "/", "retorno na página inicial, nunca em /pagamento/retorno");
  for (const field of ["webhook_url", "webhook", "customer", "address"]) assert.ok(!(field in body), field);
  assert.ok(!("discounts" in body.options) && !("assured_installments" in body.options));
  assert.throws(() => buildLinkBody({ handle: "$alma\nX", orderNsu: "x", label: "t1", validUntil: "x" }), /Handle inválida/);
});

test("identificadores exclusivos, nunca com cara de reserva; validade em Brasília", () => {
  const nsu = makeOrderNsu("t3", NOW, "a1b2c3");
  assert.equal(nsu, "homolog-4b-t3-20261203130000-a1b2c3");
  assert.doesNotMatch(nsu, /^[0-9a-f]{8}-[0-9a-f]{4}-/);
  for (const label of ["t0", "t8", "T1", "reserva", "t1-x", ""]) assert.throws(() => makeOrderNsu(label, NOW, "a1b2c3"), /Rótulo inválido/);
  assert.equal(formatValidUntil(new Date("2026-12-03T14:05:30.900Z")), "2026-12-03T11:05:30-03:00");
});

test("URL de retorno: extrai o que o payment_check exige; recusa o incompleto", () => {
  const parsed = parseReturnUrl(`${RETURN_URL}&receipt_url=https%3A%2F%2Frecibo&order_nsu=homolog-4b-t3-1&slug=abc123&capture_method=pix&transaction_nsu=tx-1`);
  assert.deepEqual(parsed, { orderNsu: "homolog-4b-t3-1", transactionNsu: "tx-1", slug: "abc123", captureMethod: "pix" });
  assert.throws(() => parseReturnUrl(`${RETURN_URL}&order_nsu=x&slug=y`), /transactionNsu/);
  assert.throws(() => parseReturnUrl("não é url"), /inválida/);
  assert.deepEqual(JSON.parse(buildPaymentCheckBody({ handle: "h", orderNsu: "o", transactionNsu: "t", slug: "s" })), { handle: "h", order_nsu: "o", transaction_nsu: "t", slug: "s" });
});

test("simular: mostra o pedido sem rede, sem chave e sem gravar", async () => {
  const { deps: d, calls, lines } = deps();
  let asked = false;
  await run(["simular", "t1", "--minutos", "10"], { ...d, readSecret: async () => { asked = true; return KEY; } });
  assert.equal(calls.length, 0);
  assert.equal(asked, false);
  assert.match(lines.join("\n"), /"valid_until":"2026-12-03T10:10:00-03:00"/);
  assert.deepEqual(files(d.dir), []);
});

test("criar: confirmação obrigatória, chave só no cabeçalho, registro sem a chave e só para o dono", async () => {
  const cancelled = deps({ answers: ["sim"] });
  await assert.rejects(run(["criar", "t1"], cancelled.deps), /Cancelado/);
  assert.equal(cancelled.calls.length, 0);

  const { deps: d, calls, lines } = deps();
  await run(["criar", "t1", "--minutos", "60"], d);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.checkout.infinitepay.io/links");
  assert.deepEqual(calls[0].headers, { "Content-Type": "application/json", "X-Api-Key": KEY });
  assert.ok(!calls[0].body.includes(KEY));
  const saved = JSON.parse(readFileSync(join(d.dir, "t1.json"), "utf8"));
  assert.equal(saved.linkUrl, "https://checkout.infinitepay.io/alma/abc");
  assert.equal(saved.validUntil, "2026-12-03T11:00:00-03:00");
  assert.equal(saved.pedido, calls[0].body);
  assert.ok(!everything(d.dir).includes(KEY) && !lines.join("\n").includes(KEY));
  assert.equal(statSync(join(d.dir, "t1.json")).mode & 0o777, 0o600);
  await assert.rejects(run(["criar", "t1"], d), /Já existe/);
  for (const minutes of ["2", "121", "x"]) await assert.rejects(run(["criar", "t9b", "--minutos", minutes], d), /minutos|Rótulo/);
});

test("repetir manda o mesmo pedido byte a byte; variar muda só a validade", async () => {
  const { deps: d, calls } = deps({ answers: ["SIM", "SIM", "SIM"], replies: [
    { status: 200, body: { url: "https://checkout.infinitepay.io/alma/abc" } },
    { status: 200, body: { url: "https://checkout.infinitepay.io/alma/abc" } },
    { status: 200, body: { url: "https://checkout.infinitepay.io/alma/def" } },
  ] });
  await run(["criar", "t2"], d);
  await run(["repetir", "t2"], d);
  await run(["variar", "t2"], d);
  assert.equal(calls[1].body, calls[0].body);
  const varied = JSON.parse(calls[2].body);
  assert.equal(varied.options.valid_until, "2026-12-03T11:01:00-03:00");
  assert.deepEqual({ ...varied, options: null }, { ...JSON.parse(calls[0].body), options: null });
  assert.equal(JSON.parse(readFileSync(join(d.dir, "t2-repeticao.json"), "utf8")).mesmoLinkDoOriginal, true);
  assert.equal(JSON.parse(readFileSync(join(d.dir, "t2-variacao.json"), "utf8")).mesmoLinkDoOriginal, false);
});

test("consultar: URL colada no prompt (nunca no histórico), só do link certo, sem chave por padrão; controle troca o slug", async () => {
  const back = (orderNsu: string) => `${RETURN_URL}&receipt_url=https%3A%2F%2Frecibo.infinitepay.io%2Fsegredo&order_nsu=${orderNsu}&slug=abc123&capture_method=pix&transaction_nsu=tx-1`;
  const answers: string[] = ["SIM"];
  const { deps: d, calls, lines } = deps({ answers, replies: [
    { status: 200, body: { url: "https://checkout.infinitepay.io/alma/abc" } },
    { status: 200, body: { success: true, paid: true, amount: 100, paid_amount: 100, capture_method: "pix", payer_name: "Fulano", document: "000" } },
    { status: 200, body: { success: true, paid: false } },
    { status: 403, body: { message: `forbidden ${KEY}` } },
  ] });
  await run(["criar", "t3"], d);
  const { orderNsu } = JSON.parse(readFileSync(join(d.dir, "t3.json"), "utf8"));
  await assert.rejects(run(["consultar", "t3", back(orderNsu)], d), /histórico/);
  answers.push(back("outro-pedido"));
  await assert.rejects(run(["consultar", "t3"], d), /não é o do link/);
  answers.push(back(orderNsu));
  await run(["consultar", "t3"], d);
  assert.deepEqual(calls[1].headers, { "Content-Type": "application/json" }, "como o site: payment_check sem chave");
  assert.deepEqual(JSON.parse(calls[1].body), { handle: "alma-azul-test", order_nsu: orderNsu, transaction_nsu: "tx-1", slug: "abc123" });
  assert.match(lines.at(-1) ?? "", /paid=true amount=100 paid_amount=100/);
  const stored = everything(d.dir);
  assert.ok(!stored.includes("Fulano") && !stored.includes("recibo.infinitepay.io"), "nem dado de quem pagou nem link do comprovante");
  assert.match(stored, /"transactionNsu": "tx-1"/, "o necessário para o estorno fica");
  answers.push(back(orderNsu));
  await run(["controle", "t3"], d);
  assert.equal(JSON.parse(calls[2].body).slug, "abc123x");
  // A InfinitePay devolvendo a chave no corpo: só os campos documentados são gravados.
  answers.push(back(orderNsu));
  await run(["consultar", "t3", "--com-chave"], d);
  assert.equal(calls[3].headers["X-Api-Key"], KEY);
  assert.match(everything(d.dir), /"outrosCampos": \[\s*"message"\s*\]/);
  assert.ok(!everything(d.dir).includes(KEY) && !lines.join("\n").includes(KEY));
});

test("anotar registra a observação manual; resultados só aprovado, reprovado ou informativo", async () => {
  const answers = ["reprovado", "segundo Pix gerado no mesmo link", "talvez", "ok"];
  const { deps: d, lines } = deps({ answers });
  await run(["anotar", "t3"], d);
  await assert.rejects(run(["anotar", "t3"], d), /aprovado, reprovado ou informativo/);
  await assert.rejects(run(["anotar", "reserva"], d), /Rótulo inválido/);
  await run(["resumo"], d);
  assert.match(lines.join("\n"), /anotação reprovado — segundo Pix gerado no mesmo link/);
});

test("chave colada: marcadores do terminal saem; pasta de resultados sempre só do dono", async () => {
  assert.equal(cleanPastedSecret("\u001b[200~inchk_abc12345\u001b[201~\n"), "inchk_abc12345");
  const { deps: d, calls } = deps({ readSecret: async () => `\u001b[200~${KEY}\u001b[201~` });
  chmodSync(d.dir, 0o755);
  await run(["criar", "t1"], d);
  assert.equal(calls[0].headers["X-Api-Key"], KEY);
  assert.equal(statSync(d.dir).mode & 0o777, 0o700);
  assert.deepEqual(pickPaymentCheck({ paid: true, amount: 100, nome: "x" }), { paid: true, amount: 100, outrosCampos: ["nome"] });
});

test("o script não toca a plataforma: só /links e /payment_check, sem Supabase, reserva ou webhook", () => {
  const source = readFileSync(new URL("../scripts/homologation/infinitepay-real-links.ts", import.meta.url), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(code, /supabase|@\/lib|\.\.\/\.\.\/lib|reservations|webhook|customer|NEXT_PUBLIC|process\.env\.INFINITEPAY_API_KEY/i);
  assert.deepEqual([...new Set([...code.matchAll(/send\(deps, "([^"]+)"/g)].map((item) => item[1]))].sort(), ["/links", "/payment_check"]);
  assert.match(code, /export const PRICE_CENTS = 100;/);
  assert.doesNotMatch(code, /PRICE_CENTS\s*=(?!\s*100;)/, "nenhuma outra atribuição do preço");
});

test("falha de rede fica registrada; chave inválida não sai do computador; resumo sem chave", async () => {
  const { deps: d, calls, lines } = deps({ answers: ["SIM", "SIM"] });
  await run(["criar", "t5", "--minutos", "3"], { ...d, fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
  assert.match(readFileSync(join(d.dir, "t5.json"), "utf8"), /"status": 0[\s\S]*fetch failed/);
  await assert.rejects(run(["criar", "t6"], { ...d, readSecret: async () => "com\nquebra" }), /caracteres inválidos/);
  assert.equal(calls.length, 0);
  await run(["resumo"], d);
  assert.match(lines.join("\n"), /t5\.json: criar HTTP 0/);
  // Resposta de criação com a chave dentro: bloqueada, nada gravado.
  const echo = deps({ replies: [{ status: 200, body: { url: "https://checkout.infinitepay.io/alma/abc", eco: KEY } }] });
  await assert.rejects(run(["criar", "t7"], echo.deps), /Bloqueado/);
  assert.deepEqual(files(echo.deps.dir), []);
  assert.throws(() => assertNoSecret(`x${KEY}x`, KEY), /Bloqueado/);
  await assert.rejects(run(["pagar"], d), /Comandos/);
});
