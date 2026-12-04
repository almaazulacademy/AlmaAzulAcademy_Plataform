/**
 * Fase 4B-1: link protegido (pagamento único e validade), com as RPCs reais em
 * PGlite e a InfinitePay simulada. Nenhuma rede, nenhuma chave real.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import { InfinitePayProvider } from "../lib/payments/infinitepay.ts";
import { linkProtectionEnabled } from "../lib/payments/link-protection.ts";
import { PaymentProviderError, type CreateCheckoutRequest } from "../lib/payments/payment-provider.ts";
import { startReservationCheckout, type CheckoutLinkOptions, type CheckoutOrder, type CheckoutOutcome, type CheckoutPorts } from "../lib/reservations/checkout.ts";
import { checkoutHarness } from "./support/checkout-harness.ts";
import { fullDatabase } from "./support/full-database.ts";

const h = await checkoutHarness();
const on: CheckoutPorts = { ...h.ports, linkProtection: true };
const run = (input: Parameters<typeof startReservationCheckout>[0], ports: CheckoutPorts = on) => startReservationCheckout(input, ports);
const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const TIMEOUT = Object.assign(new Error("tempo"), { name: "TimeoutError" });
const KEY = "inchk_chave_ficticia_de_teste_0123456789";

function ready(outcome: CheckoutOutcome) {
  assert.equal(outcome.kind, "READY", JSON.stringify(outcome));
  if (outcome.kind !== "READY") throw new Error();
  return outcome;
}
function refused(outcome: CheckoutOutcome, code: string, retry?: string) {
  assert.equal(outcome.kind, "REFUSED", JSON.stringify(outcome));
  if (outcome.kind !== "REFUSED") throw new Error();
  assert.deepEqual([outcome.code, outcome.retry], [code, retry]);
  return outcome;
}
/** Opções enviadas nas chamadas desta reserva. */
async function sentFor(input: { idempotencyKey: string }) {
  const id = (await h.reservation(input as never)).id;
  return h.gateway.calls.flatMap((call, index) => call.reservationId === id ? [h.gateway.options[index]] : []);
}
const expectedValidUntil = (row: Record<string, unknown>) => Math.floor((new Date(row.created_at as string).getTime() + 120 * 60_000) / 1000) * 1000;

// --- Provedor: o pedido à InfinitePay ----------------------------------------

const REQUEST: CreateCheckoutRequest = {
  orderId: "0b8a1c2e-0000-4000-8000-000000000001",
  description: "Remada Sunset",
  quantity: 2,
  unitPriceCents: 7_000,
  customer: { name: "Cliente Teste", email: "cliente@teste.local", phone: "+5561999990000" },
  returnUrl: "https://www.almaazulacademy.com.br/pagamento/retorno",
  webhookUrl: "https://www.almaazulacademy.com.br/api/payments/infinitepay/webhook",
};
const OPTIONS: CheckoutLinkOptions = { singlePayment: true, validUntil: "2026-12-02T12:47:33-03:00" };
/** O corpo exato enviado antes da fase 4B, escrito à mão para não depender do código testado. */
const LEGACY_BODY = JSON.stringify({
  handle: "alma-azul-test",
  order_nsu: REQUEST.orderId,
  items: [{ quantity: 2, price: 7_000, description: "Remada Sunset" }],
  redirect_url: REQUEST.returnUrl,
  webhook_url: REQUEST.webhookUrl,
  customer: { name: "Cliente Teste", email: "cliente@teste.local", phone_number: "+5561999990000" },
});

type Sent = { url: string; headers: Record<string, string>; body: string };
function fakeFetch(t: { after: (fn: () => void) => void }, status = 200, payload: unknown = { url: "https://checkout.infinitepay.io/teste/abc" }) {
  const original = globalThis.fetch;
  const previous = { handle: process.env.INFINITEPAY_HANDLE, key: process.env.INFINITEPAY_API_KEY };
  t.after(() => {
    globalThis.fetch = original;
    process.env.INFINITEPAY_HANDLE = previous.handle;
    if (previous.key === undefined) delete process.env.INFINITEPAY_API_KEY; else process.env.INFINITEPAY_API_KEY = previous.key;
  });
  process.env.INFINITEPAY_HANDLE = "alma-azul-test";
  const sent: Sent[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), headers: init.headers as Record<string, string>, body: String(init.body) });
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return sent;
}
async function providerError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as PaymentProviderError;
  }
  assert.fail("deveria falhar");
}
function leaksNothing(error: unknown) {
  const text = JSON.stringify({ message: (error as Error).message, code: (error as PaymentProviderError).causeCode, all: String(error), stack: (error as Error).stack });
  assert.ok(!text.includes(KEY), "a chave não pode aparecer no erro");
}

test("desligada: corpo e cabeçalhos idênticos aos de antes, mesmo com a chave cadastrada", async (t) => {
  const sent = fakeFetch(t);
  process.env.INFINITEPAY_API_KEY = KEY;
  await new InfinitePayProvider().createCheckout(REQUEST);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://api.checkout.infinitepay.io/links");
  assert.equal(sent[0].body, LEGACY_BODY);
  assert.deepEqual(sent[0].headers, { "Content-Type": "application/json" });
});

