/** Fase 4A em Postgres real, uma conexão por envio. Obrigatório no CI; gateway simulado. */
import assert from "node:assert/strict";
import test, { after } from "node:test";

import { startReservationCheckout, type CheckoutPorts, type ReservationRequest } from "../lib/reservations/checkout.ts";
import { fakeGateway } from "./support/checkout-harness.ts";
import { createPgliteAdmin } from "./support/pglite-admin.ts";
import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;

if (!database) {
  test("checkout: concorrência com várias conexões PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => {
    assert.fail("No CI, TEST_DATABASE_URL é obrigatório para os testes de concorrência.");
  });
} else {
  const setup = await database.connect();
  const pool = await Promise.all(Array.from({ length: 12 }, () => database.connect()));
  after(() => database.destroy());
  const fx = await rescheduleFixtures(async (sql, params = []) => (await setup.query(sql, params)).rows as Row[]);
  const gateway = fakeGateway();
  let sequence = 0;
  const ports = (index: number): CheckoutPorts => ({
    rpc: (name, args) => createPgliteAdmin(pool[index] as never).client.rpc(name, args),
    storedCheckoutUrl: async () => null,
    createCheckout: async (order) => { await new Promise((done) => setTimeout(done, 60)); return gateway.createCheckout(order); },
    providerName: () => "INFINITEPAY",
    wait: () => new Promise((done) => setTimeout(done, 60)),
  });
  async function request(quantity = 1, capacity = 20): Promise<ReservationRequest> {
    sequence += 1;
    return { sessionId: await fx.makeSession(fx.IMERSAO.id, { price: 7_000, capacity }), fullName: `Cliente Paralelo ${sequence}`, cpf: String(50_000_000_000 + sequence), phone: `+55619${String(40_000_000 + sequence)}`, email: `paralelo${sequence}@teste.local`, quantity, idempotencyKey: crypto.randomUUID() };
  }
  const rowOf = (input: ReservationRequest) => fx.one(`select * from public.reservations where idempotency_key = $1::uuid`, [input.idempotencyKey]);

  test("12 envios simultâneos da mesma chave: uma reserva, um link, um pedido ao gateway", async () => {
    const input = await request();
    const outcomes = await Promise.all(pool.map((_, index) => startReservationCheckout(input, ports(index))));
    const urls = new Set(outcomes.map((item) => item.kind === "READY" ? item.body.checkoutUrl : JSON.stringify(item)));
    assert.equal(urls.size, 1, [...urls].join(" "));
    const row = await rowOf(input);
    assert.equal(gateway.calls.filter((item) => item.reservationId === row.id).length, 1);
    assert.equal(Number((await fx.one(`select count(*) n from public.reservations where session_id = $1::uuid`, [input.sessionId])).n), 1);
  });

  test("mesma chave com quantidades diferentes ao mesmo tempo: uma vence, a outra é recusada", async () => {
    const input = await request(1);
    const outcomes = await Promise.all([startReservationCheckout(input, ports(0)), startReservationCheckout({ ...input, quantity: 3 }, ports(1))]);
    assert.deepEqual(outcomes.map((item) => item.kind).sort(), ["READY", "REFUSED"]);
    assert.ok(outcomes.some((item) => item.kind === "REFUSED" && item.code === "CHECKOUT_MISMATCH"));
  });

  test("chaves diferentes disputando a última vaga: uma reserva e um link, sem deadlock", async () => {
    const base = await request(1, 1);
    const outcomes = await Promise.all(pool.map((_, index) => startReservationCheckout({ ...base, idempotencyKey: crypto.randomUUID() }, ports(index))));
    assert.equal(outcomes.filter((item) => item.kind === "READY").length, 1);
    assert.ok(outcomes.filter((item) => item.kind !== "READY").every((item) => item.kind === "CREATION_ERROR" && /INSUFFICIENT_SPOTS/.test(item.message)), JSON.stringify(outcomes));
  });

  test("falha, gravação, reenvio e pagamento misturados: nunca cancelada com link, nunca dois vencedores", async () => {
    for (let round = 0; round < 15; round += 1) {
      const input = await request();
      const work: Array<Promise<unknown>> = pool.slice(0, 6).map((_, index) => startReservationCheckout(input, {
        ...ports(index),
        createCheckout: async (order) => {
          await new Promise((done) => setTimeout(done, (round * 7 + index * 5) % 30));
          if ((round + index) % 2) throw Object.assign(new Error("t"), { name: "TimeoutError" });
          return gateway.createCheckout(order);
        },
        wait: () => new Promise((done) => setTimeout(done, 5)),
      }));
      work.push((async () => {
        await new Promise((done) => setTimeout(done, 12));
        const found = (await pool[7].query(`select id, total_cents from public.reservations where idempotency_key = $1::uuid`, [input.idempotencyKey])).rows[0];
        if (found && round % 3 === 0) await pool[7].query(`select public.confirm_reservation_payment($1::uuid, 'INFINITEPAY', $2, $3, '', '{}'::jsonb)`, [found.id, `tx-${found.id}`, found.total_cents]);
      })());
      await Promise.all(work);
      const row = await rowOf(input);
      assert.notEqual(row.status, "CANCELLED");
      const done = await fx.rows(`select status from public.reservation_checkout_attempts where reservation_id = $1::uuid and status in ('COMPLETED','STARTED')`, [row.id]);
      assert.ok(done.filter((item) => item.status === "COMPLETED").length <= 1);
      assert.equal(done.filter((item) => item.status === "STARTED").length, 0, "nenhuma concessão presa");
      assert.equal(row.total_cents, 7_000);
    }
  });
}
