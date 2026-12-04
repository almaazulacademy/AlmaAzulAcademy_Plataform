/** Pagamento x início da turma em Postgres real, uma conexão por trabalhador. Obrigatório no CI. */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { realDatabase, realDatabaseUrl } from "./support/real-database.ts";
import { ADMIN, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const url = realDatabaseUrl();
const database = url ? await realDatabase(url) : null;
if (!database) {
  test("pagamento depois do início: concorrência em PostgreSQL", { skip: process.env.CI ? false : "TEST_DATABASE_URL não definido — roda no CI" }, () => { assert.fail("No CI, TEST_DATABASE_URL é obrigatório."); });
} else {
  const setup = await database.connect();
  const pool = await Promise.all(Array.from({ length: 6 }, () => database.connect()));
  after(() => database.destroy());
  const fx = await rescheduleFixtures(async (sql, params = []) => (await setup.query(sql, params)).rows as Row[]);
  let seq = 0;
  async function pre(capacity = 10) {
    seq += 1;
    const session = await fx.makeSession(fx.IMERSAO.id, { price: 7_000, capacity });
    const cpf = String(93_000_000_000 + seq);
    const id = (await fx.call(`public.create_pre_reservation($1::uuid, 'Cliente Inicio Teste', $2, $3, $4, 1, '', gen_random_uuid())`, [session, cpf, `+55619${cpf.slice(-8)}`, `inicioc${seq}@teste.local`])).reservationId as string;
    return { id, session };
  }
  const confirm = (n: number, id: string, tx: string) => pool[n].query(`select public.confirm_reservation_payment($1::uuid, 'INFINITEPAY', $2, 7000, '', '{}'::jsonb) as ok`, [id, tx]);
  const reconcile = (n: number, id: string, tx: string) => pool[n].query(`select public.reconcile_reservation_payment($1::uuid, 'INFINITEPAY', $2, 7000, '', '{}'::jsonb) as r`, [id, tx]);
  const state = async (id: string) => {
    const r = await fx.one(`select status from public.reservations where id = $1::uuid`, [id]);
    const kinds = (await fx.rows(`select event_type from public.payment_events where reservation_id = $1::uuid`, [id])).map((e) => String(e.event_type));
    return { status: String(r.status), confirmed: kinds.some((k) => k.startsWith("PAYMENT_CONFIRMED")), afterStart: kinds.filter((k) => k === "PAYMENT_AFTER_SESSION_START").length };
  };

  test("confirmação, reconciliação e início da turma ao mesmo tempo: sem deadlock, nunca as duas coisas", async () => {
    for (let round = 0; round < 20; round += 1) {
      const { id, session } = await pre();
      const tx = `R${round}`;
      const results = await Promise.allSettled([
        confirm(0, id, tx).then(() => reconcile(0, id, tx)),
        pool[1].query(`update public.sessions set starts_at = now() - interval '1 minute' where id = $1::uuid`, [session]),
        reconcile(2, id, tx),
        confirm(3, id, tx),
      ]);
      const failures = results.filter((item) => item.status === "rejected");
      assert.equal(failures.length, 0, JSON.stringify(failures.map((item) => String((item as PromiseRejectedResult).reason))));
      const s = await state(id);
      assert.ok(s.afterStart <= 1, "o evento nunca duplica");
      assert.ok(s.confirmed !== (s.afterStart === 1), `confirmada XOR alerta: ${JSON.stringify(s)}`);
      assert.equal(s.status === "CONFIRMED", s.confirmed);
    }
  });

  test("troca de horário para o futuro concorrendo com o aviso: o resultado segue o horário visto sob a trava", async () => {
    for (let round = 0; round < 15; round += 1) {
      const { id, session } = await pre();
      await setup.query(`update public.sessions set starts_at = now() - interval '10 minutes' where id = $1::uuid`, [session]);
      const tx = `M${round}`;
      await Promise.all([
        pool[0].query(`update public.sessions set starts_at = now() + interval '2 days' where id = $1::uuid`, [session]),
        confirm(1, id, tx).then((r) => (r.rows[0].ok ? null : reconcile(1, id, tx))),
      ]);
      const s = await state(id);
      assert.ok(s.confirmed !== (s.afterStart === 1), JSON.stringify(s));
    }
  });

  test("cancelamento pelo painel concorrendo com aviso depois do início: sem deadlock nem confirmação", async () => {
    for (let round = 0; round < 15; round += 1) {
      const { id, session } = await pre();
      await setup.query(`update public.sessions set starts_at = now() - interval '1 minute' where id = $1::uuid`, [session]);
      const tx = `C${round}`;
      const results = await Promise.allSettled([
        confirm(0, id, tx).then(() => reconcile(0, id, tx)),
        pool[1].query(`select public.admin_cancel_reservation($1::uuid, $2::uuid, 'teste')`, [ADMIN, id]),
      ]);
      assert.equal(results.filter((item) => item.status === "rejected").length, 0);
      const s = await state(id);
      assert.equal(s.confirmed, false);
      assert.ok(s.afterStart <= 1);
    }
  });
}
