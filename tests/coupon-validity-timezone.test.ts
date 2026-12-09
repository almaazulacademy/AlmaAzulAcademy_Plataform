/**
 * Cupons: validade por data de Brasília nas fixtures dos testes.
 *
 * A regra comercial compara `valid_from`/`valid_until` com `coupon_today()` =
 * `(now() at time zone 'America/Sao_Paulo')::date`. A fixture de
 * coupon-rate-limit.test.ts usava `current_date`, que segue o fuso da sessão do
 * banco (UTC no PGlite e no CI). Entre 21:00 e 23:59 em Brasília (00:00–02:59
 * UTC do dia seguinte) as duas datas diferem: "vencido ontem" pela data UTC é
 * "hoje" em Brasília, o cupom ainda vale e a prévia responde 200, não 422.
 *
 * Aqui o relógio é fixo no instante da falha do CI, sem depender da hora em que
 * a suíte roda. A regra comercial não muda; só a referência das fixtures.
 */

import "./support/coupon-midnight-clock.ts";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { previewCoupon } from "../lib/coupons/public-preview.ts";
import { checkoutHarness } from "./support/checkout-harness.ts";
import { ADMIN } from "./support/reschedule-email-fixtures.ts";

const h = await checkoutHarness();
const rpc = (name: string, args: Record<string, unknown>) => h.admin.client.rpc(name, args);
await h.fx.rows(`update public.coupon_settings set min_charge_cents = 100`);
// O fuso da sessão do PGlite segue o da máquina; no runner do CI é UTC. Fixar
// UTC aqui reproduz o CI em qualquer máquina.
await h.fx.rows(`set timezone = 'UTC'`);

let sequence = 0;
async function coupon() {
  sequence += 1;
  const code = `FUSO-${sequence}`;
  const created = await h.fx.call(
    `public.admin_create_coupon($1::uuid, $2, 10, 1, null, null, null, 'ALL_REGULAR', '{}'::uuid[], 'ACTIVE', null)`,
    [ADMIN, code],
  );
  return { id: created.id as string, code };
}
const rejection = async (id: string) => (await h.fx.one(`select public.coupon_rejection($1::uuid, $2::uuid) as r`, [id, h.fx.IMERSAO.id])).r as string | null;

test("reprodução: às 22:38 de Brasília, a data UTC da sessão já é o dia seguinte", async () => {
  const row = await h.fx.one(`select current_setting('TimeZone') as tz, current_date::text as session_day, public.coupon_today()::text as commercial_day`);
  assert.equal(row.session_day, "2026-12-09", `fuso da sessão ${row.tz}`);
  assert.equal(row.commercial_day, "2026-12-08");
});

test("reprodução: a fixture antiga (current_date - 1) não vence o cupom em Brasília — era a falha do CI", async () => {
  const old = await coupon();
  await h.fx.rows(`update public.coupons set valid_until = current_date - 1 where id = $1::uuid`, [old.id]);
  assert.equal(await rejection(old.id), null, "vale até 08/12 e em Brasília ainda é 08/12");
  const sessionId = await h.fx.makeSession(h.fx.IMERSAO.id, { price: 7_000, capacity: 60 });
  const result = await previewCoupon({ sessionId, quantity: 1, couponCode: old.code }, true, rpc, "198.51.200.1");
  assert.equal(result.status, 200, "o mesmo 200 que o CI recebeu em vez de 422");
});

test("correção: fixtures pela data comercial (coupon_today) — vencido e futuro de fato em Brasília", async () => {
  const sessionId = await h.fx.makeSession(h.fx.IMERSAO.id, { price: 7_000, capacity: 60 });
  const expired = await coupon();
  await h.fx.rows(`update public.coupons set valid_until = public.coupon_today() - 1 where id = $1::uuid`, [expired.id]);
  const future = await coupon();
  await h.fx.rows(`update public.coupons set valid_from = public.coupon_today() + 5 where id = $1::uuid`, [future.id]);
  assert.equal(await rejection(expired.id), "COUPON_EXPIRED");
  assert.equal(await rejection(future.id), "COUPON_NOT_STARTED");
  for (const [code, client] of [[expired.code, "198.51.200.2"], [future.code, "198.51.200.3"]]) {
    const result = await previewCoupon({ sessionId, quantity: 1, couponCode: code }, true, rpc, client);
    assert.equal(result.status, 422, `${code}: ${JSON.stringify(result.body)}`);
  }
});

test("bordas da meia-noite (UTC e Brasília): só a data comercial dá o resultado certo em qualquer instante", async () => {
  // Mesmas expressões das fixtures, avaliadas em instantes explícitos.
  const instants = [
    "2026-12-08T23:59:59Z", // 20:59:59 BRT — datas iguais
    "2026-12-09T00:00:00Z", // 21:00 BRT — meia-noite UTC: datas passam a diferir
    "2026-12-09T01:38:18Z", // 22:38 BRT — instante da falha do CI
    "2026-12-09T02:59:59Z", // 23:59:59 BRT — ainda diferem
    "2026-12-09T03:00:00Z", // 00:00 BRT — meia-noite em Brasília: iguais de novo
  ];
  const brokenWindow: string[] = [];
  for (const instant of instants) {
    const row = await h.fx.one(
      `select (($1::timestamptz at time zone 'UTC')::date - 1 >= ($1::timestamptz at time zone 'America/Sao_Paulo')::date) as old_still_valid,
              (($1::timestamptz at time zone 'America/Sao_Paulo')::date - 1 < ($1::timestamptz at time zone 'America/Sao_Paulo')::date) as new_expired,
              (($1::timestamptz at time zone 'America/Sao_Paulo')::date + 5 > ($1::timestamptz at time zone 'America/Sao_Paulo')::date) as new_future`,
      [instant],
    );
    assert.equal(row.new_expired, true, `${instant}: vencido pela data comercial`);
    assert.equal(row.new_future, true, `${instant}: futuro pela data comercial`);
    if (row.old_still_valid) brokenWindow.push(instant);
  }
  assert.deepEqual(brokenWindow, ["2026-12-09T00:00:00Z", "2026-12-09T01:38:18Z", "2026-12-09T02:59:59Z"], "a fixture antiga só falhava entre 21:00 e 23:59 de Brasília");
});

test("fonte: as fixtures de validade de coupon-rate-limit usam a data comercial, não current_date", () => {
  const text = readFileSync(new URL("./coupon-rate-limit.test.ts", import.meta.url), "utf8");
  assert.doesNotMatch(text, /current_date/);
  assert.match(text, /valid_until = public\.coupon_today\(\) - 1/);
  assert.match(text, /valid_from = public\.coupon_today\(\) \+ 5/);
});
