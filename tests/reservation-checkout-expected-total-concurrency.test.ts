/**
 * Cupons — Etapa 3.1 (A3) em Postgres real: o valor visto pelo cliente contra
 * alterações concorrentes de preço e de cupom, com uma conexão por ator.
 * Obrigatório no CI; gateway simulado, proteção do link ligada.
 *
 * Invariante: todo link emitido tem exatamente o total que aquele envio viu.
 * Divergência → nada criado (reserva, vaga, uso, tentativa, link).
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";

import { startReservationCheckout, type CheckoutOutcome, type CheckoutPorts, type ReservationRequest } from "../lib/reservations/checkout.ts";
import { fakeGateway } from "./support/checkout-harness.ts";
import { createPgliteAdmin } from "./support/pglite-admin.ts";
import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { ADMIN, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;

if (!database) {
  test("valor esperado no checkout: concorrência com várias conexões PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => {
    assert.fail("No CI, TEST_DATABASE_URL é obrigatório para os testes de concorrência.");
  });
} else {
  const setup = await database.connect();
  const pool = await Promise.all(Array.from({ length: 12 }, () => database.connect()));
  after(() => database.destroy());
  const fx = await rescheduleFixtures(async (sql, params = []) => (await setup.query(sql, params)).rows as Row[]);
  await setup.query(`update public.coupon_settings set min_charge_cents = 100`);
  const gateway = fakeGateway();
  let sequence = 0;
  const ports = (index: number): CheckoutPorts => ({
    rpc: (name, args) => createPgliteAdmin(pool[index] as never).client.rpc(name, args),
    storedCheckoutUrl: async () => null,
    createCheckout: async (order, linkOptions) => { await new Promise((done) => setTimeout(done, 30)); return gateway.createCheckout(order, linkOptions); },
    providerName: () => "INFINITEPAY",
    linkProtection: true,
    wait: () => new Promise((done) => setTimeout(done, 60)),
  });
  const preview = async (sessionId: string, quantity: number, code: string) =>
    (await fx.one(`select public.preview_coupon($1::uuid, $2, $3) as p`, [sessionId, quantity, code])).p as Row;

  async function coupon(maxUses: number | null = null, percent = 10) {
    sequence += 1;
    return fx.call(
      `public.admin_create_coupon($1::uuid, $2, $3, 1, null, null, $4, 'ALL_REGULAR', '{}'::uuid[], 'ACTIVE', null)`,
      [ADMIN, `VALOR-${sequence}`, percent, maxUses],
    ) as Promise<{ id: string; code: string }>;
  }
  /** O pedido do formulário: o código e o total que a prévia mostrou (ou outro, para simular manipulação). */
  async function request(sessionId: string, code: string, quantity = 1, expected?: number): Promise<ReservationRequest> {
    sequence += 1;
    const total = expected ?? Number((await preview(sessionId, quantity, code)).totalCents);
    return {
      sessionId, fullName: `Cliente Valor ${sequence}`, cpf: String(53_000_000_000 + sequence), phone: `+55619${String(43_000_000 + sequence)}`,
      email: `valor${sequence}@teste.local`, quantity, idempotencyKey: crypto.randomUUID(), couponCode: code, expectedTotalCents: total,
    };
  }
  const session = (price = 7_000, capacity = 40) => fx.makeSession(fx.IMERSAO.id, { price, capacity });
  const count = async (sql: string, params: unknown[]) => Number((await fx.one(sql, params)).n);
  async function effects(sessionId: string, couponId: string) {
    return {
      reservations: await count(`select count(*) as n from public.reservations where session_id = $1::uuid`, [sessionId]),
      redemptions: await count(`select count(*) as n from public.coupon_redemptions where coupon_id = $1::uuid`, [couponId]),
      attempts: await count(`select count(*) as n from public.reservation_checkout_attempts a join public.reservations r on r.id = a.reservation_id where r.session_id = $1::uuid`, [sessionId]),
    };
  }
  const waiting = Symbol("esperando");
  const isBlocked = async (promise: Promise<unknown>) => (await Promise.race([promise, new Promise((done) => setTimeout(() => done(waiting), 300))])) === waiting;
  const linkFor = (reservationId: string) => gateway.calls.filter((call) => call.reservationId === reservationId);
  /** Para cada link emitido: o valor é o que aquele envio viu. */
  function assertLinksMatchExpected(inputs: ReservationRequest[], outcomes: CheckoutOutcome[]) {
    outcomes.forEach((outcome, index) => {
      if (outcome.kind !== "READY") return;
      assert.equal(outcome.body.totalCents, inputs[index].expectedTotalCents, "total gravado = total visto");
      for (const call of linkFor(outcome.body.reservationId)) assert.equal(call.totalCents, inputs[index].expectedTotalCents, "link = total visto");
    });
  }

  test("preço muda durante o checkout (a edição chega primeiro à sessão): recusa e nada criado", async () => {
    const sessionId = await session(7_000);
    const target = await coupon();
    const input = await request(sessionId, target.code, 2);
    assert.equal(input.expectedTotalCents, 12_600);
    const editor = pool[11];
    await editor.query("begin");
    await editor.query(`update public.sessions set price_cents = 8_000 where id = $1::uuid`, [sessionId]);
    const running = startReservationCheckout(input, ports(0));
    assert.equal(await isBlocked(running), true, "o checkout espera a trava da sessão");
    await editor.query("commit");
    const outcome = await running;
    assert.equal(outcome.kind === "REFUSED" && outcome.code, "CHECKOUT_PRICE_CHANGED", JSON.stringify(outcome));
    assert.equal(outcome.kind === "REFUSED" && outcome.reservationExists, false);
    assert.equal(outcome.kind === "REFUSED" && outcome.preview?.totalCents, 14_400);
    assert.deepEqual(await effects(sessionId, target.id), { reservations: 0, redemptions: 0, attempts: 0 });
  });

  test("percentual muda no painel durante o checkout (a edição chega primeiro ao cupom): recusa e nada criado", async () => {
    const sessionId = await session(7_000);
    const target = await coupon();
    const input = await request(sessionId, target.code, 2);
    const editor = pool[11];
    await editor.query("begin");
    await editor.query(
      `select public.admin_update_coupon($1::uuid, $2::uuid, $3, 25, 1, null, null, null, 'ALL_REGULAR', '{}'::uuid[], null)`,
      [ADMIN, target.id, target.code],
    );
    const running = startReservationCheckout(input, ports(1));
    assert.equal(await isBlocked(running), true, "o checkout espera a trava do cupom");
    await editor.query("commit");
    const outcome = await running;
    assert.equal(outcome.kind === "REFUSED" && outcome.code, "CHECKOUT_PRICE_CHANGED", JSON.stringify(outcome));
    assert.equal(outcome.kind === "REFUSED" && outcome.preview?.totalCents, 10_500, "2 × R$ 52,50");
    assert.deepEqual(await effects(sessionId, target.id), { reservations: 0, redemptions: 0, attempts: 0 });
  });

  test("checkout chega primeiro: a edição de preço espera; a reserva fica com o valor visto e não muda depois", async () => {
    const sessionId = await session(7_000);
    const target = await coupon();
    const key = crypto.randomUUID();
    const [buyer, editor] = [pool[2], pool[11]];
    await buyer.query("begin");
    const begun = (await buyer.query(
      `select public.begin_reservation_checkout_with_coupon_v2($1::uuid, 'Cliente Primeiro', '52999999902', '+5561942999902', 'primeiro@teste.local', 2, '', $2::uuid, $3, 12600) as r`,
      [sessionId, key, target.code],
    )).rows[0].r as Row;
    assert.equal(begun.state, "START");
    const editing = editor.query(`update public.sessions set price_cents = 8_000 where id = $1::uuid`, [sessionId]).then(() => "ok");
    assert.equal(await isBlocked(editing), true, "a edição espera a reserva em curso");
    await buyer.query("commit");
    assert.equal(await editing, "ok");
    const row = await fx.one(`select total_cents, unit_price_cents from public.reservations where idempotency_key = $1::uuid`, [key]);
    assert.deepEqual([row.total_cents, row.unit_price_cents], [12_600, 6_300]);
    // Reenvio da mesma chave com o total novo: o contratado vale, nada muda.
    const answer = (await setup.query(
      `select public.begin_reservation_checkout_with_coupon_v2($1::uuid, 'Cliente Primeiro', '52999999902', '+5561942999902', 'primeiro@teste.local', 2, '', $2::uuid, $3, 14400) as r`,
      [sessionId, key, target.code],
    )).rows[0].r as Row;
    assert.equal(answer.state, "PRICE_CHANGED");
    assert.equal(answer.totalCents, 12_600);
    assert.deepEqual(await effects(sessionId, target.id), { reservations: 1, redemptions: 1, attempts: 1 });
  });

  test("12 envios simultâneos, cupom de 3 usos, metade com valor manipulado: só os honestos levam desconto; manipulados nunca criam nada", async () => {
    const sessionId = await session();
    const target = await coupon(3);
    const inputs = await Promise.all(pool.map((_, index) => request(sessionId, target.code, 1, index % 2 === 0 ? undefined : 100)));
    const outcomes = await Promise.all(inputs.map((input, index) => startReservationCheckout(input, ports(index))));
    outcomes.forEach((outcome, index) => {
      // Manipulado: recusado pela conferência do valor ou, se os honestos esgotaram o cupom
      // antes, pelo cupom (a trava do cupom vem antes da comparação). Nunca READY.
      if (index % 2 === 1) assert.ok(outcome.kind === "REFUSED" && (outcome.code === "CHECKOUT_PRICE_CHANGED" || outcome.couponReason === "COUPON_EXHAUSTED"), JSON.stringify(outcome));
      else assert.ok(outcome.kind === "READY" || (outcome.kind === "REFUSED" && outcome.couponReason === "COUPON_EXHAUSTED"), JSON.stringify(outcome));
    });
    const accepted = outcomes.filter((item) => item.kind === "READY").length;
    assert.equal(accepted, 3);
    const manipulatedKeys = inputs.filter((_, index) => index % 2 === 1).map((input) => input.idempotencyKey);
    const left = await fx.one(`select count(*) as n from public.reservations where idempotency_key = any($1::uuid[])`, [manipulatedKeys]);
    assert.equal(Number(left.n), 0, "nenhuma chave manipulada tem reserva");
    const e = await effects(sessionId, target.id);
    assert.deepEqual([e.reservations, e.redemptions], [3, 3], "nenhum manipulado deixou reserva ou uso");
    assertLinksMatchExpected(inputs, outcomes);
  });

  test("mesma chave ao mesmo tempo com valores diferentes: no máximo uma reserva, pelo valor que ela viu", async () => {
    const sessionId = await session();
    const target = await coupon();
    const honest = await request(sessionId, target.code, 2);
    const variants = [12_600, 12_000, 12_600, 99, 12_600, 14_000].map((expectedTotalCents) => ({ ...honest, expectedTotalCents }));
    const outcomes = await Promise.all(variants.map((input, index) => startReservationCheckout(input, ports(index))));
    for (const [index, outcome] of outcomes.entries()) {
      if (variants[index].expectedTotalCents !== 12_600) assert.ok(outcome.kind === "REFUSED" && ["CHECKOUT_PRICE_CHANGED", "CHECKOUT_IN_PROGRESS"].includes(String(outcome.code)), JSON.stringify(outcome));
    }
    assert.ok((await effects(sessionId, target.id)).reservations <= 1);
    const row = await fx.one(`select count(*) as n, max(total_cents) as total from public.reservations where idempotency_key = $1::uuid`, [honest.idempotencyKey]);
    if (Number(row.n) === 1) assert.equal(row.total, 12_600, "a única reserva tem o valor honesto");
    assertLinksMatchExpected(variants, outcomes);
  });

  test("disputa com edições de preço e de cupom no meio: sem deadlock, e todo link tem o valor que o envio viu", async () => {
    const sessionId = await session(7_000, 60);
    const target = await coupon(null, 10);
    const inputs = await Promise.all(Array.from({ length: 8 }, () => request(sessionId, target.code, 1)));
    const edits = [
      () => pool[8].query(`update public.sessions set price_cents = 7_500 where id = $1::uuid`, [sessionId]),
      () => pool[9].query(`select public.admin_update_coupon($1::uuid, $2::uuid, $3, 20, 1, null, null, null, 'ALL_REGULAR', '{}'::uuid[], null)`, [ADMIN, target.id, target.code]),
      () => pool[10].query(`update public.sessions set price_cents = 7_000 where id = $1::uuid`, [sessionId]),
      () => pool[11].query(`select public.admin_update_coupon($1::uuid, $2::uuid, $3, 10, 1, null, null, null, 'ALL_REGULAR', '{}'::uuid[], null)`, [ADMIN, target.id, target.code]),
    ];
    const settled = await Promise.allSettled([
      ...inputs.map((input, index) => startReservationCheckout(input, ports(index))),
      ...edits.map((edit, index) => new Promise((done) => setTimeout(done, 5 * index)).then(edit)),
    ]);
    for (const item of settled) {
      if (item.status === "rejected") {
        // Depois do primeiro uso, o painel trava o percentual (regra de sempre); deadlock nunca.
        assert.doesNotMatch(String((item.reason as { code?: string }).code ?? ""), /40P01/);
        assert.match(String((item.reason as Error).message), /COUPON_LOCKED_FIELDS/);
      }
    }
    const outcomes = settled.slice(0, inputs.length).map((item) => item.status === "fulfilled" ? item.value as CheckoutOutcome : { kind: "CREATION_ERROR", message: String(item.reason) } as CheckoutOutcome);
    for (const outcome of outcomes) {
      assert.ok(outcome.kind === "READY" || (outcome.kind === "REFUSED" && outcome.code === "CHECKOUT_PRICE_CHANGED"), JSON.stringify(outcome));
    }
    assertLinksMatchExpected(inputs, outcomes);
    const ready = outcomes.filter((item) => item.kind === "READY").length;
    const e = await effects(sessionId, target.id);
    assert.deepEqual([e.reservations, e.redemptions], [ready, ready], "cada recusa sem reserva nem uso");
  });
}
