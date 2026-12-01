/** Fila e alertas em Postgres real, uma conexão por trabalhador. Obrigatório no CI. */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { ADMIN, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;
if (!database) {
  test("fila de pagamentos: concorrência em PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => { assert.fail("No CI, TEST_DATABASE_URL é obrigatório."); });
} else {
  const setup = await database.connect();
  const pool = await Promise.all(Array.from({ length: 12 }, () => database.connect()));
  after(() => database.destroy());
  const fx = await rescheduleFixtures(async (sql, params = []) => (await setup.query(sql, params)).rows as Row[]);
  const session = await fx.makeSession(fx.IMERSAO.id, { price: 7_000, capacity: 500 });
  let seq = 0;
  async function pre() { seq += 1; const cpf = String(90_000_000_000 + seq); return (await fx.call(`public.create_pre_reservation($1::uuid, 'Cliente Fila Teste', $2, $3, $4, 1, '', gen_random_uuid())`, [session, cpf, `+55619${cpf.slice(-8)}`, `fila${seq}@teste.local`])).reservationId as string; }
  const record = (client: { query: typeof setup.query }, id: string, tx: string) => client.query(`select public.record_payment_reference($1::uuid, $2, 'S', 'WEBHOOK') as id`, [id, tx]).then((result) => result.rows[0].id as string | null);

  test("12 avisos simultâneos da mesma transação: um par só", async () => {
    const id = await pre();
    const ids = await Promise.all(pool.map((client) => record(client, id, "T1")));
    assert.equal(new Set(ids).size, 1);
  });
  test("24 pares simultâneos respeitam o teto de 10", async () => {
    const id = await pre();
    await Promise.all(Array.from({ length: 24 }, (_, n) => record(pool[n % 12], id, `X${n}`)));
    assert.equal(Number((await fx.one(`select count(*) n from public.payment_references where reservation_id = $1::uuid`, [id])).n), 10);
  });
  test("12 trabalhadores: nenhum par é entregue duas vezes", async () => {
    await setup.query(`update public.payment_references set state = 'EXHAUSTED'`);
    for (let n = 0; n < 40; n += 1) await record(setup, await pre(), `Q${n}`);
    await setup.query(`update public.payment_references set next_check_at = now() - interval '1 minute' where state = 'PENDING'`);
    const got = (await Promise.all(pool.map((client) => client.query(`select reference_id from public.claim_payment_references(5)`)))).flatMap((result) => result.rows.map((item) => item.reference_id as string));
    assert.equal(new Set(got).size, got.length);
    assert.equal(got.length, 40);
  });
  test("duas transações aprovadas ao mesmo tempo, com confirmação e cancelamento no meio: um alerta, sem deadlock", async () => {
    for (let round = 0; round < 15; round += 1) {
      const id = await pre();
      const [a, b] = [await record(setup, id, `A${round}`), await record(setup, id, `B${round}`)];
      await Promise.all([
        pool[0].query(`select public.confirm_reservation_payment($1::uuid, 'INFINITEPAY', $2, 7000, '', '{}'::jsonb)`, [id, `A${round}`]).then(() => pool[0].query(`select public.settle_payment_reference($1::uuid, 'APPROVED', 7000)`, [a])),
        pool[1].query(`select public.settle_payment_reference($1::uuid, 'APPROVED', 7000)`, [b]),
        pool[2].query(`select public.settle_payment_reference($1::uuid, 'INCONCLUSIVE', null)`, [b]),
        record(pool[3], id, `A${round}`),
        round % 3 === 0 ? pool[4].query(`select public.admin_cancel_reservation($1::uuid, $2::uuid, 'teste')`, [ADMIN, id]).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      const list = await fx.rows(`select transaction_id, state, alert from public.payment_references where reservation_id = $1::uuid`, [id]);
      assert.ok(list.every((item) => item.state === "APPROVED"), "resultado certo não volta a incerto");
      assert.ok(list.some((item) => item.alert !== null), JSON.stringify(list));
    }
  });
}
