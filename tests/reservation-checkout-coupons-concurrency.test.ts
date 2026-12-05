/**
 * Cupons — Etapa 2 em Postgres real: checkout protegido com cupom, uma conexão
 * por envio. Obrigatório no CI; gateway simulado, proteção do link ligada.
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";

import { startReservationCheckout, type CheckoutOutcome, type CheckoutPorts, type ReservationRequest } from "../lib/reservations/checkout.ts";
import { fakeGateway } from "./support/checkout-harness.ts";
import { formExpected } from "./support/form-expected.ts";
import { createPgliteAdmin } from "./support/pglite-admin.ts";
import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { ADMIN, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;

if (!database) {
  test("checkout com cupom: concorrência com várias conexões PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => {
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
    createCheckout: async (order, linkOptions) => { await new Promise((done) => setTimeout(done, 40)); return gateway.createCheckout(order, linkOptions); },
    providerName: () => "INFINITEPAY",
    linkProtection: true,
    wait: () => new Promise((done) => setTimeout(done, 60)),
  });

  async function coupon(maxUses: number | null, minQuantity = 1) {
    sequence += 1;
    return fx.call(
      `public.admin_create_coupon($1::uuid, $2, 10, $3, null, null, $4, 'ALL_REGULAR', '{}'::uuid[], 'ACTIVE', null)`,
      [ADMIN, `PARALELO-${sequence}`, minQuantity, maxUses],
    ) as Promise<{ id: string; code: string }>;
  }
  async function request(sessionId: string, couponCode: string | null, quantity = 1): Promise<ReservationRequest> {
    sequence += 1;
    return {
      sessionId, fullName: `Cliente Cupom Paralelo ${sequence}`, cpf: String(52_000_000_000 + sequence), phone: `+55619${String(42_000_000 + sequence)}`,
      email: `cupom.paralelo${sequence}@teste.local`, quantity, idempotencyKey: crypto.randomUUID(), couponCode,
    };
  }
  const session = (capacity = 40) => fx.makeSession(fx.IMERSAO.id, { price: 7_000, capacity });
  const uses = async (couponId: string) => Number((await fx.one(`select public.coupon_uses($1::uuid) as n`, [couponId])).n);
  const redemptions = async (couponId: string) => Number((await fx.one(`select count(*) as n from public.coupon_redemptions where coupon_id = $1::uuid`, [couponId])).n);
  const reservationsIn = async (sessionId: string) => Number((await fx.one(`select count(*) as n from public.reservations where session_id = $1::uuid`, [sessionId])).n);
  // Como o formulário: com cupom, o total que a prévia mostrou vai junto (Etapa 3.1).
  const withExpected = formExpected((name, args) => createPgliteAdmin(setup as never).client.rpc(name, args));
  const checkout = async (input: ReservationRequest, p: CheckoutPorts) => startReservationCheckout(await withExpected(input), p);
  const readyOnes = (outcomes: CheckoutOutcome[]) => outcomes.filter((item): item is Extract<CheckoutOutcome, { kind: "READY" }> => item.kind === "READY");

  test("12 pessoas, cupom de 3 usos, ao mesmo tempo: exatamente 3 links com desconto; 9 recusadas sem reserva", async () => {
    const sessionId = await session();
    const target = await coupon(3);
    const outcomes = await Promise.all(pool.map(async (_, index) => checkout(await request(sessionId, target.code), ports(index))));
    const accepted = readyOnes(outcomes);
    assert.equal(accepted.length, 3, JSON.stringify(outcomes));
    for (const item of accepted) assert.deepEqual([item.body.totalCents, item.body.coupon?.totalCents], [6_300, 6_300]);
    for (const item of outcomes) if (item.kind !== "READY") assert.deepEqual([item.kind, item.kind === "REFUSED" && item.couponReason], ["REFUSED", "COUPON_EXHAUSTED"]);
    assert.deepEqual([await uses(target.id), await redemptions(target.id), await reservationsIn(sessionId)], [3, 3, 3]);
    for (const item of accepted) {
      const [order] = gateway.calls.filter((call) => call.reservationId === item.body.reservationId);
      assert.equal(order.totalCents, 6_300, "o link sai com o valor do banco");
    }
  });

  test("último uso em disputa: 12 pessoas, 1 uso — um link com desconto, nenhum uso a mais", async () => {
    const sessionId = await session();
    const target = await coupon(1);
    const outcomes = await Promise.all(pool.map(async (_, index) => checkout(await request(sessionId, target.code, 2), ports(index))));
    assert.equal(readyOnes(outcomes).length, 1);
    assert.equal(readyOnes(outcomes)[0].body.totalCents, 12_600);
    assert.deepEqual([await uses(target.id), await redemptions(target.id), await reservationsIn(sessionId)], [1, 1, 1]);
  });

  test("12 envios simultâneos da mesma tentativa com cupom: uma reserva, um uso, um pedido ao gateway", async () => {
    const sessionId = await session();
    const target = await coupon(5);
    const input = await request(sessionId, target.code, 2);
    const outcomes = await Promise.all(pool.map((_, index) => checkout(input, ports(index))));
    const urls = new Set(outcomes.map((item) => item.kind === "READY" ? item.body.checkoutUrl : JSON.stringify(item)));
    assert.equal(urls.size, 1, [...urls].join(" "));
    const row = await fx.one(`select id, total_cents from public.reservations where idempotency_key = $1::uuid`, [input.idempotencyKey]);
    assert.equal(row.total_cents, 12_600);
    assert.equal(gateway.calls.filter((item) => item.reservationId === row.id).length, 1);
    assert.deepEqual([await redemptions(target.id), await reservationsIn(sessionId)], [1, 1]);
  });

  test("mesma chave ao mesmo tempo com cupom A, cupom B e sem cupom: uma vence, as outras são MISMATCH", async () => {
    const sessionId = await session();
    const a = await coupon(null), b = await coupon(null);
    const input = await request(sessionId, null, 2);
    const variants = [a.code, b.code, null, a.code, b.code, null];
    const outcomes = await Promise.all(variants.map((code, index) => checkout({ ...input, couponCode: code }, ports(index))));
    const winners = readyOnes(outcomes);
    assert.ok(winners.length >= 1);
    assert.equal(new Set(winners.map((item) => item.body.reservationId)).size, 1);
    assert.ok(outcomes.every((item) => item.kind === "READY" || (item.kind === "REFUSED" && ["CHECKOUT_MISMATCH", "CHECKOUT_IN_PROGRESS"].includes(String(item.code)))), JSON.stringify(outcomes));
    assert.equal(await reservationsIn(sessionId), 1);
    assert.ok(await redemptions(a.id) + await redemptions(b.id) <= 1, "no máximo um uso, do cupom que venceu");
    const row = await fx.one(`select total_cents from public.reservations where idempotency_key = $1::uuid`, [input.idempotencyKey]);
    assert.equal(row.total_cents, await redemptions(a.id) + await redemptions(b.id) === 1 ? 12_600 : 14_000);
  });

  test("cupom e vagas disputados juntos, com e sem cupom: sem deadlock, sem passar da capacidade nem do limite", async () => {
    const sessionId = await session(5);
    const target = await coupon(2);
    const outcomes = await Promise.all(pool.map(async (_, index) => checkout(await request(sessionId, index % 2 === 0 ? target.code : null), ports(index))));
    for (const item of outcomes) {
      if (item.kind === "READY") continue;
      const ok = (item.kind === "REFUSED" && item.couponReason === "COUPON_EXHAUSTED") || (item.kind === "CREATION_ERROR" && /INSUFFICIENT_SPOTS/.test(item.message));
      assert.ok(ok, JSON.stringify(item));
    }
    assert.ok(readyOnes(outcomes).length <= 5);
    assert.ok(await uses(target.id) <= 2);
    assert.ok(await reservationsIn(sessionId) <= 5);
  });

  test("subir o mínimo no painel durante um checkout: a reserva em curso decide sob a trava; o mínimo fica travado depois", async () => {
    const sessionId = await session();
    const target = await coupon(null);
    const [A, B] = pool;
    await A.query("begin");
    await A.query(
      // Etapa 3.1: reserva nova com cupom só pela v2, com o total visto (1 × R$ 63,00).
      `select public.begin_reservation_checkout_with_coupon_v2($1::uuid, 'Cliente Trava', '52999999901', '+5561942999901', 'trava@teste.local', 1, '', $2::uuid, $3, 6300)`,
      [sessionId, crypto.randomUUID(), target.code],
    );
    const raising = B.query(
      `select public.admin_update_coupon($1::uuid, $2::uuid, $3, 10, 2, null, null, null, 'ALL_REGULAR', '{}'::uuid[], null)`,
      [ADMIN, target.id, target.code],
    ).then(() => "ok", (error: Error) => error.message);
    const marker = Symbol("esperando");
    assert.equal(await Promise.race([raising, new Promise((done) => setTimeout(() => done(marker), 300))]), marker, "a edição espera a trava do cupom");
    await A.query("commit");
    assert.match(String(await raising), /COUPON_LOCKED_FIELDS/);
    assert.equal(await redemptions(target.id), 1);
  });
}
