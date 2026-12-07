/**
 * Cupons — Etapa 3.1 (A3): o link nunca sai com valor diferente do que o
 * cliente viu. O formulário manda `expectedTotalCents`; o banco compara com o
 * total que gravou, na mesma transação, e desfaz tudo quando diverge.
 *
 * RPCs reais em PGlite (migrations completas) + InfinitePay simulada.
 * A concorrência com várias conexões está em
 * `reservation-checkout-expected-total-concurrency.test.ts` (Postgres real, CI).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { EXPECTED_TOTAL_MAX_CENTS, expectedTotalFromRequest } from "../lib/coupons/checkout-request.ts";
import { classifyAttempt, expectedTotalFor, stateAfterPriceChange, storedAfterOutcome, type CouponFieldState } from "../lib/coupons/form-state.ts";
import { previewCoupon, type CouponPreview } from "../lib/coupons/public-preview.ts";
import { PaymentProviderError } from "../lib/payments/payment-provider.ts";
import { PRICE_CHANGED_MESSAGE, startReservationCheckout, type CheckoutOutcome, type CheckoutPorts, type ReservationRequest } from "../lib/reservations/checkout.ts";
import { checkoutHarness } from "./support/checkout-harness.ts";
import { applyMigration, fullDatabase } from "./support/full-database.ts";
import { ADMIN, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const MIGRATION = "supabase/migrations/202612090001_reservation_checkout_expected_total.sql";

const h = await checkoutHarness();
const on: CheckoutPorts = { ...h.ports, linkProtection: true };
const rpc = (name: string, args: Record<string, unknown>) => h.admin.client.rpc(name, args);
await h.fx.rows(`update public.coupon_settings set min_charge_cents = 100`);

let sequence = 0;
async function coupon(options: { percent?: number; maxUses?: number | null; minQuantity?: number; scope?: string; experiences?: string[] } = {}) {
  sequence += 1;
  const code = `PRECO-${sequence}`;
  const created = await h.fx.call(
    `public.admin_create_coupon($1::uuid, $2, $3, $4, null, null, $5, $6, $7::uuid[], 'ACTIVE', null)`,
    [ADMIN, code, options.percent ?? 10, options.minQuantity ?? 1, options.maxUses ?? null, options.scope ?? "ALL_REGULAR", options.experiences ?? []],
  );
  return { id: created.id as string, code };
}
const session = (price = 7_000, capacity = 20) => h.fx.makeSession(h.fx.IMERSAO.id, { price, capacity });

/** O que a tela mostraria: a prévia real do servidor. */
async function shown(sessionId: string, quantity: number, code: string): Promise<CouponPreview> {
  const answer = await previewCoupon({ sessionId, quantity, couponCode: code }, true, rpc, crypto.randomUUID());
  assert.equal(answer.body.ok, true, JSON.stringify(answer.body));
  if (!answer.body.ok) throw new Error();
  return answer.body.coupon;
}
/** Pedido do formulário: o código e o total que a prévia mostrou. */
async function request(sessionId: string, quantity: number, code: string, expected?: number | null): Promise<ReservationRequest> {
  const total = expected === undefined ? (await shown(sessionId, quantity, code)).totalCents : expected;
  return { ...(await h.request({ sessionId, quantity })), couponCode: code, expectedTotalCents: total };
}
function ready(outcome: CheckoutOutcome) {
  assert.equal(outcome.kind, "READY", JSON.stringify(outcome));
  if (outcome.kind !== "READY") throw new Error();
  return outcome;
}
function refused(outcome: CheckoutOutcome) {
  assert.equal(outcome.kind, "REFUSED", JSON.stringify(outcome));
  if (outcome.kind !== "REFUSED") throw new Error();
  return outcome;
}

/** Todos os efeitos que uma tentativa poderia deixar: reserva, vaga, uso, tentativa, referência e link. */
async function effects(sessionId: string, couponId: string) {
  const one = async (sql: string, params: unknown[]) => Number((await h.fx.one(sql, params)).n);
  return {
    reservations: await h.count(sessionId),
    spotsHeld: await one(`select coalesce(sum(quantity), 0) as n from public.reservations where session_id = $1::uuid and status = 'PRE_RESERVED' and expires_at > now()`, [sessionId]),
    redemptions: await one(`select count(*) as n from public.coupon_redemptions where coupon_id = $1::uuid`, [couponId]),
    attempts: await one(`select count(*) as n from public.reservation_checkout_attempts a join public.reservations r on r.id = a.reservation_id where r.session_id = $1::uuid`, [sessionId]),
    references: await one(`select count(*) as n from public.payment_references p join public.reservations r on r.id = p.reservation_id where r.session_id = $1::uuid`, [sessionId]),
    links: h.gateway.calls.length,
  };
}
const NOTHING = { reservations: 0, spotsHeld: 0, redemptions: 0, attempts: 0, references: 0 };
async function assertNothing(sessionId: string, couponId: string, linksBefore: number) {
  const now = await effects(sessionId, couponId);
  assert.deepEqual({ ...now, links: undefined }, { ...NOTHING, links: undefined }, "nenhum efeito da tentativa recusada");
  assert.equal(now.links, linksBefore, "nenhum pedido de link à InfinitePay");
}

