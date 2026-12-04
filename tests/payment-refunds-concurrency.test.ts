/** Registro de estornos em Postgres real, uma conexão por trabalhador. Obrigatório no CI. */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { ADMIN, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;
if (!database) {
  test("estornos: concorrência em PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => { assert.fail("No CI, TEST_DATABASE_URL é obrigatório."); });
} else {
  const setup = await database.connect();
  const pool = await Promise.all(Array.from({ length: 8 }, () => database.connect()));
  after(() => database.destroy());
  const fx = await rescheduleFixtures(async (sql, params = []) => (await setup.query(sql, params)).rows as Row[]);
  let seq = 0;
  async function confirmed() {
    seq += 1;
    const session = await fx.makeSession(fx.IMERSAO.id, { price: 7_000, capacity: 50 });
    const cpf = String(94_000_000_000 + seq);
    const id = (await fx.call(`public.create_pre_reservation($1::uuid, 'Cliente Estorno Teste', $2, $3, $4, 1, '', gen_random_uuid())`, [session, cpf, `+55619${cpf.slice(-8)}`, `estornoc${seq}@teste.local`])).reservationId as string;
    const tx = `TX${seq}`;
    await setup.query(`select public.confirm_reservation_payment($1::uuid, 'INFINITEPAY', $2, 7000, '', '{}'::jsonb)`, [id, tx]);
    return { id, tx };
  }
  const record = (n: number, id: string, tx: string, cents: number, key: string) => pool[n].query(
    `select public.admin_record_payment_refund($1::uuid, $2::uuid, $3, $4, $4, now(), 'teste de concorrência', 'extrato conferido', $5::uuid) as r`,
    [ADMIN, id, tx, cents, key],
  );

  test("8 registros simultâneos de R$ 30: o total nunca passa do pago", async () => {
    for (let round = 0; round < 10; round += 1) {
      const { id, tx } = await confirmed();
      const results = await Promise.allSettled(pool.map((_, n) => record(n, id, tx, 3_000, crypto.randomUUID())));
      const accepted = results.filter((item) => item.status === "fulfilled").length;
      const refused = results.filter((item) => item.status === "rejected").map((item) => String((item as PromiseRejectedResult).reason));
      assert.equal(accepted, 2, JSON.stringify(refused));
      assert.ok(refused.every((reason) => reason.includes("REFUND_EXCEEDS_PAYMENT")), JSON.stringify(refused));
      const total = Number((await fx.one(`select coalesce(sum(amount_cents), 0) n from public.payment_refunds where reservation_id = $1::uuid and kind = 'REFUND'`, [id])).n);
      assert.equal(total, 6_000);
    }
  });

  test("a mesma chave enviada 8 vezes ao mesmo tempo grava uma linha só", async () => {
    for (let round = 0; round < 10; round += 1) {
      const { id, tx } = await confirmed();
      const key = crypto.randomUUID();
      const results = await Promise.allSettled(pool.map((_, n) => record(n, id, tx, 7_000, key)));
      assert.ok(results.every((item) => item.status === "fulfilled"), JSON.stringify(results.filter((item) => item.status === "rejected").map((item) => String((item as PromiseRejectedResult).reason))));
      assert.equal((await fx.rows(`select 1 from public.payment_refunds where reservation_id = $1::uuid`, [id])).length, 1);
    }
  });

  test("estorno registrado concorrendo com confirmação e reconciliação da mesma transação: sem deadlock", async () => {
    for (let round = 0; round < 10; round += 1) {
      seq += 1;
      const session = await fx.makeSession(fx.IMERSAO.id, { price: 7_000, capacity: 50 });
      const cpf = String(95_000_000_000 + seq);
      const id = (await fx.call(`public.create_pre_reservation($1::uuid, 'Cliente Corrida', $2, $3, $4, 1, '', gen_random_uuid())`, [session, cpf, `+55619${cpf.slice(-8)}`, `corrida${seq}@teste.local`])).reservationId as string;
      const tx = `RC${round}`;
      await setup.query(`select public.record_payment_reference($1::uuid, $2, 'S', 'WEBHOOK')`, [id, tx]);
      const results = await Promise.allSettled([
        record(0, id, tx, 7_000, crypto.randomUUID()),
        pool[1].query(`select public.confirm_reservation_payment($1::uuid, 'INFINITEPAY', $2, 7000, '', '{}'::jsonb) as ok`, [id, tx])
          .then((r) => (r.rows[0].ok ? null : pool[1].query(`select public.reconcile_reservation_payment($1::uuid, 'INFINITEPAY', $2, 7000, '', '{}'::jsonb)`, [id, tx]))),
      ]);
      assert.equal(results.filter((item) => item.status === "rejected").length, 0, JSON.stringify(results));
      const status = String((await fx.one(`select status from public.reservations where id = $1::uuid`, [id])).status);
      const refunds = (await fx.rows(`select 1 from public.payment_refunds where reservation_id = $1::uuid`, [id])).length;
      // Ou a confirmação veio antes (confirmada, estorno registrado depois e visível no caixa),
      // ou o estorno veio antes (nunca confirma).
      assert.equal(refunds, 1);
      if (status !== "CONFIRMED") assert.equal((await fx.rows(`select 1 from public.payment_events where reservation_id = $1::uuid and event_type like 'PAYMENT_CONFIRMED%'`, [id])).length, 0);
    }
  });
}
