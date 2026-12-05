/**
 * Cupons — Etapa 2: checkout protegido com cupom (202612080001).
 *
 * Do pedido ao link, pelas RPCs reais em PGlite e a InfinitePay simulada, com a
 * proteção do link ligada (como em Production): pagamento único, validade de
 * 120 min, valor = `reservations.total_cents`. Os usos de cupom seguem os
 * estados de sempre, derivados da reserva (`coupon_redemption_state`).
 *
 * A disputa pelo último uso com conexões independentes está em
 * `reservation-checkout-coupons-concurrency.test.ts` (Postgres real, CI).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { couponFromReservationRequest } from "../lib/coupons/checkout-request.ts";
import { PaymentProviderError } from "../lib/payments/payment-provider.ts";
import { startReservationCheckout, type CheckoutOutcome, type CheckoutPorts, type ReservationRequest } from "../lib/reservations/checkout.ts";
import { checkoutHarness } from "./support/checkout-harness.ts";
import { formExpected } from "./support/form-expected.ts";
import { applyMigration, fullDatabase } from "./support/full-database.ts";
import { ADMIN, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const MIGRATION = "202612080001_reservation_checkout_coupons.sql";
const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const h = await checkoutHarness();
const on: CheckoutPorts = { ...h.ports, linkProtection: true };
// Como o formulário: com cupom, o total que a prévia mostrou vai junto (Etapa 3.1).
const withExpected = formExpected((name, args) => h.admin.client.rpc(name, args));
const run = async (input: ReservationRequest, ports: CheckoutPorts = on) => startReservationCheckout(await withExpected(input), ports);
const TIMEOUT = Object.assign(new Error("tempo"), { name: "TimeoutError" });
await h.fx.rows(`update public.coupon_settings set min_charge_cents = 100`);

let sequence = 0;
async function coupon(options: { percent?: number; minQuantity?: number; maxUses?: number | null; status?: string } = {}) {
  sequence += 1;
  const code = `CHK-${sequence}`;
  const created = await h.fx.call(
    `public.admin_create_coupon($1::uuid, $2, $3, $4, null, null, $5, 'ALL_REGULAR', '{}'::uuid[], $6, null)`,
    [ADMIN, code, options.percent ?? 10, options.minQuantity ?? 1, options.maxUses ?? null, options.status ?? "ACTIVE"],
  );
  return { id: created.id as string, code };
}

function ready(outcome: CheckoutOutcome) {
  assert.equal(outcome.kind, "READY", JSON.stringify(outcome));
  if (outcome.kind !== "READY") throw new Error();
  return outcome;
}
function refused(outcome: CheckoutOutcome, code: string) {
  assert.equal(outcome.kind, "REFUSED", JSON.stringify(outcome));
  if (outcome.kind !== "REFUSED") throw new Error();
  assert.equal(outcome.code, code, JSON.stringify(outcome));
  return outcome;
}
/** Usos por estado, pela regra de sempre (a mesma do painel e do relatório). */
async function uses(couponId: string) {
  return (await h.fx.call(`public.admin_get_coupon($1::uuid, $2::uuid)`, [ADMIN, couponId])).uses as Record<string, number>;
}
const counted = async (couponId: string) => Number((await h.fx.one(`select public.coupon_uses($1::uuid) as n`, [couponId])).n);
const redemptions = async (couponId: string) => Number((await h.fx.one(`select count(*) as n from public.coupon_redemptions where coupon_id = $1::uuid`, [couponId])).n);
const callsFor = (reservationId: string) => h.gateway.calls.filter((item) => item.reservationId === reservationId);

// ===========================================================================
// 1. Sem cupom: nada muda
// ===========================================================================