// ===========================================================================
// 1. Consistência financeira
// ===========================================================================

test("preço inalterado: o total da prévia é o gravado e o do link protegido", async () => {
  const sessionId = await session();
  const target = await coupon({ percent: 10 });
  const input = await request(sessionId, 2, target.code);
  assert.equal(input.expectedTotalCents, 12_600);
  const outcome = ready(await startReservationCheckout(input, on));
  assert.equal(outcome.body.totalCents, 12_600);
  assert.equal(h.gateway.calls.at(-1)?.totalCents, 12_600);
  assert.equal((await h.reservation(input)).total_cents, 12_600);
});

test("preço da turma muda antes do checkout: CHECKOUT_PRICE_CHANGED com a prévia nova, nada criado; confirmado, sai pelo novo valor", async () => {
  const sessionId = await session(7_000);
  const target = await coupon({ percent: 10 });
  const input = await request(sessionId, 2, target.code);
  await h.fx.rows(`update public.sessions set price_cents = 8_000 where id = $1::uuid`, [sessionId]);
  const links = h.gateway.calls.length;
  const answer = refused(await startReservationCheckout(input, on));
  assert.deepEqual([answer.status, answer.code, answer.retry, answer.reservationExists, answer.message], [409, "CHECKOUT_PRICE_CHANGED", "SAME_KEY", false, PRICE_CHANGED_MESSAGE]);
  assert.equal(answer.preview?.totalCents, 14_400, "a prévia de agora: 2 × 72,00");
  assert.equal(answer.preview?.originalUnitPriceCents, 8_000);
  await assertNothing(sessionId, target.id, links);
  // O cliente confere o novo total e confirma: só então a cobrança nasce.
  const confirmed = ready(await startReservationCheckout({ ...input, idempotencyKey: crypto.randomUUID(), expectedTotalCents: answer.preview?.totalCents }, on));
  assert.equal(confirmed.body.totalCents, 14_400);
  assert.equal(h.gateway.calls.at(-1)?.totalCents, 14_400);
});

test("percentual do cupom muda antes do checkout: recusa com a prévia nova, nenhum efeito", async () => {
  const sessionId = await session();
  const target = await coupon({ percent: 10 });
  const input = await request(sessionId, 2, target.code);
  await h.fx.rows(`update public.coupons set percent_off = 20 where id = $1::uuid`, [target.id]);
  const links = h.gateway.calls.length;
  const answer = refused(await startReservationCheckout(input, on));
  assert.equal(answer.code, "CHECKOUT_PRICE_CHANGED");
  assert.equal(answer.preview?.totalCents, 11_200, "nem para mais nem para menos: o cliente confere");
  await assertNothing(sessionId, target.id, links);
});

test("cupom que fica inativo, esgotado ou inelegível: recusa pelo motivo, nada criado", async () => {
  const sessionId = await session();
  const inactive = await coupon();
  const inactiveInput = await request(sessionId, 1, inactive.code);
  await h.fx.rows(`update public.coupons set status = 'INACTIVE' where id = $1::uuid`, [inactive.id]);
  const a = refused(await startReservationCheckout(inactiveInput, on));
  assert.deepEqual([a.code, a.couponReason], ["COUPON_REJECTED", "COUPON_INACTIVE"]);

  const exhausted = await coupon({ maxUses: 1 });
  const first = await request(sessionId, 1, exhausted.code);
  const second = await request(sessionId, 1, exhausted.code);
  ready(await startReservationCheckout(first, on));
  const b = refused(await startReservationCheckout(second, on));
  assert.deepEqual([b.code, b.couponReason], ["COUPON_REJECTED", "COUPON_EXHAUSTED"]);
  assert.equal(Number((await h.fx.one(`select count(*) as n from public.coupon_redemptions where coupon_id = $1::uuid`, [exhausted.id])).n), 1);
  assert.equal(await h.count(sessionId), 1, "só a primeira reserva");

  const elsewhere = await session();
  const scoped = await coupon({ scope: "SELECTED", experiences: [h.fx.IMERSAO.id] });
  const scopedInput = await request(elsewhere, 1, scoped.code);
  await h.fx.rows(`update public.coupons set scope = 'SELECTED' where id = $1::uuid`, [scoped.id]);
  await h.fx.rows(`delete from public.coupon_experiences where coupon_id = $1::uuid`, [scoped.id]);
  const c = refused(await startReservationCheckout(scopedInput, on));
  assert.deepEqual([c.code, c.couponReason], ["COUPON_REJECTED", "COUPON_NOT_ELIGIBLE"]);
  assert.equal(await h.count(elsewhere), 0);
});