test("ligada: chave só no cabeçalho, opções no fim do corpo, handle mantida", async (t) => {
  const sent = fakeFetch(t);
  process.env.INFINITEPAY_API_KEY = KEY;
  const result = await new InfinitePayProvider().createCheckout({ ...REQUEST, linkOptions: OPTIONS });
  assert.equal(result.checkoutUrl, "https://checkout.infinitepay.io/teste/abc");
  assert.deepEqual(sent[0].headers, { "Content-Type": "application/json", "X-Api-Key": KEY });
  assert.equal(sent[0].body, `${LEGACY_BODY.slice(0, -1)},"options":{"single_payment":true,"valid_until":"2026-12-02T12:47:33-03:00"}}`);
  assert.ok(!sent[0].body.includes(KEY), "a chave nunca vai no corpo");
  assert.doesNotMatch(sent[0].body, /discounts|assured_installments|payment_methods_enabled/);
});

test("ligada sem chave válida ou com opção malformada: nada sai para a rede", async (t) => {
  const sent = fakeFetch(t);
  delete process.env.INFINITEPAY_API_KEY;
  assert.equal((await providerError(new InfinitePayProvider().createCheckout({ ...REQUEST, linkOptions: OPTIONS }))).causeCode, "MISSING_API_KEY");
  for (const bad of ["", "   ", "inchk_x\r\nX-Injected: 1", "curta"]) {
    process.env.INFINITEPAY_API_KEY = bad;
    assert.equal((await providerError(new InfinitePayProvider().createCheckout({ ...REQUEST, linkOptions: OPTIONS }))).causeCode, "MISSING_API_KEY", JSON.stringify(bad));
  }
  process.env.INFINITEPAY_API_KEY = KEY;
  for (const validUntil of ["2026-12-02T12:47:33Z", "2026-12-02 12:47:33-03:00", "amanhã", "2026-13-40T99:99:99-03:00"]) {
    const error = await providerError(new InfinitePayProvider().createCheckout({ ...REQUEST, linkOptions: { singlePayment: true, validUntil } }));
    assert.equal(error.causeCode, "INVALID_LINK_OPTIONS", validUntil);
  }
  assert.equal(sent.length, 0);
});

test("ligada: 401/403 é a chave, 400/404/422 são as opções; o resto segue incerto; a chave nunca vaza", async (t) => {
  for (const [status, code] of [[401, "PROVIDER_AUTH_REJECTED"], [403, "PROVIDER_AUTH_REJECTED"], [400, "LINK_OPTIONS_REJECTED"], [404, "LINK_OPTIONS_REJECTED"], [422, "LINK_OPTIONS_REJECTED"], [429, "PROVIDER_RESPONSE_ERROR"], [500, "PROVIDER_RESPONSE_ERROR"], [503, "PROVIDER_RESPONSE_ERROR"]] as const) {
    fakeFetch(t, status, { message: `erro ${KEY}` });
    process.env.INFINITEPAY_API_KEY = KEY;
    const error = await providerError(new InfinitePayProvider().createCheckout({ ...REQUEST, linkOptions: OPTIONS }));
    assert.equal(error.causeCode, code, String(status));
    leaksNothing(error);
  }
  fakeFetch(t, 200, { ok: true });
  process.env.INFINITEPAY_API_KEY = KEY;
  assert.equal((await providerError(new InfinitePayProvider().createCheckout({ ...REQUEST, linkOptions: OPTIONS }))).causeCode, "INVALID_CHECKOUT_URL");
});

test("desligada: 401/403 continuam com a classificação de antes", async (t) => {
  fakeFetch(t, 403, {});
  assert.equal((await providerError(new InfinitePayProvider().createCheckout(REQUEST))).causeCode, "PROVIDER_RESPONSE_ERROR");
});

test("o interruptor só liga com o texto exato true", (t) => {
  const previous = process.env.INFINITEPAY_LINK_OPTIONS;
  t.after(() => { if (previous === undefined) delete process.env.INFINITEPAY_LINK_OPTIONS; else process.env.INFINITEPAY_LINK_OPTIONS = previous; });
  for (const [value, expected] of [[undefined, false], ["", false], ["false", false], ["1", false], ["TRUE", false], ["yes", false], ["true", true], [" true ", true]] as const) {
    if (value === undefined) delete process.env.INFINITEPAY_LINK_OPTIONS; else process.env.INFINITEPAY_LINK_OPTIONS = value;
    assert.equal(linkProtectionEnabled(), expected, String(value));
  }
});

// --- Checkout: banco real, gateway simulado ----------------------------------

test("desligada: nenhuma chamada nova ao banco, pedido sem opções e tentativa sem marca", async () => {
  const input = await h.request();
  const before = h.admin.calls.rpc.length;
  ready(await run(input, h.ports));
  assert.ok(!h.admin.calls.rpc.slice(before).includes("protect_reservation_checkout"));
  assert.deepEqual(await sentFor(input), [null]);
  const [attempt] = await h.attempts(input);
  assert.deepEqual([attempt.status, attempt.link_single_payment, attempt.link_valid_until], ["COMPLETED", null, null]);
});

