/**
 * Cupons — limite de tentativas em Postgres real, uma conexão por pedido.
 * Obrigatório no CI.
 *
 * Invariantes: pedidos simultâneos da mesma origem nunca passam de 10 recusas
 * contadas nem de 60 pedidos; origens diferentes não esperam umas pelas outras;
 * nenhum deadlock com o checkout, a faxina ou a edição de cupons.
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";

import { previewCoupon } from "../lib/coupons/public-preview.ts";
import { COUPON_RATE_LIMIT, guardCouponCheckout, rejectionCounts, settleCouponAttempt } from "../lib/coupons/rate-limit.ts";
import { startReservationCheckout, type CheckoutOutcome, type CheckoutPorts, type ReservationRequest } from "../lib/reservations/checkout.ts";
import { fakeGateway } from "./support/checkout-harness.ts";
import { createPgliteAdmin } from "./support/pglite-admin.ts";
import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { ADMIN, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;

if (!database) {
  test("limite de tentativas de cupom: concorrência com várias conexões PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => {
    assert.fail("No CI, TEST_DATABASE_URL é obrigatório para os testes de concorrência.");
  });
} else {
  const setup = await database.connect();
  const pool = await Promise.all(Array.from({ length: 24 }, () => database.connect()));
  after(() => database.destroy());
  const fx = await rescheduleFixtures(async (sql, params = []) => (await setup.query(sql, params)).rows as Row[]);
  await setup.query(`update public.coupon_settings set min_charge_cents = 100`);
  const gateway = fakeGateway();
  const rpcOf = (index: number) => (name: string, args: Record<string, unknown>) => createPgliteAdmin(pool[index % pool.length] as never).client.rpc(name, args);
  const ports = (index: number): CheckoutPorts => ({
    rpc: rpcOf(index),
    storedCheckoutUrl: async () => null,
    createCheckout: async (order, linkOptions) => { await new Promise((done) => setTimeout(done, 30)); return gateway.createCheckout(order, linkOptions); },
    providerName: () => "INFINITEPAY",
    linkProtection: true,
    wait: () => new Promise((done) => setTimeout(done, 60)),
  });
  let sequence = 0;
  let origins = 0;
  const origin = () => { origins += 1; return `203.0.${Math.floor(origins / 250)}.${(origins % 250) + 1}`; };
  const session = () => fx.makeSession(fx.IMERSAO.id, { price: 7_000, capacity: 200 });
  async function coupon() {
    sequence += 1;
    return fx.call(`public.admin_create_coupon($1::uuid, $2, 10, 1, null, null, null, 'ALL_REGULAR', '{}'::uuid[], 'ACTIVE', null)`, [ADMIN, `CORRIDA-${sequence}`]) as Promise<{ id: string; code: string }>;
  }
  const BUCKET_SQL = `'client:' || encode(extensions.hmac(convert_to('coupon-client:' || lower($1), 'UTF8'), (select secret from public.coupon_attempt_throttle_secret), 'sha256'), 'hex')`;
  async function counters(client: string) {
    const row = (await fx.rows(`select requests, rejections from public.coupon_attempt_throttle where bucket = ${BUCKET_SQL}`, [client]))[0];
    return row ? { requests: Number(row.requests), rejections: Number(row.rejections) } : null;
  }
  const previewAs = (index: number, client: string, sessionId: string, code: string) =>
    previewCoupon({ sessionId, quantity: 1, couponCode: code }, true, rpcOf(index), client);
  function request(sessionId: string, code: string): ReservationRequest {
    sequence += 1;
    return {
      sessionId, fullName: `Cliente Corrida ${sequence}`, cpf: String(54_000_000_000 + sequence), phone: `+55619${String(44_000_000 + sequence)}`,
      email: `corrida${sequence}@teste.local`, quantity: 1, idempotencyKey: crypto.randomUUID(), couponCode: code, expectedTotalCents: 6_300,
    };
  }
  const hasReservation = async (key: string) => Number((await fx.one(`select count(*) as n from public.reservations where idempotency_key = $1::uuid`, [key])).n) > 0;
  /** O fluxo da rota, numa conexão própria. */
  async function reserveAs(index: number, client: string, input: ReservationRequest): Promise<{ status: number; outcome: CheckoutOutcome | null }> {
    const port = rpcOf(index);
    const guard = await guardCouponCheckout({ couponCode: input.couponCode ?? null, keyHasReservation: () => hasReservation(input.idempotencyKey), rpc: port, client });
    if (guard.kind === "RESPOND") return { status: guard.status, outcome: null };
    let rejected = false;
    try {
      const outcome = await startReservationCheckout(input, ports(index));
      rejected = outcome.kind === "REFUSED" && rejectionCounts(outcome.couponReason);
      return { status: outcome.kind === "READY" ? 201 : outcome.kind === "REFUSED" ? outcome.status : 500, outcome };
    } finally {
      if (guard.ticket) await settleCouponAttempt(port, guard.ticket, rejected);
    }
  }

  test("30 prévias simultâneas com códigos errados, mesma origem: exatamente 10 avaliadas, o resto 429", async () => {
    const sessionId = await session();
    const client = origin();
    const results = await Promise.all(Array.from({ length: 30 }, (_, index) => previewAs(index, client, sessionId, `ERRADO-${index}`)));
    const statuses = results.map((item) => item.status);
    assert.equal(statuses.filter((status) => status === 422).length, COUPON_RATE_LIMIT.rejections, JSON.stringify(statuses));
    assert.equal(statuses.filter((status) => status === 429).length, 30 - COUPON_RATE_LIMIT.rejections);
    assert.deepEqual(await counters(client), { requests: 30, rejections: 10 });
  });

  test("80 prévias válidas simultâneas, mesma origem: exatamente 60 respondidas, 20 recebem 429", async () => {
    const sessionId = await session();
    const target = await coupon();
    const client = origin();
    const results = await Promise.all(Array.from({ length: 80 }, (_, index) => previewAs(index, client, sessionId, target.code)));
    assert.equal(results.filter((item) => item.status === 200).length, COUPON_RATE_LIMIT.requests);
    assert.equal(results.filter((item) => item.status === 429).length, 20);
    assert.equal((await counters(client))?.rejections, 0);
  });

  test("24 checkouts simultâneos com códigos errados: no máximo 10 avaliados, nada criado, contagem exata", async () => {
    const sessionId = await session();
    const client = origin();
    const inputs = Array.from({ length: 24 }, (_, index) => request(sessionId, `NAO-HA-${index}`));
    const results = await Promise.all(inputs.map((input, index) => reserveAs(index, client, input)));
    const evaluated = results.filter((item) => item.outcome?.kind === "REFUSED" && item.outcome.couponReason === "COUPON_NOT_FOUND").length;
    assert.ok(evaluated <= COUPON_RATE_LIMIT.rejections, `${evaluated} avaliados`);
    assert.equal(results.filter((item) => item.status === 429).length, 24 - evaluated);
    assert.equal((await counters(client))?.rejections, evaluated, "recusa presumida = recusa real; nada sobra");
    for (const input of inputs) assert.equal(await hasReservation(input.idempotencyKey), false);
  });

  test("mistura simultânea: checkouts válidos devolvem a recusa presumida, prévias erradas contam; sem deadlock com a edição do cupom", async () => {
    const sessionId = await session();
    const target = await coupon();
    const client = origin();
    // 4 recusas presumidas + 5 reais < 10: nenhum pedido chega ao limite, a conta precisa fechar exata.
    const checkouts = Array.from({ length: 4 }, (_, index) => reserveAs(index, client, request(sessionId, target.code)));
    const previews = Array.from({ length: 5 }, (_, index) => previewAs(8 + index, client, sessionId, `MISTO-${index}`));
    const edit = fx.call(`public.admin_set_coupon_status($1::uuid, $2::uuid, 'ACTIVE', 'teste de concorrência')`, [ADMIN, target.id]).catch((error: Error) => error.message);
    const [checked, previewed] = await Promise.all([Promise.all(checkouts), Promise.all(previews), edit]);
    assert.equal(checked.filter((item) => item.outcome?.kind === "READY").length, 4, JSON.stringify(checked.map((item) => item.status)));
    assert.ok(previewed.every((item) => item.status === 422));
    assert.deepEqual(await counters(client), { requests: 9, rejections: 5 });
  });

  test("origens diferentes não esperam umas pelas outras, nem pela faxina", async () => {
    const sessionId = await session();
    const target = await coupon();
    await setup.query(`insert into public.coupon_attempt_throttle (bucket, window_started_at, requests)
                       select 'client:' || encode(extensions.digest('antigo-real' || g, 'sha256'), 'hex'), now() - interval '2 days', 1 from generate_series(1, 200) g`);
    // Uma transação segura a linha de uma origem; as outras seguem.
    const holder = pool[23];
    const held = origin();
    await previewAs(23, held, sessionId, target.code);
    await holder.query("begin");
    await holder.query(`select public.coupon_attempt_take($1, false)`, [held]);
    const started = Date.now();
    const others = await Promise.all(Array.from({ length: 20 }, (_, index) => previewAs(index, origin(), sessionId, target.code)));
    assert.ok(others.every((item) => item.status === 200), JSON.stringify(others.map((item) => item.status)));
    assert.ok(Date.now() - started < 5_000, "sem espera por outra origem");
    // A mesma origem espera (serializa) e decide depois.
    const waiting = previewAs(22, held, sessionId, target.code);
    const raced = await Promise.race([waiting.then(() => "done"), new Promise((done) => setTimeout(() => done("waiting"), 300))]);
    assert.equal(raced, "waiting");
    await holder.query("commit");
    assert.equal((await waiting).status, 200);
    const old = await fx.one(`select count(*) as n from public.coupon_attempt_throttle where window_started_at < now() - interval '24 hours'`);
    assert.ok(Number(old.n) < 200, "a faxina avançou sem travar ninguém");
  });
}