test("abaixo do mínimo de cobrança: recusa clara, sem reserva nem link", async () => {
  const sessionId = await session(7_000);
  const target = await coupon({ percent: 99 });
  const input = await request(sessionId, 2, target.code);
  assert.equal(input.expectedTotalCents, 140, "R$ 0,70 × 2 = R$ 1,40");
  await h.fx.rows(`update public.coupon_settings set min_charge_cents = 200`);
  try {
    const links = h.gateway.calls.length;
    const answer = refused(await startReservationCheckout(input, on));
    assert.deepEqual([answer.code, answer.couponReason], ["COUPON_REJECTED", "COUPON_BELOW_MIN_CHARGE"]);
    await assertNothing(sessionId, target.id, links);
  } finally {
    await h.fx.rows(`update public.coupon_settings set min_charge_cents = 100`);
  }
});

test("manipular expectedTotalCents nunca dá desconto: para menos ou para mais, recusa e nada criado", async () => {
  const sessionId = await session();
  const target = await coupon({ percent: 10 });
  for (const forged of [100, 1, 12_599, 12_601, 14_000, EXPECTED_TOTAL_MAX_CENTS]) {
    const links = h.gateway.calls.length;
    const answer = refused(await startReservationCheckout(await request(sessionId, 2, target.code, forged), on));
    assert.equal(answer.code, "CHECKOUT_PRICE_CHANGED", String(forged));
    assert.equal(answer.preview?.totalCents, 12_600, "a resposta mostra o valor real, que o banco calcula");
    await assertNothing(sessionId, target.id, links);
  }
});

test("valor esperado ausente: o checkout com cupom não cria nada sem ele (nem pela assinatura antiga)", async () => {
  const sessionId = await session();
  const target = await coupon();
  for (const expected of [null, undefined, 126.5 as number, "12600" as unknown as number]) {
    const input = { ...(await h.request({ sessionId, quantity: 2 })), couponCode: target.code, expectedTotalCents: expected };
    const links = h.gateway.calls.length;
    const answer = refused(await startReservationCheckout(input, on));
    assert.equal(answer.code, "CHECKOUT_PRICE_CHANGED", String(expected));
    assert.equal(answer.preview?.totalCents, 12_600);
    await assertNothing(sessionId, target.id, links);
  }
  // A função de antes deixou de criar reserva nova com cupom.
  const old = await rpc("begin_reservation_checkout_with_coupon", {
    p_session_id: sessionId, p_full_name: "Cliente Antigo", p_cpf: "52998224725", p_phone: "+5561999990000",
    p_email: "antigo@teste.local", p_quantity: 1, p_notes: "", p_idempotency_key: crypto.randomUUID(), p_coupon_code: target.code,
  });
  assert.equal(old.error?.message, "COUPON_UNAVAILABLE", "o código publicado hoje traduz para 'cupom indisponível, nada criado'");
  await assertNothing(sessionId, target.id, h.gateway.calls.length);
});

test("formato do valor esperado na rota: inteiro em centavos entre 1 e o teto", () => {
  for (const ok of [1, 12_600, EXPECTED_TOTAL_MAX_CENTS]) assert.deepEqual(expectedTotalFromRequest({ expectedTotalCents: ok }), { ok: true, value: ok });
  for (const missing of [{}, { expectedTotalCents: null }, null, "x"]) assert.deepEqual(expectedTotalFromRequest(missing), { ok: true, value: null });
  for (const bad of [0, -1, 126.5, EXPECTED_TOTAL_MAX_CENTS + 1, "12600", Number.NaN, Infinity, true, [12_600], { v: 1 }]) {
    const parsed = expectedTotalFromRequest({ expectedTotalCents: bad });
    assert.equal(parsed.ok, false, String(bad));
    assert.equal(!parsed.ok && parsed.status, 400);
  }
  const route = source("app/api/reservations/route.ts");
  assert.match(route, /const expected = coupon\.code \? expectedTotalFromRequest\(body\) : \{ ok: true as const, value: null \};/, "sem cupom, o valor esperado nem é lido");
  assert.match(route, /\.\.\.\(coupon\.code \? \{ couponCode: coupon\.code, expectedTotalCents: expected\.value \} : \{\}\)/);
});

test("arredondamento: prévia e checkout usam a mesma conta do banco (preços e percentuais quebrados)", async () => {
  for (const [price, percent, quantity] of [[7_001, 33, 3], [4_999, 17, 7], [12_345, 1, 2], [9_999, 99, 20], [201, 50, 1]] as const) {
    const sessionId = await session(price, 30);
    const target = await coupon({ percent });
    const input = await request(sessionId, quantity, target.code);
    const outcome = ready(await startReservationCheckout(input, on));
    assert.equal(outcome.body.totalCents, input.expectedTotalCents, `${price} × ${quantity} com ${percent}%`);
    assert.equal(outcome.body.totalCents % quantity, 0, "total = quantidade × unitário");
    assert.equal(h.gateway.calls.at(-1)?.totalCents, input.expectedTotalCents);
  }
});