test("sem cupom: mesma função, mesmos argumentos e mesma resposta de antes", async () => {
  const before = h.admin.calls.rpc.length;
  const input = await h.request();
  const outcome = ready(await run(input));
  assert.deepEqual(Object.keys(outcome.body).sort(), ["checkoutUrl", "experienceTitle", "expiresAt", "publicCode", "quantity", "reservationId", "totalCents"]);
  assert.equal(outcome.body.totalCents, 14_000);
  assert.deepEqual(h.admin.calls.rpc.slice(before), ["begin_reservation_checkout", "protect_reservation_checkout", "complete_reservation_checkout"]);
  // Código em branco é "sem cupom", em qualquer ponta.
  const blank = ready(await run({ ...(await h.request()), couponCode: "   " }));
  assert.equal(blank.body.totalCents, 14_000);
  assert.equal(blank.body.coupon, undefined);
});

// ===========================================================================
// 2. Com cupom: valor do banco, link com esse valor
// ===========================================================================

test("cupom válido: 2 × R$ 70,00 com 10% → link protegido de R$ 126,00, reserva e uso gravados", async () => {
  const target = await coupon({ percent: 10 });
  const input = { ...(await h.request({ quantity: 2 })), couponCode: ` ${target.code.toLowerCase()} ` };
  const outcome = ready(await run(input));
  assert.equal(outcome.status, 201);
  assert.equal(outcome.body.totalCents, 12_600);
  assert.deepEqual(outcome.body.coupon, {
    code: target.code, percentOff: 10, quantity: 2, originalUnitPriceCents: 7_000, unitPriceCents: 6_300,
    originalTotalCents: 14_000, discountCents: 1_400, totalCents: 12_600,
  });
  const row = await h.reservation(input);
  assert.deepEqual([row.status, row.unit_price_cents, row.total_cents], ["PRE_RESERVED", 6_300, 12_600]);
  const [order] = callsFor(row.id);
  assert.deepEqual([order.quantity, order.totalCents], [2, 12_600], "o pedido à InfinitePay sai com o total gravado");
  const [options] = h.gateway.options.slice(-1);
  assert.equal(options?.singlePayment, true);
  assert.equal(new Date(options!.validUntil).getTime(), Math.floor((new Date(row.created_at).getTime() + 120 * 60_000) / 1000) * 1000, "validade de 120 min");
  assert.deepEqual((await h.attempts(input)).map((item) => [item.status, item.total_cents, item.link_single_payment]), [["COMPLETED", 12_600, true]]);
  assert.deepEqual(await uses(target.id), { counted: 1, reserved: 1, confirmed: 0, cancelledAfterPayment: 0, released: 0, lapsed: 0 });
});

test("arredondamento por participante: 3 × R$ 69,90 com 15% → unitário 59,41, total 178,23", async () => {
  const target = await coupon({ percent: 15 });
  const session = await h.fx.makeSession(h.fx.IMERSAO.id, { price: 6_990, capacity: 10 });
  const input = { ...(await h.request({ sessionId: session, quantity: 3 })), couponCode: target.code };
  const outcome = ready(await run(input));
  assert.equal(outcome.body.totalCents, 3 * 5_941);
  assert.equal(callsFor(outcome.body.reservationId)[0].totalCents, 17_823);
});

test("cupom inválido, inativo ou de outra experiência: recusado sem reserva, vaga, uso nem chamada ao gateway", async () => {
  const inactive = await coupon({ status: "INACTIVE" });
  for (const [code, reason] of [["NAO-EXISTE", "COUPON_NOT_FOUND"], [inactive.code, "COUPON_INACTIVE"]] as const) {
    const calls = h.gateway.calls.length;
    const input = { ...(await h.request()), couponCode: code };
    const outcome = refused(await run(input), "COUPON_REJECTED");
    assert.deepEqual([outcome.status, outcome.couponReason, outcome.retry], [422, reason, undefined]);
    assert.equal(await h.count(input.sessionId), 0);
    assert.equal(h.gateway.calls.length, calls);
    // A chave segue livre: o mesmo envio sem cupom cria a reserva pelo preço cheio.
    assert.equal(ready(await run({ ...input, couponCode: null })).body.totalCents, 14_000);
  }
  assert.equal(await redemptions(inactive.id), 0);
});