test("ligada: validade = criação + 120 min, gravada antes da chamada, e a reserva vence junto com o link", async () => {
  const input = await h.request();
  const slow = h.gateway.hold();
  const pending = run(input);
  await slow.reached;
  const [during] = await h.attempts(input);
  assert.equal(during.status, "STARTED");
  assert.equal(during.link_single_payment, true, "marcada antes da chamada à InfinitePay");
  slow.resolve();
  const outcome = ready(await pending);
  const row = await h.reservation(input);
  const [options] = await sentFor(input);
  assert.ok(options);
  assert.equal(options.singlePayment, true);
  assert.match(options.validUntil, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-03:00$/);
  assert.equal(Date.parse(options.validUntil), expectedValidUntil(row));
  const [attempt] = await h.attempts(input);
  assert.deepEqual([attempt.status, attempt.link_single_payment], ["COMPLETED", true]);
  assert.equal(new Date(attempt.link_valid_until).getTime(), Date.parse(options.validUntil));
  const gap = new Date(row.expires_at).getTime() - new Date(attempt.link_valid_until).getTime();
  assert.ok(gap >= 0 && gap < 1_000, String(gap));
  assert.equal(new Date(outcome.body.expiresAt).getTime(), new Date(row.expires_at).getTime());
  // A mesma chave depois: devolve o link gravado, sem nova proteção nem chamada.
  const again = ready(await run(input));
  assert.equal(again.body.checkoutUrl, outcome.body.checkoutUrl);
  assert.equal((await sentFor(input)).length, 1);
});

test("repetição depois de timeout: o mesmo pedido, a mesma validade, um link gravado", async () => {
  const input = await h.request();
  h.gateway.failNext(TIMEOUT);
  refused(await run(input), "CHECKOUT_UNCERTAIN", "SAME_KEY");
  const kept = await h.reservation(input);
  assert.equal(kept.status, "PRE_RESERVED");
  ready(await run(input));
  const sent = await sentFor(input);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1], "o reenvio manda exatamente as mesmas opções");
  // O que vira pedido à InfinitePay (o prazo exibido ao cliente não entra no pedido).
  const orders = h.gateway.calls.filter((call) => call.reservationId === kept.id)
    .map(({ reservationId, quantity, totalCents, experienceTitle }) => ({ reservationId, quantity, totalCents, experienceTitle }));
  assert.deepEqual(orders[0], orders[1], "e o mesmo pedido");
  const attempts = await h.attempts(input);
  assert.deepEqual(attempts.map((item) => item.status), ["FAILED_UNCERTAIN", "COMPLETED"]);
  assert.equal(new Set(attempts.map((item) => new Date(item.link_valid_until).getTime())).size, 1);
  const row = await h.reservation(input);
  assert.equal(new Date(row.expires_at).getTime() - new Date(row.created_at).getTime(), 7_200_000, "o prazo volta às 2 horas");
});

test("chave recusada (401/403): erro controlado, sem cobrança, nenhum link sem proteção, trilha preservada", async () => {
  const input = await h.request();
  h.gateway.failNext(new PaymentProviderError("x", "PROVIDER_AUTH_REJECTED"));
  const outcome = refused(await run(input), "CHECKOUT_PROTECTION_FAILED", "NEW_KEY");
  assert.equal(outcome.status, 502);
  assert.match(outcome.message, /Nenhuma cobrança foi feita/);
  const sent = await sentFor(input);
  assert.equal(sent.length, 1);
  assert.ok(sent.every((item) => item?.singlePayment === true), "nunca um pedido sem proteção no lugar");
  const row = await h.reservation(input);
  assert.deepEqual([row.status, row.checkout_url], ["CANCELLED", null], "a vaga volta na hora; a reserva fica registrada");
  const [attempt] = await h.attempts(input);
  assert.deepEqual([attempt.status, attempt.error_code, attempt.link_single_payment], ["FAILED_DEFINITE", "PROVIDER_AUTH_REJECTED", true]);
  refused(await run(input), "CHECKOUT_CLOSED", "NEW_KEY");
  assert.equal((await sentFor(input)).length, 1, "chave encerrada não chama o gateway");
});

test("chave recusada depois de um timeout: a reserva fica (pode existir link), e continua sem link desprotegido", async () => {
  const input = await h.request();
  h.gateway.failNext(TIMEOUT);
  await run(input);
  h.gateway.failNext(new PaymentProviderError("x", "PROVIDER_AUTH_REJECTED"));
  refused(await run(input), "CHECKOUT_UNCERTAIN", "SAME_KEY");
  const row = await h.reservation(input);
  assert.equal(row.status, "PRE_RESERVED");
  assert.ok((await sentFor(input)).every((item) => item?.singlePayment === true));
  assert.equal(await h.pay(row), "CONFIRMED", "o pagamento do link incerto confirma");
});

test("opção recusada e chave ausente: mesmo tratamento da chave recusada", async () => {
  for (const code of ["LINK_OPTIONS_REJECTED", "MISSING_API_KEY"]) {
    const input = await h.request();
    h.gateway.failNext(new PaymentProviderError("x", code));
    refused(await run(input), "CHECKOUT_PROTECTION_FAILED", "NEW_KEY");
    assert.equal((await h.reservation(input)).status, "CANCELLED");
    assert.equal((await h.attempts(input))[0].error_code, code);
  }
});

