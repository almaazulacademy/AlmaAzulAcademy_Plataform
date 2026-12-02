/**
 * Diagnóstico da fase 4A: os cinco defeitos de idempotência do fluxo anterior,
 * reproduzidos contra o código que estava em produção (agora em
 * `checkout-legacy.ts`) e as RPCs reais. Gateway simulado. Estes testes afirmam o
 * comportamento DEFEITUOSO de propósito; o correto está em
 * `reservation-checkout.test.ts`.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { startCheckoutLegacy } from "../lib/reservations/checkout-legacy.ts";
import { checkoutHarness } from "./support/checkout-harness.ts";

const h = await checkoutHarness();
const run = (input: Parameters<typeof startCheckoutLegacy>[0]) => startCheckoutLegacy(input, h.ports);

test("defeito 1: um envio simultâneo que falha cancela a reserva de quem já recebeu o link", async () => {
  const input = await h.request();
  const slow = h.gateway.hold();
  const failing = run(input);
  await slow.reached;
  const winner = await run(input);
  assert.equal(winner.kind, "READY");
  slow.reject(new Error("timeout"));
  assert.equal((await failing).kind, "REFUSED");
  const row = await h.reservation(input);
  assert.equal(row.status, "CANCELLED", "o cliente está com um link de uma reserva cancelada");
  assert.ok(row.checkout_url);
  assert.equal(await h.pay(row), "CANCELLED", "e o pagamento dela não confirma nem reconcilia");
});

test("defeito 2: dois envios simultâneos geram e entregam dois links diferentes", async () => {
  const input = await h.request();
  const slow = h.gateway.hold();
  const first = run(input);
  await slow.reached;
  const second = await run(input);
  slow.resolve();
  const urls = [second, await first].map((item) => item.kind === "READY" ? item.body.checkoutUrl : null);
  assert.equal(new Set(urls).size, 2);
  assert.ok(urls.every(Boolean));
});

test("defeito 3: depois de uma falha do link, a mesma chave fica presa à reserva cancelada", async () => {
  const input = await h.request();
  h.gateway.failNext(new Error("timeout"));
  assert.equal((await run(input)).kind, "REFUSED");
  const before = h.gateway.calls.length;
  for (let index = 0; index < 2; index += 1) assert.equal((await run(input)).kind, "REFUSED");
  assert.equal(h.gateway.calls.length, before + 2, "e cada nova tentativa ainda cria um link órfão");
  assert.equal((await h.reservation(input)).status, "CANCELLED");
});

test("defeito 4: mesma chave com outra quantidade devolve a reserva antiga, sem aviso", async () => {
  const input = await h.request({ quantity: 1 });
  await run(input);
  const changed = await run({ ...input, quantity: 3 });
  assert.equal(changed.kind === "READY" && changed.body.quantity, 1);
});

test("defeito 5: depois de vencer, a mesma chave devolve o link vencido", async () => {
  const input = await h.request();
  const first = await run(input);
  await h.expire(input);
  const again = await run(input);
  assert.equal(again.kind === "READY" && first.kind === "READY" && again.body.checkoutUrl === first.body.checkoutUrl, true);
});