test("mínimo de 2 participantes: 1 é recusado com o número exigido; 2 recebe o desconto", async () => {
  const target = await coupon({ minQuantity: 2 });
  const single = { ...(await h.request({ quantity: 1 })), couponCode: target.code };
  const outcome = refused(await run(single), "COUPON_REJECTED");
  assert.deepEqual([outcome.couponReason, outcome.minQuantity, outcome.message], ["COUPON_MIN_QUANTITY", 2, "Este cupom vale para reservas com pelo menos 2 participantes."]);
  assert.equal(await h.count(single.sessionId), 0);
  const pair = { ...(await h.request({ quantity: 2 })), couponCode: target.code };
  assert.equal(ready(await run(pair)).body.totalCents, 12_600);
  assert.equal(await counted(target.id), 1);
});

test("cupom esgotado: o último uso vai para a primeira reserva; a seguinte é recusada sem reserva", async () => {
  const target = await coupon({ maxUses: 1 });
  ready(await run({ ...(await h.request()), couponCode: target.code }));
  const late = { ...(await h.request()), couponCode: target.code };
  assert.equal(refused(await run(late), "COUPON_REJECTED").couponReason, "COUPON_EXHAUSTED");
  assert.equal(await h.count(late.sessionId), 0);
  assert.equal(await redemptions(target.id), 1);
});

test("abaixo do mínimo de cobrança (R$ 1,00) e cupons desligados no banco: recusados, nunca o preço cheio", async () => {
  const target = await coupon({ percent: 99 });
  const session = await h.fx.makeSession(h.fx.IMERSAO.id, { price: 7_000, capacity: 10 });
  const tiny = { ...(await h.request({ sessionId: session, quantity: 1 })), couponCode: target.code };
  assert.equal(refused(await run(tiny), "COUPON_REJECTED").couponReason, "COUPON_BELOW_MIN_CHARGE");
  await h.fx.rows(`update public.coupon_settings set min_charge_cents = null`);
  try {
    const off = { ...(await h.request()), couponCode: target.code };
    const outcome = refused(await run(off), "COUPON_CHECKOUT_UNAVAILABLE");
    assert.deepEqual([outcome.status, outcome.retry], [503, "SAME_KEY"]);
    assert.equal(await h.count(off.sessionId), 0);
  } finally {
    await h.fx.rows(`update public.coupon_settings set min_charge_cents = 100`);
  }
});

// ===========================================================================
// 3. Idempotência
// ===========================================================================

test("reenvio idêntico: a mesma reserva e o mesmo link, sem outro uso nem outra chamada ao gateway", async () => {
  const target = await coupon({ maxUses: 5 });
  const input = { ...(await h.request()), couponCode: target.code };
  const first = ready(await run(input));
  for (let index = 0; index < 3; index += 1) {
    const again = ready(await run(input));
    assert.deepEqual([again.status, again.body.reservationId, again.body.checkoutUrl, again.body.totalCents], [200, first.body.reservationId, first.body.checkoutUrl, 12_600]);
    assert.deepEqual(again.body.coupon, first.body.coupon);
  }
  assert.equal(callsFor(first.body.reservationId).length, 1);
  assert.equal(await redemptions(target.id), 1);
  // Reenvio depois que o cupom foi desativado ou esgotou: devolve a reserva como foi gravada.
  await h.fx.call(`public.admin_set_coupon_status($1::uuid, $2::uuid, 'INACTIVE', 'fim')`, [ADMIN, target.id]);
  assert.equal(ready(await run(input)).body.totalCents, 12_600);
});