test("proteção indisponível no banco: nada é pedido à InfinitePay", async () => {
  for (const failure of [
    { code: "PGRST202", message: "Could not find the function public.protect_reservation_checkout(p_reservation_id, p_token) in the schema cache" },
    { code: "57014", message: "statement timeout" },
  ]) {
    const input = await h.request();
    h.admin.failRpc("protect_reservation_checkout", failure);
    refused(await run(input), "CHECKOUT_PROTECTION_FAILED", "NEW_KEY");
    assert.equal((await sentFor(input)).length, 0, failure.code);
    const [attempt] = await h.attempts(input);
    assert.deepEqual([attempt.status, attempt.error_code], ["FAILED_DEFINITE", "LINK_PROTECTION_UNAVAILABLE"]);
  }
});

test("ligada sem a migration da idempotência: recusa, sem cair no fluxo anterior desprotegido", async () => {
  const input = await h.request();
  const missing: CheckoutPorts = {
    ...on,
    rpc: (name, args) => name === "begin_reservation_checkout"
      ? Promise.resolve({ data: null, error: { code: "PGRST202", message: "Could not find the function public.begin_reservation_checkout(...) in the schema cache" } })
      : h.ports.rpc(name, args),
  };
  const calls = h.gateway.calls.length;
  const outcome = refused(await run(input, missing), "CHECKOUT_PROTECTION_FAILED", "SAME_KEY");
  assert.equal(outcome.status, 503);
  assert.equal(h.gateway.calls.length, calls);
  assert.equal(await h.count(input.sessionId), 0, "nenhuma reserva criada");
});

test("faltando 10 minutos ou menos: nenhum link; sem tentativa anterior a vaga volta, com incerta anterior a reserva fica", async () => {
  // Sem tentativa anterior: pré-reserva do fluxo antigo, quase no fim do prazo.
  const fresh = await h.request();
  const created = await h.fx.call(`public.create_pre_reservation($1::uuid, $2, $3, $4, $5, $6, '', $7::uuid)`, [fresh.sessionId, fresh.fullName, fresh.cpf, fresh.phone, fresh.email, fresh.quantity, fresh.idempotencyKey]);
  await h.fx.rows(`update public.reservations set created_at = now() - interval '115 minutes', expires_at = now() + interval '5 minutes' where id = $1::uuid`, [created.reservationId]);
  refused(await run(fresh), "CHECKOUT_CLOSED", "NEW_KEY");
  assert.equal((await sentFor(fresh)).length, 0);
  assert.equal((await h.reservation(fresh)).status, "CANCELLED");
  const [only] = await h.attempts(fresh);
  assert.deepEqual([only.status, only.error_code, only.link_single_payment], ["FAILED_DEFINITE", "LINK_WINDOW_TOO_SHORT", null]);

  // Com uma tentativa incerta antes: um link pode existir, a reserva não é cancelada.
  const late = await h.request();
  h.gateway.failNext(TIMEOUT);
  await run(late);
  await h.fx.rows(`update public.reservations set created_at = now() - interval '115 minutes' where idempotency_key = $1::uuid`, [late.idempotencyKey]);
  refused(await run(late), "CHECKOUT_CLOSED", "NEW_KEY");
  assert.equal((await sentFor(late)).length, 1, "só a primeira chamada, de antes");
  assert.equal((await h.reservation(late)).status, "PRE_RESERVED");
});

test("conexão caída e resposta sem link: incertas, como antes; a reserva fica e a mesma chave retoma", async () => {
  for (const failure of [new TypeError("fetch failed"), new PaymentProviderError("x", "INVALID_CHECKOUT_URL"), new PaymentProviderError("x", "PROVIDER_RESPONSE_ERROR")]) {
    const input = await h.request();
    h.gateway.failNext(failure);
    refused(await run(input), "CHECKOUT_UNCERTAIN", "SAME_KEY");
    assert.equal((await h.reservation(input)).status, "PRE_RESERVED");
    ready(await run(input));
  }
});

test("reserva que mudou entre o início e a proteção: tentativa descartada, nada pedido", async () => {
  const input = await h.request();
  const ports: CheckoutPorts = {
    ...on,
    rpc: async (name, args) => {
      if (name === "protect_reservation_checkout") {
        await h.fx.rows(`update public.reservations set status = 'CANCELLED', cancelled_at = now() where id = $1::uuid`, [args.p_reservation_id]);
      }
      return h.ports.rpc(name, args);
    },
  };
  refused(await run(input, ports), "CHECKOUT_CLOSED", "NEW_KEY");
  assert.equal((await sentFor(input)).length, 0);
  assert.deepEqual((await h.attempts(input)).map((item) => item.status), ["DISCARDED"]);
});

// --- Comportamento da InfinitePay simulado: pagamento único e validade ------