// ===========================================================================
// 2. Idempotência: o valor gravado é imutável
// ===========================================================================

test("reenvio da mesma tentativa: mesma reserva, mesmo link, um uso", async () => {
  const sessionId = await session();
  const target = await coupon();
  const input = await request(sessionId, 2, target.code);
  const first = ready(await startReservationCheckout(input, on));
  const again = ready(await startReservationCheckout(input, on));
  assert.deepEqual([again.body.reservationId, again.body.checkoutUrl], [first.body.reservationId, first.body.checkoutUrl]);
  assert.equal((await effects(sessionId, target.id)).redemptions, 1);
});

test("reenvio depois de mudar o preço e o percentual: a reserva fica com o valor contratado; nada recalculado", async () => {
  const sessionId = await session(7_000);
  const target = await coupon({ percent: 10 });
  const input = await request(sessionId, 2, target.code);
  const first = ready(await startReservationCheckout(input, on));
  const before = await h.reservation(input);
  await h.fx.rows(`update public.sessions set price_cents = 9_000 where id = $1::uuid`, [sessionId]);
  await h.fx.rows(`update public.coupons set percent_off = 50 where id = $1::uuid`, [target.id]);
  const again = ready(await startReservationCheckout(input, on));
  assert.deepEqual([again.body.reservationId, again.body.checkoutUrl, again.body.totalCents], [first.body.reservationId, first.body.checkoutUrl, 12_600]);
  const after = await h.reservation(input);
  assert.deepEqual([after.total_cents, after.unit_price_cents, String(after.updated_at)], [before.total_cents, before.unit_price_cents, String(before.updated_at)]);
  const e = await effects(sessionId, target.id);
  assert.deepEqual([e.reservations, e.redemptions, e.attempts], [1, 1, 1], "nenhuma vaga, uso ou tentativa nova");
});

test("mesma chave com valor esperado diferente: PRICE_CHANGED com o valor gravado, reserva intocada; confirmado, mesmo link", async () => {
  const sessionId = await session(7_000);
  const target = await coupon({ percent: 10 });
  const input = await request(sessionId, 2, target.code);
  const first = ready(await startReservationCheckout(input, on));
  const before = await h.reservation(input);
  const attemptsBefore = (await h.attempts(input)).length;
  // Ex.: recarregou a página depois de o preço mudar e a prévia nova mostrou outro total.
  await h.fx.rows(`update public.sessions set price_cents = 8_000 where id = $1::uuid`, [sessionId]);
  const answer = refused(await startReservationCheckout({ ...input, expectedTotalCents: 14_400 }, on));
  assert.deepEqual([answer.code, answer.retry, answer.reservationExists], ["CHECKOUT_PRICE_CHANGED", "SAME_KEY", true]);
  assert.deepEqual(
    [answer.preview?.totalCents, answer.preview?.originalUnitPriceCents, answer.preview?.percentOff, answer.preview?.quantity, answer.preview?.minQuantity],
    [12_600, 7_000, 10, 2, 1],
    "o valor contratado, não o de agora",
  );
  const after = await h.reservation(input);
  assert.deepEqual([after.total_cents, after.status, String(after.updated_at), String(after.expires_at)], [before.total_cents, before.status, String(before.updated_at), String(before.expires_at)]);
  assert.equal((await h.attempts(input)).length, attemptsBefore, "nenhuma tentativa de checkout nova");
  const confirmed = ready(await startReservationCheckout({ ...input, expectedTotalCents: answer.preview?.totalCents }, on));
  assert.deepEqual([confirmed.body.reservationId, confirmed.body.checkoutUrl], [first.body.reservationId, first.body.checkoutUrl]);
  assert.equal((await effects(sessionId, target.id)).redemptions, 1);
});

test("tempo esgotado no gateway: incerto; o reenvio idêntico conclui a mesma reserva pelo valor visto", async () => {
  const sessionId = await session();
  const target = await coupon();
  const input = await request(sessionId, 2, target.code);
  h.gateway.failNext(new PaymentProviderError("tempo", "PROVIDER_TIMEOUT"));
  const first = refused(await startReservationCheckout(input, on));
  assert.equal(classifyAttempt(first.status, { code: first.code, retry: first.retry }), "UNCERTAIN");
  await h.fx.rows(`update public.sessions set price_cents = 8_000 where id = $1::uuid`, [sessionId]);
  const retried = ready(await startReservationCheckout(input, on));
  assert.equal(retried.body.totalCents, 12_600, "o preço novo não alcança a reserva criada");
  const e = await effects(sessionId, target.id);
  assert.deepEqual([e.reservations, e.redemptions], [1, 1]);
});