test("mesma chave com outro cupom, sem cupom, com cupom depois de sem, ou outra quantidade: MISMATCH, nada muda", async () => {
  const a = await coupon(), b = await coupon();
  const input = { ...(await h.request()), couponCode: a.code };
  const first = ready(await run(input));
  for (const changed of [{ couponCode: b.code }, { couponCode: null }, { couponCode: undefined }, { couponCode: a.code, quantity: 3 }]) {
    const outcome = refused(await run({ ...input, ...changed }), "CHECKOUT_MISMATCH");
    assert.equal(outcome.retry, "NEW_KEY");
  }
  const plain = await h.request();
  ready(await run(plain));
  refused(await run({ ...plain, couponCode: a.code }), "CHECKOUT_MISMATCH");
  const row = await h.reservation(input);
  assert.deepEqual([row.total_cents, row.quantity], [12_600, 2]);
  assert.equal(callsFor(first.body.reservationId).length, 1);
  assert.deepEqual([await redemptions(a.id), await redemptions(b.id)], [1, 0]);
  assert.equal((await h.reservation(plain)).total_cents, 14_000);
});

test("envios simultâneos da mesma tentativa com cupom: um link, um uso", async () => {
  const target = await coupon({ maxUses: 3 });
  const input = { ...(await h.request()), couponCode: target.code };
  const slow = h.gateway.hold();
  const first = run(input);
  await slow.reached;
  const others = Array.from({ length: 4 }, () => run(input, { ...on, wait: () => new Promise((done) => setTimeout(done, 40)) }));
  slow.resolve();
  const outcomes = [ready(await first), ...(await Promise.all(others)).map(ready)];
  assert.equal(new Set(outcomes.map((item) => item.body.checkoutUrl)).size, 1);
  assert.equal(await redemptions(target.id), 1);
  assert.equal(await h.count(input.sessionId), 1);
});

// ===========================================================================
// 4. Falha ao criar o link
// ===========================================================================

test("falha certa ao criar o link: reserva cancelada e o uso deixa de contar na hora", async () => {
  const target = await coupon({ maxUses: 1 });
  const input = { ...(await h.request()), couponCode: target.code };
  // Falha certa do gateway (configuração ausente): nada foi pedido à InfinitePay.
  h.gateway.failNext(Object.assign(new Error("sem configuração"), { causeCode: "MISSING_CONFIGURATION" }));
  refused(await run(input), "CHECKOUT_FAILED");
  assert.equal((await h.reservation(input)).status, "CANCELLED");
  assert.equal(await counted(target.id), 0, "uso de reserva cancelada sem pagamento não conta");
  // Falha da InfinitePay sem certeza (erro do provedor): pode existir link, então a reserva e o uso ficam por até 15 min.
  const unsure = { ...(await h.request()), couponCode: (await coupon()).code };
  h.gateway.failNext(new PaymentProviderError("recusado", "PROVIDER_REJECTED"));
  refused(await run(unsure), "CHECKOUT_UNCERTAIN");
  assert.equal((await h.reservation(unsure)).status, "PRE_RESERVED");
  // Falha da proteção é sempre certa: cancela e libera o uso.
  const target2 = await coupon({ maxUses: 1 });
  const protectedInput = { ...(await h.request()), couponCode: target2.code };
  const noProtection: CheckoutPorts = { ...on, rpc: (name, args) => name === "protect_reservation_checkout" ? Promise.resolve({ data: null, error: { message: "fora do ar" } }) : on.rpc(name, args) };
  refused(await run(protectedInput, noProtection), "CHECKOUT_PROTECTION_FAILED");
  assert.equal((await h.reservation(protectedInput)).status, "CANCELLED");
  assert.deepEqual(await uses(target2.id), { counted: 0, reserved: 0, confirmed: 0, cancelledAfterPayment: 0, released: 0, lapsed: 1 });
  // O uso liberado volta a valer para outra pessoa.
  assert.equal(ready(await run({ ...(await h.request()), couponCode: target2.code })).body.totalCents, 12_600);
});