/** Modelo do contrato documentado: um pagamento por link protegido, nenhum depois da validade. */
function simulatedInfinitePay() {
  const links = new Map<string, { order: CheckoutOrder; options: CheckoutLinkOptions | null; paid: number }>();
  let number = 0;
  return {
    links,
    async createCheckout(order: CheckoutOrder, options?: CheckoutLinkOptions) {
      number += 1;
      const url = `https://checkout.simulado/${order.reservationId}/${number}`;
      links.set(url, { order, options: options ?? null, paid: 0 });
      return { checkoutUrl: url, providerReference: null };
    },
    pay(url: string, at = new Date()) {
      const link = links.get(url);
      if (!link) return "NOT_FOUND";
      if (link.options && at.getTime() > Date.parse(link.options.validUntil)) return "EXPIRED";
      if (link.options?.singlePayment && link.paid > 0) return "ALREADY_PAID";
      link.paid += 1;
      return "PAID";
    },
  };
}

test("simulado: link protegido aceita um pagamento e nenhum depois da validade; o antigo aceitaria vários", async () => {
  const gateway = simulatedInfinitePay();
  const protectedInput = await h.request();
  const link = ready(await run(protectedInput, { ...on, createCheckout: (order, options) => gateway.createCheckout(order, options) })).body.checkoutUrl;
  assert.equal(gateway.pay(link), "PAID");
  assert.equal(await h.pay(await h.reservation(protectedInput), "tx-unico-1"), "CONFIRMED");
  assert.equal(gateway.pay(link), "ALREADY_PAID");
  const validUntil = Date.parse(gateway.links.get(link)?.options?.validUntil ?? "");
  const lateInput = await h.request();
  const lateLink = ready(await run(lateInput, { ...on, createCheckout: (order, options) => gateway.createCheckout(order, options) })).body.checkoutUrl;
  assert.equal(gateway.pay(lateLink, new Date(Date.parse(gateway.links.get(lateLink)?.options?.validUntil ?? "") + 1_000)), "EXPIRED");
  assert.ok(Number.isFinite(validUntil));

  const legacyInput = await h.request();
  const legacyLink = ready(await run(legacyInput, { ...h.ports, createCheckout: (order, options) => gateway.createCheckout(order, options) })).body.checkoutUrl;
  assert.deepEqual([gateway.pay(legacyLink), gateway.pay(legacyLink)], ["PAID", "PAID"], "desligada, o risco de antes continua");
});

// --- Webhook, duplicidade e reconciliação com links protegidos ---------------

test("webhook repetido: um evento; segundo pagamento em outro link do mesmo pedido vira DUPLICATE_PAYMENT", async () => {
  const input = await h.request();
  h.gateway.failNext(TIMEOUT); // o primeiro link pode ter nascido na InfinitePay
  await run(input);
  ready(await run(input));
  const row = await h.reservation(input);
  for (let index = 0; index < 3; index += 1) await h.pay(row, "tx-link-2");
  const events = await h.fx.rows(`select 1 from public.payment_events where reservation_id = $1::uuid and event_type like 'PAYMENT_CONFIRMED%'`, [row.id]);
  assert.equal(events.length, 1);
  const confirmed = await h.fx.call(`public.record_payment_reference($1::uuid, 'tx-link-2', 'slug-2', 'WEBHOOK')`, [row.id]);
  assert.equal(await h.fx.call(`public.settle_payment_reference($1::uuid, 'APPROVED', 14000)`, [confirmed]), null);
  const other = await h.fx.call(`public.record_payment_reference($1::uuid, 'tx-link-1', 'slug-1', 'WEBHOOK')`, [row.id]);
  assert.equal(await h.fx.call(`public.settle_payment_reference($1::uuid, 'APPROVED', 14000)`, [other]), "DUPLICATE_PAYMENT");
  assert.equal((await h.reservation(input)).total_cents, 14_000);
});

test("webhook tardio de link protegido: reconciliado se houver vaga, com alerta enquanto não confirma", async () => {
  const input = await h.request();
  ready(await run(input));
  await h.expire(input);
  await h.fx.rows(`select public.expire_pre_reservations()`);
  // Com link nas mãos do cliente, o vencimento vira retenção para conferência (ou EXPIRED).
  const row = await h.reservation(input);
  assert.ok(row.status === "EXPIRED" || (row.status === "PRE_RESERVED" && row.payment_hold_until), JSON.stringify([row.status, row.payment_hold_until]));
  const reference = await h.fx.call(`public.record_payment_reference($1::uuid, 'tx-tardio', 'slug-tardio', 'WEBHOOK')`, [row.id]);
  assert.equal(await h.fx.call(`public.settle_payment_reference($1::uuid, 'APPROVED', 14000)`, [reference]), "PAID_NOT_CONFIRMED");
  assert.ok(["CONFIRMED", "RECONCILED"].includes(await h.pay(row, "tx-tardio")));
  assert.equal((await h.reservation(input)).status, "CONFIRMED");
  const events = await h.fx.rows(`select 1 from public.payment_events where reservation_id = $1::uuid and event_type like 'PAYMENT_CONFIRMED%'`, [row.id]);
  assert.equal(events.length, 1);
});

