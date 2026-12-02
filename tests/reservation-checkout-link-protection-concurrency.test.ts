/** Fase 4B-1 em Postgres real, uma conexão por envio. Obrigatório no CI; gateway simulado. */
import assert from "node:assert/strict";
import test, { after } from "node:test";

import { PaymentProviderError } from "../lib/payments/payment-provider.ts";
import { startReservationCheckout, type CheckoutPorts, type ReservationRequest } from "../lib/reservations/checkout.ts";
import { fakeGateway } from "./support/checkout-harness.ts";
import { createPgliteAdmin } from "./support/pglite-admin.ts";
import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;

if (!database) {
  test("link protegido: concorrência com várias conexões PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => {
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
    createCheckout: async (order, options) => { await new Promise((done) => setTimeout(done, 60)); return gateway.createCheckout(order, options); },
    providerName: () => "INFINITEPAY",
    wait: () => new Promise((done) => setTimeout(done, 60)),
    linkProtection: true,
  });
  async function request(quantity = 1, capacity = 20): Promise<ReservationRequest> {
    sequence += 1;
    return { sessionId: await fx.makeSession(fx.IMERSAO.id, { price: 7_000, capacity }), fullName: `Cliente Protegido ${sequence}`, cpf: String(52_000_000_000 + sequence), phone: `+55619${String(42_000_000 + sequence)}`, email: `protegido${sequence}@teste.local`, quantity, idempotencyKey: crypto.randomUUID() };
  }
  const rowOf = (input: ReservationRequest) => fx.one(`select * from public.reservations where idempotency_key = $1::uuid`, [input.idempotencyKey]);
  const sentFor = (id: string) => gateway.calls.flatMap((call, index) => call.reservationId === id ? [gateway.options[index]] : []);

  test("12 envios simultâneos com a proteção ligada: um link protegido, um pedido, uma validade", async () => {
    const input = await request();
    const outcomes = await Promise.all(pool.map((_, index) => startReservationCheckout(input, ports(index))));
    const urls = new Set(outcomes.map((item) => item.kind === "READY" ? item.body.checkoutUrl : JSON.stringify(item)));
    assert.equal(urls.size, 1, [...urls].join(" "));
    const row = await rowOf(input);
    const sent = sentFor(row.id);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.singlePayment, true);
    const attempts = await fx.rows(`select status, link_single_payment, link_valid_until from public.reservation_checkout_attempts where reservation_id = $1::uuid`, [row.id]);
    assert.deepEqual(attempts.map((item) => [item.status, item.link_single_payment]), [["COMPLETED", true]]);
    assert.equal(new Date(attempts[0].link_valid_until).getTime(), Date.parse(sent[0]?.validUntil ?? ""));
  });

  test("timeouts, chave recusada, reenvios e pagamento misturados: nunca um pedido sem proteção, nunca dois links gravados", async () => {
    for (let round = 0; round < 15; round += 1) {
      const input = await request();
      const work: Array<Promise<unknown>> = pool.slice(0, 6).map((_, index) => startReservationCheckout(input, {
        ...ports(index),
        createCheckout: async (order, options) => {
          await new Promise((done) => setTimeout(done, (round * 7 + index * 5) % 30));
          const kind = (round + index) % 4;
          if (kind === 1) { await gateway.createCheckout(order, options).catch(() => undefined); throw Object.assign(new Error("t"), { name: "TimeoutError" }); }
          if (kind === 2) { gateway.options.push(options ?? null); gateway.calls.push(order); throw new PaymentProviderError("x", "PROVIDER_AUTH_REJECTED"); }
          return gateway.createCheckout(order, options);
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
      assert.ok(sentFor(row.id).every((item) => item?.singlePayment === true), "todo pedido saiu protegido");
      const done = await fx.rows(`select status, link_single_payment from public.reservation_checkout_attempts where reservation_id = $1::uuid`, [row.id]);
      assert.ok(done.filter((item) => item.status === "COMPLETED").length <= 1);
      assert.equal(done.filter((item) => item.status === "STARTED").length, 0, "nenhuma concessão presa");
      assert.ok(done.filter((item) => item.status === "COMPLETED").every((item) => item.link_single_payment === true));
      if (row.checkout_url) assert.notEqual(row.status, "CANCELLED", "reserva com link nunca cancelada");
      if (done.some((item) => item.status === "FAILED_UNCERTAIN" || item.status === "COMPLETED")) assert.notEqual(row.status, "CANCELLED", "link possível na InfinitePay: nunca cancelada");
      assert.equal(row.total_cents, 7_000);
    }
  });

  test("chaves diferentes disputando a última vaga com a proteção ligada: uma reserva, um link protegido", async () => {
    const base = await request(1, 1);
    const outcomes = await Promise.all(pool.map((_, index) => startReservationCheckout({ ...base, idempotencyKey: crypto.randomUUID() }, ports(index))));
    assert.equal(outcomes.filter((item) => item.kind === "READY").length, 1);
    assert.ok(outcomes.filter((item) => item.kind !== "READY").every((item) => item.kind === "CREATION_ERROR" && /INSUFFICIENT_SPOTS/.test(item.message)), JSON.stringify(outcomes));
  });
}