test("falha incerta (timeout): o uso continua reservado enquanto o link pode existir; reenvio conclui sem outro uso", async () => {
  const target = await coupon({ maxUses: 1 });
  const input = { ...(await h.request()), couponCode: target.code };
  h.gateway.failNext(TIMEOUT);
  refused(await run(input), "CHECKOUT_UNCERTAIN");
  const kept = await h.reservation(input);
  assert.equal(kept.status, "PRE_RESERVED");
  assert.ok(new Date(kept.expires_at).getTime() <= Date.now() + 15 * 60_000 + 1_000, "fica por até 15 min");
  assert.equal(await counted(target.id), 1, "o link pode ter nascido: o uso fica reservado");
  assert.equal(refused(await run({ ...(await h.request()), couponCode: target.code }), "COUPON_REJECTED").couponReason, "COUPON_EXHAUSTED");
  const done = ready(await run(input));
  assert.equal(done.body.totalCents, 12_600);
  assert.equal(await redemptions(target.id), 1);
});

// ===========================================================================
// 5. Pagamento, expiração, cancelamento, remarcação e estorno
// ===========================================================================

test("pagamento confirmado pelo valor exato: uso CONFIRMED; valor diferente não confirma", async () => {
  const target = await coupon();
  const input = { ...(await h.request()), couponCode: target.code };
  ready(await run(input));
  const row = await h.reservation(input);
  // Divergência: o preço cheio (R$ 140,00) não confirma a reserva de R$ 126,00.
  assert.equal(await h.fx.call(`public.confirm_reservation_payment($1::uuid, 'INFINITEPAY', 'tx-cheio', 14000, '', '{}'::jsonb)`, [row.id]), false);
  assert.equal((await h.reservation(input)).status, "PRE_RESERVED");
  assert.equal(await h.pay(row), "CONFIRMED");
  const paid = await h.reservation(input);
  assert.deepEqual([paid.status, paid.total_cents], ["CONFIRMED", 12_600]);
  assert.deepEqual(await uses(target.id), { counted: 1, reserved: 0, confirmed: 1, cancelledAfterPayment: 0, released: 0, lapsed: 0 });
  // Webhook repetido: nada muda.
  await h.pay(paid);
  assert.equal(await redemptions(target.id), 1);
  assert.equal(Number((await h.fx.one(`select count(*) as n from public.payment_events where reservation_id = $1::uuid and event_type like 'PAYMENT_CONFIRMED%'`, [row.id])).n), 1);
});

test("expiração sem pagamento: janela de segurança mantém o uso; depois ele caduca e o limite volta; Pix tardio não duplica uso", async () => {
  const target = await coupon({ maxUses: 1 });
  const input = { ...(await h.request()), couponCode: target.code };
  ready(await run(input));
  // 1ª passada: com link nas mãos do cliente, a reserva entra na janela de conferência do pagamento.
  await h.expire(input);
  await h.fx.rows(`select public.expire_pre_reservations()`);
  assert.ok((await h.reservation(input)).payment_hold_until, "janela de segurança do pagamento");
  assert.equal(await counted(target.id), 1, "na janela o pagamento pode chegar: o uso continua reservado");
  // 2ª passada: a janela terminou sem pagamento.
  await h.fx.rows(`update public.reservations set payment_hold_until = now() - interval '1 minute', expires_at = now() - interval '1 minute' where idempotency_key = $1::uuid`, [input.idempotencyKey]);
  await h.fx.rows(`select public.expire_pre_reservations()`);
  assert.equal((await h.reservation(input)).status, "EXPIRED");
  assert.equal(await counted(target.id), 0, "expirada sem pagamento não ocupa o limite");
  // Outra pessoa usa o limite liberado.
  ready(await run({ ...(await h.request()), couponCode: target.code }));
  assert.equal(await counted(target.id), 1);
  // O Pix da primeira chega depois: decide a regra de pagamento tardio, que já existe.
  const late = await h.pay(await h.reservation(input));
  const after = await h.reservation(input);
  assert.deepEqual([late, after.status, after.total_cents], ["RECONCILED", "CONFIRMED", 12_600], "reconciliado pelo valor com desconto");
  // Pago conta para sempre, mesmo acima do limite (regra da fase 2). O alerta de excesso só considera usos pagos:
  // a outra reserva ainda está aguardando pagamento e pode caducar.
  assert.deepEqual(await uses(target.id), { counted: 2, reserved: 1, confirmed: 1, cancelledAfterPayment: 0, released: 0, lapsed: 0 });
  const detail = await h.fx.call(`public.admin_get_coupon($1::uuid, $2::uuid)`, [ADMIN, target.id]);
  assert.deepEqual([detail.overLimit, detail.excessCount], [false, 0]);
  assert.equal(await redemptions(target.id), 2, "nenhum uso duplicado");
});