test("fila de reconciliação: o par de um link protegido entra, é consultado e liquidado sem alerta", async () => {
  const input = await h.request();
  ready(await run(input));
  const row = await h.reservation(input);
  const reference = await h.fx.call(`public.record_payment_reference($1::uuid, 'tx-fila', 'slug-fila', 'RETURN_PAGE')`, [row.id]);
  await h.fx.rows(`update public.payment_references set next_check_at = now() - interval '1 second' where id = $1::uuid`, [reference]);
  const claimed = await h.fx.rows(`select * from public.claim_payment_references(25)`);
  const mine = claimed.find((item) => item.reference_id === reference);
  assert.ok(mine);
  assert.deepEqual([mine.reservation_status, mine.total_cents], ["PRE_RESERVED", 14_000]);
  assert.equal(await h.fx.call(`public.settle_payment_reference($1::uuid, 'INCONCLUSIVE', null)`, [reference]), null, "incerto não libera nada");
  assert.equal((await h.reservation(input)).status, "PRE_RESERVED");
  assert.equal(await h.pay(row, "tx-fila"), "CONFIRMED");
});

// --- Valores ------------------------------------------------------------------

test("valores: o pedido sai com o total do banco, inclusive com desconto e arredondamento por participante", async () => {
  const three = await h.request({ quantity: 3 });
  ready(await run(three));
  const plain = h.gateway.calls.at(-1);
  assert.deepEqual([plain?.quantity, plain?.totalCents], [3, 21_000]);

  await h.fx.rows(`update public.coupon_settings set min_charge_cents = 100`);
  const cases = [[15, 3, 5_950], [33, 3, 4_690], [99, 1, 70]] as const;
  for (const [percent, quantity, unit] of cases) {
    const code = `PROT${percent}X${quantity}`;
    await h.fx.call(`public.admin_create_coupon('c0000000-0000-4000-8000-000000000001'::uuid, $1::text, $2::integer, null, null, null, 'ALL_REGULAR', '{}'::uuid[], 'ACTIVE', null)`, [code, percent]);
    const input = await h.request({ quantity });
    const created = await h.fx.rows(`select public.create_pre_reservation_with_coupon($1::uuid, $2, $3, $4, $5, $6::integer, '', $7::uuid, $8::text) as r`, [input.sessionId, input.fullName, input.cpf, input.phone, input.email, quantity, input.idempotencyKey, code]).catch((error: Error) => error);
    if (unit < 100) {
      assert.ok(created instanceof Error && /COUPON_BELOW_MIN_CHARGE/.test(created.message), `abaixo de R$ 1,00 é recusado: ${String(created)}`);
      continue;
    }
    const body = ready(await run(input)).body;
    assert.equal(body.totalCents, unit * quantity, code);
    const order = h.gateway.calls.at(-1);
    assert.equal(order?.totalCents, unit * quantity);
    assert.equal(Math.round((order?.totalCents ?? 0) / quantity) * quantity, order?.totalCents, "quantidade × unitário fecha o total");
    assert.equal(h.gateway.options.at(-1)?.singlePayment, true);
  }
});

// --- Compatibilidade, permissões e diagnósticos ------------------------------

test("reservas existentes: link antigo é devolvido como está, sem proteção nem chamada nova", async () => {
  const input = await h.request();
  const old = await h.fx.call(`public.create_pre_reservation($1::uuid, $2, $3, $4, $5, $6, '', $7::uuid)`, [input.sessionId, input.fullName, input.cpf, input.phone, input.email, input.quantity, input.idempotencyKey]);
  await h.fx.call(`public.attach_payment_checkout($1::uuid, 'INFINITEPAY', 'slug-antigo', 'https://checkout.teste/antigo-4b')`, [old.reservationId]);
  const before = h.admin.calls.rpc.length;
  assert.equal(ready(await run(input)).body.checkoutUrl, "https://checkout.teste/antigo-4b");
  assert.ok(!h.admin.calls.rpc.slice(before).includes("protect_reservation_checkout"));
  assert.equal((await sentFor(input)).length, 0);
});

test("a chave não aparece em tentativa, reserva, evento, trilha ou log, mesmo com a InfinitePay recusando", async (t) => {
  const sent = fakeFetch(t, 403, { error: `forbidden ${KEY}` });
  process.env.INFINITEPAY_API_KEY = KEY;
  const logged: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
  const provider = new InfinitePayProvider();
  const input = await h.request();
  const ports: CheckoutPorts = {
    ...on,
    createCheckout: (order, options) => provider.createCheckout({
      orderId: order.reservationId, description: order.experienceTitle, quantity: order.quantity,
      unitPriceCents: Math.round(order.totalCents / order.quantity), customer: { name: input.fullName, email: input.email, phone: input.phone },
      returnUrl: REQUEST.returnUrl, webhookUrl: REQUEST.webhookUrl, ...(options ? { linkOptions: options } : {}),
    }),
  };
  refused(await run(input, ports), "CHECKOUT_PROTECTION_FAILED", "NEW_KEY");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers["X-Api-Key"], KEY);
  assert.ok(logged.some((line) => line.includes("checkout_link_protection_failed") && line.includes("PROVIDER_AUTH_REJECTED")));
  assert.ok(logged.every((line) => !line.includes(KEY)));
  const row = await h.reservation(input);
  const stored = JSON.stringify([
    row,
    await h.attempts(input),
    await h.fx.rows(`select * from public.payment_events where reservation_id = $1::uuid`, [row.id]),
    await h.fx.rows(`select * from public.payment_webhook_log where reservation_id = $1::uuid`, [row.id]),
  ]);
  assert.ok(!stored.includes(KEY));
});