test("envios simultâneos da mesma tentativa (abas e cliques): uma reserva, um uso, um link", async () => {
  const sessionId = await session();
  const target = await coupon({ maxUses: 5 });
  const input = await request(sessionId, 2, target.code);
  const outcomes = await Promise.all([1, 2, 3, 4, 5].map(() => startReservationCheckout({ ...input }, on)));
  const urls = new Set(outcomes.map((item) => item.kind === "READY" ? item.body.checkoutUrl : item.kind === "REFUSED" ? item.code : item.kind));
  assert.ok([...urls].every((value) => value?.startsWith("https://") || value === "CHECKOUT_IN_PROGRESS"), JSON.stringify(outcomes));
  const e = await effects(sessionId, target.id);
  assert.deepEqual([e.reservations, e.redemptions, e.attempts], [1, 1, 1]);
});

test("tentativa anterior a esta migration (sem valor esperado): retomada como foi gravada", async () => {
  const sessionId = await session();
  const target = await coupon();
  const input = await request(sessionId, 2, target.code);
  const first = ready(await startReservationCheckout(input, on));
  const legacy = ready(await startReservationCheckout({ ...input, expectedTotalCents: null }, on));
  assert.deepEqual([legacy.body.reservationId, legacy.body.checkoutUrl, legacy.body.totalCents], [first.body.reservationId, first.body.checkoutUrl, 12_600]);
  // Também pela assinatura antiga, como faria o código publicado hoje.
  const old = await rpc("begin_reservation_checkout_with_coupon", {
    p_session_id: sessionId, p_full_name: input.fullName, p_cpf: input.cpf, p_phone: input.phone, p_email: input.email,
    p_quantity: 2, p_notes: "", p_idempotency_key: input.idempotencyKey, p_coupon_code: target.code,
  });
  assert.equal(old.error, null);
  assert.deepEqual([(old.data as Row).state, (old.data as Row).checkoutUrl], ["READY", first.body.checkoutUrl]);
  assert.equal((await effects(sessionId, target.id)).redemptions, 1);
});

// ===========================================================================
// 3. Compatibilidade
// ===========================================================================

test("sem cupom: mesma função, mesmos argumentos de sempre; valor esperado ignorado", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const spy: CheckoutPorts = { ...on, rpc: (name, args) => { calls.push({ name, args }); return on.rpc(name, args); } };
  const input = { ...(await h.request()), expectedTotalCents: 1 };
  const outcome = ready(await startReservationCheckout(input, spy));
  assert.equal(outcome.body.totalCents, 14_000, "preço cheio, sem conferência");
  assert.equal(calls[0].name, "begin_reservation_checkout");
  assert.deepEqual(Object.keys(calls[0].args).sort(), ["p_cpf", "p_email", "p_full_name", "p_idempotency_key", "p_notes", "p_phone", "p_quantity", "p_session_id"]);
  assert.ok(calls.every((call) => call.name !== "preview_coupon"));
});