test("cancelamento pela equipe sem pagamento: uso caduca; cancelado depois de pago continua contando", async () => {
  const target = await coupon();
  const unpaid = { ...(await h.request()), couponCode: target.code };
  ready(await run(unpaid));
  await h.fx.rows(`update public.reservations set status = 'CANCELLED', cancelled_at = now(), updated_at = now() where idempotency_key = $1::uuid`, [unpaid.idempotencyKey]);
  const paidInput = { ...(await h.request()), couponCode: target.code };
  ready(await run(paidInput));
  assert.equal(await h.pay(await h.reservation(paidInput)), "CONFIRMED");
  await h.fx.rows(`update public.reservations set status = 'CANCELLED', cancelled_at = now(), updated_at = now() where idempotency_key = $1::uuid`, [paidInput.idempotencyKey]);
  assert.deepEqual(await uses(target.id), { counted: 1, reserved: 0, confirmed: 0, cancelledAfterPayment: 1, released: 0, lapsed: 1 });
});

test("pagamento depois do início da turma: não confirma; o uso não vira CONFIRMED", async () => {
  const target = await coupon();
  const input = { ...(await h.request()), couponCode: target.code };
  ready(await run(input));
  const row = await h.reservation(input);
  await h.fx.rows(`update public.sessions set starts_at = now() - interval '5 minutes' where id = $1::uuid`, [row.session_id]);
  await h.pay(row);
  assert.notEqual((await h.reservation(input)).status, "CONFIRMED");
  assert.equal((await uses(target.id)).confirmed, 0);
});

test("remarcação (Stand-by → nova turma do mesmo preço): valor com desconto e uso preservados", async () => {
  const target = await coupon();
  const input = { ...(await h.request()), couponCode: target.code };
  ready(await run(input));
  const row = await h.reservation(input);
  assert.equal(await h.pay(row), "CONFIRMED");
  await h.fx.setStandby(row.id);
  const destination = await h.fx.makeSession(h.fx.IMERSAO.id, { price: 7_000, capacity: 10, startsIn: "14 days" });
  await h.fx.reschedule(row.id, destination);
  const moved = await h.reservation(input);
  assert.deepEqual([moved.session_id, moved.total_cents, moved.unit_price_cents], [destination, 12_600, 6_300]);
  assert.deepEqual(await uses(target.id), { counted: 1, reserved: 0, confirmed: 1, cancelledAfterPayment: 0, released: 0, lapsed: 0 });
});