test("só o servidor executa a proteção; a restrição recusa marca incoerente; nada mais muda", async () => {
  const row = await h.fx.one(`select has_function_privilege('anon', oid, 'execute') a, has_function_privilege('authenticated', oid, 'execute') b, has_function_privilege('service_role', oid, 'execute') s, prosecdef from pg_proc where proname = 'protect_reservation_checkout'`);
  assert.deepEqual([row.a, row.b, row.s, row.prosecdef], [false, false, true, true]);
  const input = await h.request();
  ready(await run(input, h.ports));
  const [attempt] = await h.attempts(input);
  for (const change of ["link_single_payment = true", "link_valid_until = now()", "link_single_payment = false, link_valid_until = now()"]) {
    await assert.rejects(h.fx.rows(`update public.reservation_checkout_attempts set ${change} where id = $1::uuid`, [attempt.id]), /reservation_checkout_attempts_link_protection/, change);
  }
  const sql = source("supabase/migrations/202612040001_reservation_checkout_link_protection.sql");
  const executable = sql.replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(executable, /function public\.(begin|complete|fail)_reservation_checkout|reservation_checkout_state\s*\(\s*p_|alter table public\.reservations|payment_events|drop /);
  assert.doesNotMatch(executable, /insert into|delete from|update public\.reservations/);
});

test("rota, variáveis e navegador: a chave fica no servidor", () => {
  const route = source("app/api/reservations/route.ts");
  assert.match(route, /linkProtection: linkProtectionEnabled\(\),/);
  assert.match(route, /\.\.\.\(linkOptions \? \{ linkOptions \} : \{\}\),/);
  assert.match(source(".env.example"), /^# INFINITEPAY_API_KEY=$/m);
  const clientFiles = readdirSync(new URL("../components", import.meta.url), { recursive: true })
    .map(String).filter((file) => /\.tsx?$/.test(file))
    .filter((file) => /^["']use client["']/m.test(source(`components/${file}`)));
  for (const file of clientFiles) {
    assert.doesNotMatch(source(`components/${file}`), /lib\/payments\/(infinitepay|link-protection)|INFINITEPAY_API_KEY/, file);
  }
  for (const file of ["lib/payments/infinitepay.ts", "lib/payments/link-protection.ts"]) assert.doesNotMatch(source(file), /NEXT_PUBLIC_|^["']use client["']/m, file);
  assert.equal([...source("lib/payments/infinitepay.ts").matchAll(/INFINITEPAY_API_KEY/g)].length, 1, "lida num lugar só");
});

test("preflight, postcheck, relatório, migration repetida e rollback", async () => {
  const other = await fullDatabase();
  const run = async (path: string) => new Map((await other.query<Record<string, string>>(source(path))).rows.map((item) => [item.check_name, item]));
  const PRE = "supabase/diagnostics/reservation_checkout_link_protection_preflight.sql";
  const POST = "supabase/diagnostics/reservation_checkout_link_protection_postcheck.sql";
  const MIGRATION = source("supabase/migrations/202612040001_reservation_checkout_link_protection.sql");
  // Volta ao estado de produção antes da migration.
  await other.exec(`drop function public.protect_reservation_checkout(uuid, uuid);
    alter table public.reservation_checkout_attempts drop constraint reservation_checkout_attempts_link_protection;
    alter table public.reservation_checkout_attempts drop column link_single_payment, drop column link_valid_until;`);
  const OFF = "supabase/diagnostics/reservation_checkout_link_protection_off_check.sql";
  const before = await run(PRE);
  assert.equal((await run(OFF)).get("LINK_PROTECTION_OFF_OK")?.status, "OK", "a conferência roda antes da migration");
  assert.equal(before.get("LINK_PROTECTION_PREFLIGHT_OK")?.status, "OK", JSON.stringify([...before.values()]));
  assert.equal(before.get("OBJETOS_NOVOS_AUSENTES")?.status, "OK");
  assert.equal((await run(POST)).get("LINK_PROTECTION_POSTCHECK_OK")?.status, "FALHOU");
  await other.exec(MIGRATION);
  await other.exec(MIGRATION);
  const after = await run(POST);
  assert.equal(after.get("LINK_PROTECTION_POSTCHECK_OK")?.status, "OK", JSON.stringify([...after.values()]));
  for (const key of ["ASSINATURA_DAS_OUTRAS_FUNCOES", "IMPRESSAO_DAS_RESERVAS", "IMPRESSAO_DAS_TENTATIVAS"]) assert.equal(after.get(key)?.result, before.get(key)?.result, key);
  const off = await run(OFF);
  assert.equal(off.get("LINK_PROTECTION_OFF_OK")?.status, "OK", JSON.stringify([...off.values()]));
  // Com links protegidos (os desta suíte), a conferência da publicação desligada reprova.
  const withProtected = new Map((await h.fx.rows(source(OFF))).map((item) => [item.check_name, item]));
  assert.ok(Number(withProtected.get("LINKS_PROTEGIDOS")?.result) > 0);
  assert.equal(withProtected.get("LINK_PROTECTION_OFF_OK")?.status, "FALHOU");
  // A idempotência publicada continua passando no próprio postcheck.
  const checkout = new Map((await other.query<Record<string, string>>(source("supabase/diagnostics/reservation_checkout_postcheck.sql"))).rows.map((item) => [item.check_name, item]));
  assert.equal(checkout.get("CHECKOUT_POSTCHECK_OK")?.status, "OK");
  const report = await other.query<Record<string, string>>(source("supabase/diagnostics/reservation_checkout_link_protection_report.sql"));
  assert.ok(report.rows.some((item) => item.item === "RESERVAS_COM_MAIS_DE_UM_LINK_PROTEGIDO"));
  await other.exec(source("supabase/rollback/202612040001_reservation_checkout_link_protection.rollback.sql"));
  assert.equal((await run(POST)).get("LINK_PROTECTION_POSTCHECK_OK")?.status, "FALHOU");
  const columns = await other.query(`select column_name from information_schema.columns where table_name = 'reservation_checkout_attempts' and column_name like 'link_%'`);
  assert.equal(columns.rows.length, 2, "o rollback guarda as colunas como auditoria");
});

test("primeiras vendas: consulta somente leitura separa link criado de pagamento e acusa link sem proteção", async () => {
  const PATH = "supabase/diagnostics/reservation_checkout_link_protection_first_sales.sql";
  const sql = source(PATH);
  assert.match(sql, /timestamptz '2026-12-04 10:22:45-03' as desde/, "desde = deployment 3frsaokwy Ready");
  assert.doesNotMatch(sql.replace(/^\s*--.*$/gm, ""), /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke)\b/i);
  const since = (when: string) => sql.replace("timestamptz '2026-12-04 10:22:45-03'", `timestamptz '${when}'`);
  const rows = async (text: string) => new Map((await h.fx.rows(text)).map((item) => [item.check_name as string, item]));
  // Sem reservas na janela: nada a conferir, nada reprovado.
  const empty = await rows(since("2999-01-01 00:00:00-03"));
  assert.equal(empty.get("RESERVAS_DESDE_A_ATIVACAO")?.result, "0 (com link: 0, pagas: 0)");
  assert.equal(empty.get("LINK_PROTECTION_FIRST_SALES_OK")?.status, "OK");
  // Esta suíte criou links com e sem proteção: os sem proteção reprovam; os protegidos vencem em created_at + 120 min.
  const all = await rows(since("2000-01-01 00:00:00-03"));
  assert.ok(Number(all.get("LINK_SEM_PROTECAO")?.result) > 0);
  assert.equal(all.get("LINK_SEM_PROTECAO")?.status, "FALHOU");
  assert.equal(all.get("LINK_PROTECTION_FIRST_SALES_OK")?.status, "FALHOU");
  assert.equal(all.get("VALOR_DO_LINK_DIFERENTE_DO_BANCO")?.status, "OK");
  const details = [...all.values()].filter((item) => String(item.check_name).startsWith("DETALHE "));
  assert.ok(details.some((item) => /links=1 protegidos=1 validade_dif_s=0\.\d /.test(String(item.result))), "exibição truncada: nunca 1.0 para link correto");
  // Oráculo independente: diferença entre a validade gravada e created_at + 120 min, por reserva protegida.
  // Truncada ao segundo, a correta fica em [0, 1); o h.expire recua created_at em 3 h e deve ser acusado.
  const oracle = await h.fx.rows(`select r.public_code, max(abs(extract(epoch from a.link_valid_until) - extract(epoch from r.created_at + interval '120 minutes')))::float8 as dif
    from public.reservation_checkout_attempts a join public.reservations r on r.id = a.reservation_id
    where a.status = 'COMPLETED' and a.link_single_payment group by r.public_code`);
  const divergent = oracle.filter((item) => Number(item.dif) >= 1);
  assert.ok(oracle.some((item) => Number(item.dif) < 1), "há link protegido com validade exata");
  assert.ok(divergent.length > 0, "a suíte tem reserva com created_at deslocado");
  assert.equal(all.get("VALIDADE_DIFERENTE_DE_120_MIN")?.result, String(divergent.length));
  assert.equal(all.get("VALIDADE_DIFERENTE_DE_120_MIN")?.status, "FALHOU");
  for (const item of oracle) {
    const shown = String(details.find((row) => row.check_name === `DETALHE ${item.public_code}`)?.result);
    const value = Number(/validade_dif_s=(\d+\.\d) /.exec(shown)?.[1]);
    assert.ok(value <= Number(item.dif) + 1e-6 && Number(item.dif) - value < 0.1 + 1e-6, JSON.stringify([item, shown]));
  }
  assert.ok(details.every((item) => !/@|https?:/.test(String(item.result))), "sem e-mail nem link no resultado");
});