test("as funções sem cupom não mudaram: corpo idêntico ao publicado e mesmas permissões", async () => {
  const published = source("supabase/migrations/202612080001_reservation_checkout_coupons.sql");
  const body = (name: string) => {
    const start = published.indexOf(`create or replace function public.${name}(`);
    const open = published.indexOf("as $$", start) + "as $$".length;
    return published.slice(open, published.indexOf("$$;", open));
  };
  for (const name of ["reservation_checkout_begin", "begin_reservation_checkout"]) {
    const row = await h.fx.one(`select prosrc from pg_proc where proname = $1`, [name]);
    assert.equal(row.prosrc, body(name), `${name} igual à versão em produção`);
  }
  const migration = source(MIGRATION);
  assert.doesNotMatch(migration, /function public\.(reservation_checkout_begin|begin_reservation_checkout)\(/, "a migration não recria as funções sem cupom");
  assert.doesNotMatch(migration, /\b(alter|drop|truncate|delete)\b|\binsert into public\.(?!reservation_checkout_attempts)|\bupdate public\.(?!reservation_checkout_attempts)/i, "nada destrutivo nem gravação em dados existentes");
});

test("permissões: v2 só para service_role; a interna para ninguém; anon e authenticated sem acesso", async () => {
  const rows = await h.fx.rows(
    `select p.proname,
            has_function_privilege('anon', p.oid, 'execute') as anon,
            has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
            has_function_privilege('service_role', p.oid, 'execute') as service
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname in ('reservation_checkout_begin_checked', 'begin_reservation_checkout_with_coupon_v2', 'begin_reservation_checkout_with_coupon', 'begin_reservation_checkout', 'reservation_checkout_begin', 'create_pre_reservation_with_coupon')
     order by p.proname`,
  );
  assert.deepEqual(rows.map((row) => [row.proname, row.anon, row.authenticated, row.service]), [
    ["begin_reservation_checkout", false, false, true],
    ["begin_reservation_checkout_with_coupon", false, false, true],
    ["begin_reservation_checkout_with_coupon_v2", false, false, true],
    // Defesa em profundidade: a pré-reserva com cupom só roda dentro do checkout conferido.
    ["create_pre_reservation_with_coupon", false, false, false],
    ["reservation_checkout_begin", false, false, false],
    ["reservation_checkout_begin_checked", false, false, false],
  ]);
  // Sem sobrecarga: o PostgREST nunca escolhe entre assinaturas.
  const overloads = await h.fx.rows(`select proname, count(*) as n from pg_proc where proname like '%reservation_checkout%' group by proname having count(*) > 1`);
  assert.deepEqual(overloads, []);
});

test("antes da migration (função v2 ausente): checkout com cupom recusado sem criar nada, nunca pelo preço cheio", async () => {
  const sessionId = await session();
  const target = await coupon();
  const input = await request(sessionId, 1, target.code);
  const missing: CheckoutPorts = {
    ...on,
    rpc: (name, args) => name === "begin_reservation_checkout_with_coupon_v2"
      ? Promise.resolve({ data: null, error: { code: "PGRST202", message: "Could not find the function public.begin_reservation_checkout_with_coupon_v2(...) in the schema cache" } })
      : on.rpc(name, args),
  };
  const answer = refused(await startReservationCheckout(input, missing));
  assert.equal(answer.code, "COUPON_CHECKOUT_UNAVAILABLE");
  assert.equal(await h.count(sessionId), 0);
});

test("evento especial com cupom: confere o total visto e recusa divergência sem efeito", async () => {
  sequence += 1;
  const created = await h.fx.call(
    `public.admin_create_event($1::uuid, $2::uuid, $3, 'Evento Preço', 'x', '{}'::jsonb, null, now() + interval '12 days', 210, 15000, 24)`,
    [ADMIN, h.fx.SUNSET_CONCHA.base_id, `evento-preco-${sequence}`],
  );
  await h.fx.rows(`update public.special_event_settings set publication_enabled = true`);
  await h.fx.rows(`update public.experiences set status = 'PUBLISHED' where id = $1::uuid`, [created.experienceId]);
  await h.fx.rows(`update public.sessions set status = 'OPEN' where id = $1::uuid`, [created.sessionId]);
  const target = await coupon({ percent: 20, scope: "SELECTED", experiences: [created.experienceId] });
  const input = await request(created.sessionId, 2, target.code);
  assert.equal(input.expectedTotalCents, 24_000);
  const links = h.gateway.calls.length;
  const forged = refused(await startReservationCheckout({ ...input, idempotencyKey: crypto.randomUUID(), expectedTotalCents: 23_999 }, on));
  assert.equal(forged.code, "CHECKOUT_PRICE_CHANGED");
  await assertNothing(created.sessionId, target.id, links);
  assert.equal(ready(await startReservationCheckout(input, on)).body.totalCents, 24_000);
});

test("pagamento, reconciliação, expiração e cancelamento seguem pelo valor gravado", async () => {
  const sessionId = await session();
  const target = await coupon();
  const paidInput = await request(sessionId, 2, target.code);
  ready(await startReservationCheckout(paidInput, on));
  const paidRow = await h.reservation(paidInput);
  assert.equal(await h.pay(paidRow), "CONFIRMED", "webhook confirma pelo total gravado (12.600)");
  assert.equal(refused(await startReservationCheckout(paidInput, on)).code, "CHECKOUT_PAID");
  assert.equal(refused(await startReservationCheckout({ ...paidInput, expectedTotalCents: 99 }, on)).code, "CHECKOUT_PAID", "paga: nada a conferir nem a mudar");

  const expiring = await request(sessionId, 1, target.code);
  ready(await startReservationCheckout(expiring, on));
  await h.expire(expiring);
  // Vencida com link emitido: regra de sempre — conferência, nunca link novo nem valor novo.
  assert.equal(refused(await startReservationCheckout(expiring, on)).code, "CHECKOUT_PAYMENT_CHECK");
  // Vencida antes de ter link: encerrada; a chave não cria outra reserva.
  const closing = await request(sessionId, 1, target.code);
  const beforeLink = h.gateway.hold();
  const pending = startReservationCheckout(closing, on);
  await beforeLink.reached;
  await h.expire(closing);
  beforeLink.reject(new PaymentProviderError("recusado", "PROVIDER_UNAVAILABLE"));
  await pending;
  assert.equal(refused(await startReservationCheckout(closing, on)).code, "CHECKOUT_CLOSED");

  const cancelled = await request(sessionId, 1, target.code);
  ready(await startReservationCheckout(cancelled, on));
  await h.fx.rows(`update public.reservations set status = 'CANCELLED' where idempotency_key = $1::uuid`, [cancelled.idempotencyKey]);
  assert.equal(refused(await startReservationCheckout(cancelled, on)).code, "CHECKOUT_CLOSED", "cancelada: encerrada, sem link novo");
  assert.equal(Number((await h.fx.one(`select public.coupon_uses($1::uuid) as n`, [target.id])).n), 1, "só a paga conta para sempre");
});

// ===========================================================================
// 4. Formulário
// ===========================================================================

const applied: CouponFieldState = {
  kind: "APPLIED",
  coupon: { code: "ALMA10", percentOff: 10, minQuantity: 1, quantity: 2, originalUnitPriceCents: 7_000, unitPriceCents: 6_300, originalTotalCents: 14_000, discountCents: 1_400, totalCents: 12_600 },
};
const newer: CouponPreview = { code: "ALMA10", percentOff: 10, minQuantity: 1, quantity: 2, originalUnitPriceCents: 8_000, unitPriceCents: 7_200, originalTotalCents: 16_000, discountCents: 1_600, totalCents: 14_400 };

test("formulário: manda o total mostrado só com cupom aplicado", () => {
  assert.equal(expectedTotalFor(applied, "ALMA10"), 12_600);
  assert.equal(expectedTotalFor(applied, "OUTRO"), null);
  assert.equal(expectedTotalFor(applied, null), null);
  assert.equal(expectedTotalFor({ kind: "IDLE" }, "ALMA10"), null);
  const form = source("components/reservation/reservation-form.tsx");
  assert.match(form, /couponCode: couponChoice\.code, expectedTotalCents: expectedTotalFor\(coupon, couponChoice\.code\)/);
});

test("formulário: valor atualizado sem reserva → nada criado, novo total na tela, envio só com novo clique", () => {
  const payload = { code: "CHECKOUT_PRICE_CHANGED", retry: "SAME_KEY", existing: false, preview: newer, message: PRICE_CHANGED_MESSAGE };
  assert.equal(classifyAttempt(409, payload), "NOT_CREATED");
  assert.equal(classifyAttempt(409, payload, true), "NOT_CREATED", "decidido sob a trava da chave: prova que não há reserva");
  assert.deepEqual(stateAfterPriceChange(applied, payload, 2), { kind: "APPLIED", coupon: newer });
  // Prévia ausente ou de outra quantidade: o cliente aplica o cupom de novo.
  assert.equal(stateAfterPriceChange(applied, { ...payload, preview: null }, 2).kind, "ERROR");
  assert.equal(stateAfterPriceChange(applied, payload, 3).kind, "ERROR");
  const form = source("components/reservation/reservation-form.tsx");
  assert.match(form, /if \(couponField && body\.code === "CHECKOUT_PRICE_CHANGED"\) \{\s*setCoupon\(\(current\) => stateAfterPriceChange\(current, body, quantity\)\);/);
});

test("formulário: reserva existente com outro valor → trava, mostra o valor gravado e só confirma com a mesma chave", () => {
  const payload = { code: "CHECKOUT_PRICE_CHANGED", retry: "SAME_KEY", existing: true, preview: applied.kind === "APPLIED" ? applied.coupon : null, message: PRICE_CHANGED_MESSAGE };
  assert.equal(classifyAttempt(409, payload), "REPRICED");
  assert.equal(classifyAttempt(409, { ...payload, preview: null }), "UNCERTAIN", "sem o valor gravado, nada de chave nova");
  assert.equal(classifyAttempt(409, { ...payload, existing: undefined }), "REPRICED", "na dúvida, mantém a chave");
  const stored = { key: crypto.randomUUID(), couponCode: "ALMA10", quantity: 2, expiresAt: Date.now() + 60_000 };
  assert.equal(storedAfterOutcome("REPRICED", stored), stored, "a tentativa continua guardada");
  const form = source("components/reservation/reservation-form.tsx");
  assert.match(form, /lastPayload\.current = \{ \.\.\.lastPayload\.current, expectedTotalCents: body\.preview\.totalCents \};/);
  assert.match(form, /setAttemptState\("CONFIRM"\);/);
  assert.match(form, /const retrying = \(attemptState === "UNCERTAIN" \|\| attemptState === "CONFIRM"\) && lastPayload\.current !== null;/);
  assert.match(form, /attemptState === "CONFIRM" \? "Confirmar novo valor"/);
  // O aviso de valor é informativo, não erro.
  assert.match(form, /attemptState === "IDLE" && !priceNotice \? "mt-5 rounded-2xl bg-red-50/);
  // O resumo mostra o unitário confirmado pelo servidor.
  assert.match(source("components/reservation/reservation-summary.tsx"), /formatPrice\(coupon\?\.originalUnitPriceCents \?\? session\.priceCents\)\} por pessoa/);
});

test("preflight, postcheck, migration repetida e rollback: nada gravado muda; a reserva de antes segue retomável", async () => {
  const other = await fullDatabase({ until: "202612080001_reservation_checkout_coupons.sql" });
  const ofx = await rescheduleFixtures(async (sql, params = []) => (await other.query(sql, params)).rows as Row[]);
  const turma = await ofx.makeSession(ofx.IMERSAO.id, { price: 7_000, capacity: 10 });
  await other.query(`update public.coupon_settings set min_charge_cents = 100`);
  const created = await ofx.call(`public.admin_create_coupon($1::uuid, 'ANTES-31', 10, 1, null, null, null, 'ALL_REGULAR', '{}'::uuid[], 'ACTIVE', null)`, [ADMIN]);
  assert.ok(created.id);
  const args = [turma, "Antes Da Migration", "70000000131", "+5561900000131", "antes31@teste.local", 2, "", "00000000-0000-4000-8000-000000003131", "ANTES-31"];
  const call = (fn: string) => ofx.call(`public.${fn}($1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid, $9)`, args);
  const legacy = await call("begin_reservation_checkout_with_coupon");
  assert.equal(legacy.state, "START");
  await ofx.call(`public.begin_reservation_checkout($1::uuid, 'Sem Cupom', '70000000132', '+5561900000132', 'sem32@teste.local', 1, '', gen_random_uuid())`, [turma]);

  const check = async (sql: string) => new Map((await other.query<Row>(sql)).rows.map((row) => [row.check_name, row]));
  const PRE = source("supabase/diagnostics/reservation_checkout_expected_total_preflight.sql");
  const POST = source("supabase/diagnostics/reservation_checkout_expected_total_postcheck.sql");
  const ROLLBACK = source("supabase/rollback/202612090001_reservation_checkout_expected_total.rollback.sql");
  const NAME = "202612090001_reservation_checkout_expected_total.sql";
  for (const sql of [PRE, POST]) assert.doesNotMatch(sql.replace(/--[^\n]*/g, ""), /\b(insert|update|delete|alter|drop|create|grant|revoke|truncate)\b/i);

  const before = await check(PRE);
  assert.equal(before.get("RESERVATION_CHECKOUT_EXPECTED_TOTAL_PREFLIGHT_OK")?.status, "OK", JSON.stringify([...before.values()]));
  assert.equal((await check(POST)).get("RESERVATION_CHECKOUT_EXPECTED_TOTAL_POSTCHECK_OK")?.status, "FALHOU");

  await applyMigration(other, NAME);
  await applyMigration(other, NAME);
  const after = await check(POST);
  assert.equal(after.get("RESERVATION_CHECKOUT_EXPECTED_TOTAL_POSTCHECK_OK")?.status, "OK", JSON.stringify([...after.values()]));
  for (const key of ["ASSINATURA_DAS_OUTRAS_FUNCOES", "IMPRESSAO_DAS_RESERVAS", "IMPRESSAO_DAS_TENTATIVAS", "IMPRESSAO_DOS_CUPONS", "IMPRESSAO_DOS_USOS", "CUPONS_E_USOS"]) {
    assert.equal(after.get(key)?.result, before.get(key)?.result, key);
  }
  assert.equal(before.get("PRE_RESERVA_COM_CUPOM_CHAMAVEL_PELO_SERVIDOR")?.result, "true");
  assert.equal(after.get("PRE_RESERVA_COM_CUPOM_SO_PELO_CHECKOUT")?.status, "OK");
  assert.equal((await check(PRE)).get("FUNCOES_ESPERADAS")?.status, "FALHOU");
  assert.equal((await check(PRE)).get("FUNCOES_NOVAS_AINDA_AUSENTES")?.status, "ATENCAO");
  // A reserva criada antes continua retomável pela assinatura antiga (código publicado hoje) e pela v2 sem valor.
  assert.equal((await call("begin_reservation_checkout_with_coupon")).state, "IN_PROGRESS");
  assert.equal((await ofx.call(`public.begin_reservation_checkout_with_coupon_v2($1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid, $9, null)`, args)).state, "IN_PROGRESS");

  await other.exec(ROLLBACK);
  await other.exec(ROLLBACK);
  const back = await check(PRE);
  assert.equal(back.get("RESERVATION_CHECKOUT_EXPECTED_TOTAL_PREFLIGHT_OK")?.status, "OK", JSON.stringify([...back.values()]));
  assert.equal(back.get("FUNCOES_NOVAS_AINDA_AUSENTES")?.status, "OK");
  for (const key of ["ASSINATURA_DAS_OUTRAS_FUNCOES", "IMPRESSAO_DAS_RESERVAS", "IMPRESSAO_DOS_USOS", "PRE_RESERVA_COM_CUPOM_CHAMAVEL_PELO_SERVIDOR"]) {
    assert.equal(back.get(key)?.result, before.get(key)?.result, key);
  }
  await applyMigration(other, NAME);
  assert.equal((await check(POST)).get("RESERVATION_CHECKOUT_EXPECTED_TOTAL_POSTCHECK_OK")?.status, "OK");
  await other.close();
});