test("estorno registrado: o Caixa desconta o valor com desconto; o uso continua contado", async () => {
  const target = await coupon();
  const input = { ...(await h.request()), couponCode: target.code };
  ready(await run(input));
  const row = await h.reservation(input);
  assert.equal(await h.pay(row, "TX-CUPOM-ESTORNO"), "CONFIRMED");
  await assert.rejects(
    h.fx.call(`public.admin_record_payment_refund($1::uuid, $2::uuid, 'TX-CUPOM-ESTORNO', 14000, 14000, now(), 'cliente pediu', 'comprovante', gen_random_uuid())`, [ADMIN, row.id]),
    /REFUND_EXCEEDS_PAYMENT/, "não estorna mais que o valor cobrado com desconto",
  );
  const refund = await h.fx.call(`public.admin_record_payment_refund($1::uuid, $2::uuid, 'TX-CUPOM-ESTORNO', 12600, 12600, now(), 'cliente pediu', 'comprovante', gen_random_uuid())`, [ADMIN, row.id]);
  assert.equal(refund.duplicate, false);
  assert.equal((await uses(target.id)).counted, 1);
});

// ===========================================================================
// 6. Pedido HTTP: só o código vem do navegador
// ===========================================================================

test("pedido: desligado recusa o código (nunca preço cheio em silêncio); ligado aceita só o código, normalizado", () => {
  assert.deepEqual(couponFromReservationRequest({}, false), { ok: true, code: null });
  assert.deepEqual(couponFromReservationRequest({ couponCode: null }, false), { ok: true, code: null });
  assert.deepEqual(couponFromReservationRequest({ couponCode: "  " }, true), { ok: true, code: null });
  const off = couponFromReservationRequest({ couponCode: "ALMA10" }, false);
  assert.deepEqual(off.ok ? null : [off.status, off.code], [409, "COUPONS_DISABLED"]);
  assert.deepEqual(couponFromReservationRequest({ couponCode: " alma10 " }, true), { ok: true, code: "ALMA10" });
  for (const bad of ["x", "A".repeat(33), "AL MA", "ÁLMA"]) {
    const result = couponFromReservationRequest({ couponCode: bad }, true);
    assert.equal(result.ok, false, bad);
  }
  const wrongType = couponFromReservationRequest({ couponCode: 10 }, true);
  assert.deepEqual(wrongType.ok ? null : wrongType.status, 400);
  // Valores enviados pelo navegador não têm efeito: a rota não os lê.
  const route = source("app/api/reservations/route.ts");
  assert.doesNotMatch(route, /body\.(totalCents|unitPriceCents|percentOff|discountCents)/);
});

test("sem a função no banco (código publicado antes da migration): com cupom, recusa; sem cupom, o fluxo de sempre", async () => {
  const missing: CheckoutPorts = {
    ...on,
    // Desde a Etapa 3.1 o servidor chama a v2; sem ela no banco, nunca o preço cheio.
    rpc: (name, args) => name === "begin_reservation_checkout_with_coupon_v2"
      ? Promise.resolve({ data: null, error: { code: "PGRST202", message: "Could not find the function public.begin_reservation_checkout_with_coupon_v2(...) in the schema cache" } })
      : on.rpc(name, args),
  };
  const input = { ...(await h.request()), couponCode: "QUALQUER" };
  const outcome = refused(await run(input, missing), "COUPON_CHECKOUT_UNAVAILABLE");
  assert.equal(outcome.status, 503);
  assert.equal(await h.count(input.sessionId), 0);
  assert.equal(ready(await run(await h.request(), missing)).body.totalCents, 14_000);
});

// ===========================================================================
// 7. Migration, diagnósticos, rollback e permissões
// ===========================================================================

test("permissões: só o servidor chama as funções públicas; a interna, ninguém", async () => {
  const rows = await h.fx.rows(
    `select proname, has_function_privilege('anon', oid, 'execute') a, has_function_privilege('authenticated', oid, 'execute') b, has_function_privilege('service_role', oid, 'execute') s
       from pg_proc where proname in ('begin_reservation_checkout', 'begin_reservation_checkout_with_coupon', 'reservation_checkout_begin') order by proname`,
  );
  assert.deepEqual(rows.map((row) => [row.proname, row.a, row.b, row.s]), [
    ["begin_reservation_checkout", false, false, true],
    ["begin_reservation_checkout_with_coupon", false, false, true],
    ["reservation_checkout_begin", false, false, false],
  ]);
  const sql = source(`supabase/migrations/${MIGRATION}`).replace(/--[^\n]*/g, "");
  for (const name of ["create_pre_reservation", "create_pre_reservation_with_coupon", "confirm_reservation_payment", "reconcile_reservation_payment", "complete_reservation_checkout", "fail_reservation_checkout", "protect_reservation_checkout", "expire_pre_reservations", "settle_payment_reference"]) {
    assert.doesNotMatch(sql, new RegExp(`function public\\.${name}\\s*\\(`), name);
  }
  // Nenhuma tabela, coluna ou linha existente muda; nenhuma função é removida.
  assert.doesNotMatch(sql, /\b(alter table|drop |truncate|delete from)\b|update public\.(reservations|coupons|coupon_redemptions|payment)/i);
});

test("preflight, postcheck, migration repetida e rollback", async () => {
  const other = await fullDatabase({ until: "202612070001_coupon_min_quantity.sql" });
  const ofx = await rescheduleFixtures(async (sql, params = []) => (await other.query(sql, params)).rows as Row[]);
  const session = await ofx.makeSession(ofx.IMERSAO.id, { price: 7_000, capacity: 10 });
  await ofx.call(`public.begin_reservation_checkout($1::uuid, 'Antes Da Migration', '70000000123', '+5561900000123', 'antes@teste.local', 2, '', gen_random_uuid())`, [session]);
  const check = async (sql: string) => new Map((await other.query<Row>(sql)).rows.map((row) => [row.check_name, row]));
  const PRE = source("supabase/diagnostics/reservation_checkout_coupons_preflight.sql");
  const POST = source("supabase/diagnostics/reservation_checkout_coupons_postcheck.sql");
  const ROLLBACK = source("supabase/rollback/202612080001_reservation_checkout_coupons.rollback.sql");

  const before = await check(PRE);
  assert.equal(before.get("RESERVATION_CHECKOUT_COUPONS_PREFLIGHT_OK")?.status, "OK", JSON.stringify([...before.values()]));
  assert.equal((await check(POST)).get("RESERVATION_CHECKOUT_COUPONS_POSTCHECK_OK")?.status, "FALHOU");

  await applyMigration(other, MIGRATION);
  await applyMigration(other, MIGRATION);
  const after = await check(POST);
  assert.equal(after.get("RESERVATION_CHECKOUT_COUPONS_POSTCHECK_OK")?.status, "OK", JSON.stringify([...after.values()]));
  for (const key of ["ASSINATURA_DAS_OUTRAS_FUNCOES", "IMPRESSAO_DAS_RESERVAS", "IMPRESSAO_DAS_TENTATIVAS", "IMPRESSAO_DOS_CUPONS", "IMPRESSAO_DOS_USOS"]) {
    assert.equal(after.get(key)?.result, before.get(key)?.result, key);
  }
  assert.equal((await check(PRE)).get("FUNCOES_NOVAS_AINDA_AUSENTES")?.status, "ATENCAO");

  await other.exec(ROLLBACK);
  await other.exec(ROLLBACK);
  const back = await check(PRE);
  assert.equal(back.get("RESERVATION_CHECKOUT_COUPONS_PREFLIGHT_OK")?.status, "OK", JSON.stringify([...back.values()]));
  assert.equal(back.get("FUNCOES_NOVAS_AINDA_AUSENTES")?.status, "OK");
  assert.equal(back.get("ASSINATURA_DAS_OUTRAS_FUNCOES")?.result, before.get("ASSINATURA_DAS_OUTRAS_FUNCOES")?.result);
  await applyMigration(other, MIGRATION);
  assert.equal((await check(POST)).get("RESERVATION_CHECKOUT_COUPONS_POSTCHECK_OK")?.status, "OK");
});
