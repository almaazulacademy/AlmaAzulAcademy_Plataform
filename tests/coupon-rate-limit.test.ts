/**
 * Cupons — limite de tentativas (`202612100001_coupon_attempt_throttle.sql`),
 * PGlite com todas as migrations, proteção do link ligada.
 *
 * O fluxo do servidor é o da rota `POST /api/reservations`: `guardCouponCheckout`
 * → `startReservationCheckout` → `settleCouponAttempt(rejectionCounts(...))`, e o
 * da prévia: `previewCoupon` → `preview_coupon_limited`. Um teste de fonte
 * confere que a rota faz exatamente isso. A concorrência real fica em
 * coupon-rate-limit-concurrency.test.ts (Postgres, CI).
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { classifyAttempt, stateAfterCheckoutRefusal, stateFromPreview, type CouponFieldState } from "../lib/coupons/form-state.ts";
import { previewCoupon } from "../lib/coupons/public-preview.ts";
import { COUPON_RATE_LIMIT, couponClientIdentifier, guardCouponCheckout, rateLimitedMessage, rejectionCounts, settleCouponAttempt } from "../lib/coupons/rate-limit.ts";
import { PaymentProviderError } from "../lib/payments/payment-provider.ts";
import { startReservationCheckout, type CheckoutOutcome, type CheckoutPorts, type ReservationRequest } from "../lib/reservations/checkout.ts";
import { checkoutHarness } from "./support/checkout-harness.ts";
import { formExpected } from "./support/form-expected.ts";
import { applyMigration, fullDatabase } from "./support/full-database.ts";
import { ADMIN, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const MIGRATION = "202612100001_coupon_attempt_throttle.sql";

const h = await checkoutHarness();
const on: CheckoutPorts = { ...h.ports, linkProtection: true };
const rpc = (name: string, args: Record<string, unknown>) => h.admin.client.rpc(name, args);
const withExpected = formExpected(rpc);
await h.fx.rows(`update public.coupon_settings set min_charge_cents = 100`);

let sequence = 0;
async function coupon(options: { percent?: number; minQuantity?: number; maxUses?: number | null; status?: string } = {}) {
  sequence += 1;
  const code = `LIMITE-${sequence}`;
  const created = await h.fx.call(
    `public.admin_create_coupon($1::uuid, $2, $3, $4, null, null, $5, 'ALL_REGULAR', '{}'::uuid[], $6, null)`,
    [ADMIN, code, options.percent ?? 10, options.minQuantity ?? 1, options.maxUses ?? null, options.status ?? "ACTIVE"],
  );
  return { id: created.id as string, code };
}
const session = (price = 7_000, capacity = 60) => h.fx.makeSession(h.fx.IMERSAO.id, { price, capacity });

let origins = 0;
/** Uma origem nova (IPv4 de documentação), como `couponClientIdentifier` devolveria. */
const origin = () => { origins += 1; return `198.51.${Math.floor(origins / 250)}.${(origins % 250) + 1}`; };

const BUCKET_SQL = `'client:' || encode(extensions.hmac(convert_to('coupon-client:' || lower($1), 'UTF8'), (select secret from public.coupon_attempt_throttle_secret), 'sha256'), 'hex')`;
async function counters(client: string) {
  const row = (await h.fx.rows(`select requests, rejections from public.coupon_attempt_throttle where bucket = ${BUCKET_SQL}`, [client]))[0];
  return row ? { requests: Number(row.requests), rejections: Number(row.rejections) } : null;
}

const previewAs = (client: string | null, sessionId: string, code: string, quantity = 1) => previewCoupon({ sessionId, quantity, couponCode: code }, true, rpc, client);

const hasReservation = async (key: string) => Number((await h.fx.one(`select count(*) as n from public.reservations where idempotency_key = $1::uuid`, [key])).n) > 0;

/** O fluxo da rota para um pedido de reserva. */
async function reserveAs(client: string | null, input: ReservationRequest, ports: CheckoutPorts = on, options: { keyHasReservation?: () => Promise<boolean | null>; rpcPort?: typeof rpc } = {}) {
  const port = options.rpcPort ?? rpc;
  const guard = await guardCouponCheckout({
    couponCode: input.couponCode ?? null,
    keyHasReservation: options.keyHasReservation ?? (() => hasReservation(input.idempotencyKey)),
    rpc: port,
    client,
  });
  if (guard.kind === "RESPOND") return { guard, outcome: null as CheckoutOutcome | null };
  let rejected = false;
  try {
    const outcome = await startReservationCheckout(input, ports);
    rejected = outcome.kind === "REFUSED" && rejectionCounts(outcome.couponReason);
    return { guard, outcome };
  } finally {
    if (guard.ticket) await settleCouponAttempt(port, guard.ticket, rejected);
  }
}
async function couponRequest(sessionId: string, code: string, quantity = 1, expected?: number | null): Promise<ReservationRequest> {
  const base = { ...(await h.request({ sessionId, quantity })), couponCode: code };
  return expected === undefined ? withExpected(base) : { ...base, expectedTotalCents: expected };
}
function ready(outcome: CheckoutOutcome | null) {
  assert.equal(outcome?.kind, "READY", JSON.stringify(outcome));
  if (outcome?.kind !== "READY") throw new Error();
  return outcome;
}
function limited(result: { guard: Awaited<ReturnType<typeof guardCouponCheckout>> }) {
  assert.equal(result.guard.kind, "RESPOND", JSON.stringify(result.guard));
  if (result.guard.kind !== "RESPOND") throw new Error();
  return result.guard;
}
/** Esgota as recusas de uma origem pela prévia. */
async function exhaust(client: string, sessionId: string) {
  for (let index = 0; index < COUPON_RATE_LIMIT.rejections; index += 1) {
    assert.equal((await previewAs(client, sessionId, `NADA-${index}`)).status, 422);
  }
  assert.equal((await previewAs(client, sessionId, "NADA-X")).status, 429);
}

// ===========================================================================
// 1. Funcionamento
// ===========================================================================

test("prévia: cupom válido conta só o pedido; inválido conta pedido e recusa", async () => {
  const sessionId = await session();
  const target = await coupon();
  const client = origin();
  assert.equal((await previewAs(client, sessionId, target.code)).status, 200);
  assert.deepEqual(await counters(client), { requests: 1, rejections: 0 });
  assert.equal((await previewAs(client, sessionId, "NAO-EXISTE")).status, 422);
  assert.deepEqual(await counters(client), { requests: 2, rejections: 1 });
  // Revalidação legítima (mudou a quantidade): mesma conta de pedido, nenhuma recusa.
  assert.equal((await previewAs(client, sessionId, target.code, 3)).status, 200);
  assert.deepEqual(await counters(client), { requests: 3, rejections: 1 });
});

test("recusas que contam: inexistente, inativo, vencido, ainda não válido, esgotado e não elegível", async () => {
  const sessionId = await session();
  const inactive = await coupon({ status: "INACTIVE" });
  const exhausted = await coupon({ maxUses: 1 });
  ready((await reserveAs(origin(), await couponRequest(sessionId, exhausted.code))).outcome);
  const expired = await coupon();
  await h.fx.rows(`update public.coupons set valid_until = public.coupon_today() - 1 where id = $1::uuid`, [expired.id]);
  const future = await coupon();
  await h.fx.rows(`update public.coupons set valid_from = public.coupon_today() + 5 where id = $1::uuid`, [future.id]);
  const other = await coupon();
  await h.fx.rows(`update public.coupons set scope = 'SELECTED' where id = $1::uuid`, [other.id]);
  const client = origin();
  for (const code of ["NAO-EXISTE", inactive.code, expired.code, future.code, exhausted.code, other.code]) {
    const result = await previewAs(client, sessionId, code);
    assert.equal(result.status, 422, `${code}: ${JSON.stringify(result.body)}`);
  }
  assert.deepEqual(await counters(client), { requests: 6, rejections: 6 });
  for (const reason of ["COUPON_NOT_FOUND", "COUPON_INACTIVE", "COUPON_EXPIRED", "COUPON_NOT_STARTED", "COUPON_EXHAUSTED", "COUPON_NOT_ELIGIBLE"]) assert.ok(rejectionCounts(reason), reason);
});

test("não contam como recusa: mínimo de participantes, mínimo de cobrança, turma fechada, formato impossível e falha", async () => {
  const sessionId = await session();
  const pair = await coupon({ minQuantity: 2 });
  const client = origin();
  assert.equal((await previewAs(client, sessionId, pair.code, 1)).status, 422, "mínimo de participantes");
  const single = await coupon();
  const cheap = await session(100);
  const below = await previewAs(client, cheap, single.code, 1);
  assert.equal(below.status, 422, "abaixo do mínimo de cobrança (R$ 0,90)");
  assert.equal(below.log?.reason, "COUPON_BELOW_MIN_CHARGE");
  const closed = await session();
  await h.fx.rows(`update public.sessions set status = 'CLOSED' where id = $1::uuid`, [closed]);
  assert.equal((await previewAs(client, closed, pair.code, 2)).status, 422, "turma fechada");
  assert.deepEqual(await counters(client), { requests: 3, rejections: 0 });
  // Formato impossível nem chega ao banco.
  assert.equal((await previewAs(client, sessionId, "a")).status, 422);
  assert.deepEqual(await counters(client), { requests: 3, rejections: 0 });
  for (const reason of ["COUPON_MIN_QUANTITY", "COUPON_BELOW_MIN_CHARGE", "COUPON_UNAVAILABLE", "SESSION_UNAVAILABLE", null, undefined]) assert.equal(rejectionCounts(reason), false, String(reason));
});

test("10 códigos recusados: a 11ª tentativa recebe 429 com Retry-After, mesmo com código válido", async () => {
  const sessionId = await session();
  const target = await coupon();
  const client = origin();
  await exhaust(client, sessionId);
  const blocked = await previewAs(client, sessionId, target.code);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.ok, false);
  if (blocked.body.ok) throw new Error();
  assert.equal(blocked.body.reason, "RATE_LIMITED");
  assert.ok(blocked.retryAfterSeconds && blocked.retryAfterSeconds > 0 && blocked.retryAfterSeconds <= 900, String(blocked.retryAfterSeconds));
  assert.equal(blocked.body.retryAfterSeconds, blocked.retryAfterSeconds);
  assert.match(blocked.body.message, /^Muitas tentativas de cupom\. Aguarde alguns minutos ou continue sua reserva sem desconto\. Tente de novo em cerca de \d+ minutos?\.$/);
  assert.deepEqual(blocked.log, { event: "PREVIEW_RATE_LIMITED", reason: "REJECTIONS" });
  assert.equal((await counters(client))?.rejections, 10, "bloqueado não conta recusa nova");
  // No checkout: 429, o mesmo tempo, nada criado.
  const input = await couponRequest(sessionId, target.code);
  const refusal = limited(await reserveAs(client, input));
  assert.equal(refusal.status, 429);
  assert.equal(refusal.headers["Retry-After"], String(refusal.body.retryAfterSeconds));
  assert.equal(refusal.body.code, "COUPON_RATE_LIMITED");
  assert.equal(await hasReservation(input.idempotencyKey), false);
  assert.equal(rateLimitedMessage(61), "Muitas tentativas de cupom. Aguarde alguns minutos ou continue sua reserva sem desconto. Tente de novo em cerca de 2 minutos.");
  assert.equal(rateLimitedMessage(30), "Muitas tentativas de cupom. Aguarde alguns minutos ou continue sua reserva sem desconto. Tente de novo em cerca de 1 minuto.");
});

test("60 pedidos na janela: o 61º recebe 429, mesmo com código válido e sem nenhuma recusa", async () => {
  const sessionId = await session();
  const target = await coupon();
  const client = origin();
  for (let index = 0; index < COUPON_RATE_LIMIT.requests; index += 1) {
    assert.equal((await previewAs(client, sessionId, target.code, (index % 5) + 1)).status, 200, String(index));
  }
  const blocked = await previewAs(client, sessionId, target.code);
  assert.equal(blocked.status, 429);
  assert.deepEqual(blocked.log, { event: "PREVIEW_RATE_LIMITED", reason: "REQUESTS" });
  assert.equal(limited(await reserveAs(client, await couponRequest(sessionId, target.code))).status, 429);
  assert.equal((await counters(client))?.rejections, 0);
});

test("janela de 15 minutos: vencida, os contadores recomeçam", async () => {
  const sessionId = await session();
  const target = await coupon();
  const client = origin();
  await exhaust(client, sessionId);
  await h.fx.rows(`update public.coupon_attempt_throttle set window_started_at = now() - interval '14 minutes' where bucket = ${BUCKET_SQL}`, [client]);
  assert.equal((await previewAs(client, sessionId, target.code)).status, 429, "ainda dentro da janela");
  await h.fx.rows(`update public.coupon_attempt_throttle set window_started_at = now() - interval '15 minutes 1 second' where bucket = ${BUCKET_SQL}`, [client]);
  assert.equal((await previewAs(client, sessionId, target.code)).status, 200);
  assert.deepEqual(await counters(client), { requests: 1, rejections: 0 });
});

test("remover o cupom depois do 429: a reserva sem desconto segue, sem tocar no limite", async () => {
  const sessionId = await session();
  const client = origin();
  await exhaust(client, sessionId);
  const before = await counters(client);
  h.admin.reset();
  const plain = await h.request({ sessionId, quantity: 2 });
  const result = await reserveAs(client, plain);
  assert.equal(result.guard.kind, "PROCEED");
  assert.equal(ready(result.outcome).body.totalCents, 14_000);
  assert.ok(!h.admin.calls.rpc.some((name) => name.startsWith("coupon_attempt") || name === "preview_coupon_limited"), JSON.stringify(h.admin.calls.rpc));
  assert.deepEqual(await counters(client), before);
});

test("limite indisponível: prévia e checkout com cupom recusam (503) sem criar nada; sem cupom segue", async () => {
  const sessionId = await session();
  const target = await coupon();
  const client = origin();
  // Banco do limite fora.
  h.admin.failRpc("preview_coupon_limited", { code: "08006", message: "connection to 10.0.0.9 failed" });
  const preview = await previewAs(client, sessionId, target.code);
  assert.equal(preview.status, 503);
  assert.match(JSON.stringify(preview.body), /continue sua reserva sem desconto/);
  assert.deepEqual(preview.log, { event: "PREVIEW_UNAVAILABLE", cause: "DATABASE_08006" });
  h.admin.failRpc("coupon_attempt_begin", { code: "08006", message: "x" });
  const input = await couponRequest(sessionId, target.code);
  const refusal = limited(await reserveAs(client, input));
  assert.deepEqual([refusal.status, refusal.body.code], [503, "COUPON_RATE_LIMIT_UNAVAILABLE"]);
  assert.equal(await hasReservation(input.idempotencyKey), false);
  // Função ausente (migration não aplicada): igual, nunca sem proteção.
  h.admin.failRpc("preview_coupon_limited", { code: "PGRST202", message: "Could not find the function" });
  assert.equal((await previewAs(client, sessionId, target.code)).status, 503);
  // Sem endereço confiável na Vercel: nem consulta o banco.
  h.admin.reset();
  assert.equal((await previewAs(null, sessionId, target.code)).status, 503);
  assert.equal(limited(await reserveAs(null, await couponRequest(sessionId, target.code))).status, 503);
  assert.ok(!h.admin.calls.rpc.some((name) => name === "coupon_attempt_begin" || name === "preview_coupon_limited"));
  // Sem cupom, nada disso importa.
  ready((await reserveAs(null, await h.request({ sessionId }))).outcome);
  h.admin.clearFailures();
});

// ===========================================================================
// 2. Segurança
// ===========================================================================

test("alternar entre prévia e checkout não zera nada: o balde é o mesmo", async () => {
  const sessionId = await session();
  const target = await coupon();
  const client = origin();
  for (let index = 0; index < 5; index += 1) assert.equal((await previewAs(client, sessionId, `TROCA-P${index}`)).status, 422);
  for (let index = 0; index < 5; index += 1) {
    const result = await reserveAs(client, await couponRequest(sessionId, `TROCA-C${index}`, 1, 6_300));
    assert.equal(result.outcome?.kind, "REFUSED", JSON.stringify(result));
  }
  assert.deepEqual(await counters(client), { requests: 10, rejections: 10 });
  assert.equal((await previewAs(client, sessionId, target.code)).status, 429);
  assert.equal(limited(await reserveAs(client, await couponRequest(sessionId, target.code))).status, 429);
});

test("checkout: código válido devolve a recusa presumida; recusado fica contado; preço mudado (A3) não conta", async () => {
  const sessionId = await session();
  const target = await coupon();
  const client = origin();
  ready((await reserveAs(client, await couponRequest(sessionId, target.code))).outcome);
  assert.deepEqual(await counters(client), { requests: 1, rejections: 0 });
  const missing = await reserveAs(client, await couponRequest(sessionId, "NAO-HA", 1, 6_300));
  assert.equal(missing.outcome?.kind === "REFUSED" && missing.outcome.couponReason, "COUPON_NOT_FOUND");
  assert.deepEqual(await counters(client), { requests: 2, rejections: 1 });
  // A3: o preço mudou entre a prévia e o envio — nada criado, e não é código errado.
  const seen = await couponRequest(sessionId, target.code);
  await h.fx.rows(`update public.sessions set price_cents = 8_000 where id = $1::uuid`, [sessionId]);
  const repriced = await reserveAs(client, seen);
  assert.equal(repriced.outcome?.kind === "REFUSED" && repriced.outcome.code, "CHECKOUT_PRICE_CHANGED");
  assert.deepEqual(await counters(client), { requests: 3, rejections: 1 });
  // Falha do gateway: não é código errado.
  h.gateway.failNext(new PaymentProviderError("fora", "PROVIDER_UNAVAILABLE"));
  await reserveAs(client, await couponRequest(sessionId, target.code));
  assert.deepEqual(await counters(client), { requests: 4, rejections: 1 });
});

test("cabeçalhos de IP: só os gravados pela Vercel, e só na Vercel", () => {
  const headers = (values: Record<string, string>) => new Headers(values);
  const vercel = { VERCEL: "1" };
  assert.equal(couponClientIdentifier(headers({ "x-vercel-forwarded-for": "203.0.113.7", "x-forwarded-for": "1.1.1.1" }), vercel), "203.0.113.7");
  assert.equal(couponClientIdentifier(headers({ "x-real-ip": "203.0.113.8" }), vercel), "203.0.113.8");
  // Lixo ou só cabeçalhos que a Vercel não grava: sem origem → limite indisponível, nunca um balde comum.
  assert.equal(couponClientIdentifier(headers({ "x-forwarded-for": "203.0.113.9", "cf-connecting-ip": "203.0.113.9" }), vercel), null);
  assert.equal(couponClientIdentifier(headers({ "x-vercel-forwarded-for": "não-é-ip" }), vercel), null);
  // Fora da Vercel (dev, homologação local), os cabeçalhos são do cliente: nem lidos.
  assert.equal(couponClientIdentifier(headers({ "x-vercel-forwarded-for": "203.0.113.7" }), { NODE_ENV: "development" }), "local");
  // Produção fora da Vercel: sem balde comum, a não ser que a homologação local peça.
  assert.equal(couponClientIdentifier(headers({ "x-vercel-forwarded-for": "203.0.113.7" }), { NODE_ENV: "production" }), null);
  assert.equal(couponClientIdentifier(headers({}), { NODE_ENV: "production", COUPON_RATE_LIMIT_LOCAL_BUCKET: "1" }), "local");
  assert.equal(couponClientIdentifier(headers({}), { VERCEL: "1", COUPON_RATE_LIMIT_LOCAL_BUCKET: "1" }), null, "na Vercel o pedido local é ignorado");
  assert.match(source("scripts/homologation/coupons-local.ts"), /COUPON_RATE_LIMIT_LOCAL_BUCKET: "1"/);
});

test("IPv6: o mesmo /64 é um balde só; outro /64 é outro balde", async () => {
  const sessionId = await session();
  const vercel = { VERCEL: "1" };
  const a = couponClientIdentifier(new Headers({ "x-vercel-forwarded-for": "2001:db8:aa:1::1" }), vercel);
  const b = couponClientIdentifier(new Headers({ "x-vercel-forwarded-for": "2001:db8:aa:1:ffff:1:2:3" }), vercel);
  const other = couponClientIdentifier(new Headers({ "x-vercel-forwarded-for": "2001:db8:aa:2::1" }), vercel);
  assert.equal(a, b);
  assert.notEqual(a, other);
  for (let index = 0; index < 5; index += 1) await previewAs(a, sessionId, `V6-A${index}`);
  for (let index = 0; index < 5; index += 1) await previewAs(b, sessionId, `V6-B${index}`);
  assert.equal((await previewAs(b, sessionId, "V6-C")).status, 429, "trocar de endereço no mesmo /64 não rende tentativas");
  assert.equal((await previewAs(other, sessionId, "V6-D")).status, 422);
});

test("nenhum IP bruto gravado: só HMAC no balde, e o segredo fechado", async () => {
  const sessionId = await session();
  await previewAs("203.0.113.77", sessionId, "QUALQUER-1");
  const dump = JSON.stringify(await h.fx.rows(`select * from public.coupon_attempt_throttle`));
  assert.doesNotMatch(dump, /203\.0\.113\.77/);
  for (const row of await h.fx.rows(`select bucket from public.coupon_attempt_throttle`)) assert.match(String(row.bucket), /^client:[0-9a-f]{64}$/);
  await assert.rejects(h.fx.rows(`insert into public.coupon_attempt_throttle (bucket, requests) values ('client:203.0.113.77', 1)`), /coupon_attempt_throttle_bucket_format/);
  const secret = await h.fx.one(`select count(*) as n, min(octet_length(secret)) as bytes from public.coupon_attempt_throttle_secret`);
  assert.deepEqual([Number(secret.n), Number(secret.bytes)], [1, 32]);
});

test("permissões: só o servidor chama; a interna e as tabelas, ninguém", async () => {
  const functions = await h.fx.rows(
    `select p.oid::regprocedure::text as sig, has_function_privilege('anon', p.oid, 'execute') a, has_function_privilege('authenticated', p.oid, 'execute') b, has_function_privilege('service_role', p.oid, 'execute') s
       from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('coupon_attempt_take', 'preview_coupon_limited', 'coupon_attempt_begin', 'coupon_attempt_settle') order by 1`,
  );
  assert.deepEqual(functions.map((row) => [row.sig, row.a, row.b, row.s]), [
    ["coupon_attempt_begin(text)", false, false, true],
    ["coupon_attempt_settle(text,timestamp with time zone,boolean)", false, false, true],
    ["coupon_attempt_take(text,boolean)", false, false, false],
    ["preview_coupon_limited(text,uuid,integer,text)", false, false, true],
  ]);
  const tables = await h.fx.rows(
    `select c.relname, c.relrowsecurity rls, bool_or(has_table_privilege(r.role, c.oid, 'select') or has_table_privilege(r.role, c.oid, 'insert') or has_table_privilege(r.role, c.oid, 'update') or has_table_privilege(r.role, c.oid, 'delete')) open
       from pg_class c cross join (values ('anon'), ('authenticated'), ('service_role')) r(role)
      where c.relnamespace = 'public'::regnamespace and c.relname in ('coupon_attempt_throttle', 'coupon_attempt_throttle_secret') group by 1, 2 order by 1`,
  );
  assert.deepEqual(tables.map((row) => [row.relname, row.rls, row.open]), [["coupon_attempt_throttle", true, false], ["coupon_attempt_throttle_secret", true, false]]);
  // Bilhete forjado não passa.
  const forged = await rpc("coupon_attempt_settle", { p_bucket: "client:203.0.113.1", p_window_started_at: new Date().toISOString(), p_rejected: false });
  assert.match(String(forged.error?.message), /COUPON_THROTTLE_INVALID_TICKET/);
  // A prévia pública usa só a versão com limite.
  assert.match(source("lib/coupons/public-preview.ts"), /rpc\("preview_coupon_limited"/);
  assert.doesNotMatch(source("lib/coupons/public-preview.ts"), /rpc\("preview_coupon"/);
});

test("redes compartilhadas e nenhum bloqueio global: uma origem bloqueada não afeta as outras", async () => {
  const sessionId = await session();
  const target = await coupon();
  const blocked = origin();
  await exhaust(blocked, sessionId);
  for (let index = 0; index < 5; index += 1) assert.equal((await previewAs(origin(), sessionId, target.code)).status, 200);
  ready((await reserveAs(origin(), await couponRequest(sessionId, target.code))).outcome);
  // Sem origem conhecida: recusa só aquele pedido (503), nunca um balde comum a todos.
  assert.equal((await previewAs(null, sessionId, target.code)).status, 503);
  assert.equal((await previewAs(origin(), sessionId, target.code)).status, 200);
  const shared = await h.fx.rows(`select bucket from public.coupon_attempt_throttle where bucket !~ '^client:[0-9a-f]{64}$'`);
  assert.deepEqual(shared, []);
});

// ===========================================================================
// 3. Retomada, A3 e A4
// ===========================================================================

test("depois do limite, a mesma chave retoma a reserva: mesmo link, sem contar, sem duplicar", async () => {
  const sessionId = await session();
  const target = await coupon();
  const client = origin();
  const input = await couponRequest(sessionId, target.code, 2);
  const first = ready((await reserveAs(client, input)).outcome);
  await exhaust(client, sessionId);
  const before = await counters(client);
  h.admin.reset();
  const again = await reserveAs(client, input);
  assert.equal(again.guard.kind, "PROCEED");
  assert.deepEqual([ready(again.outcome).body.checkoutUrl, ready(again.outcome).body.totalCents], [first.body.checkoutUrl, 12_600]);
  assert.ok(!h.admin.calls.rpc.includes("coupon_attempt_begin"), "retomada não passa pelo limite");
  assert.deepEqual(await counters(client), before);
  assert.equal(await h.count(sessionId), 1);
});

test("tentativa incerta (tempo esgotado) e depois o limite: a mesma chave conclui a mesma reserva", async () => {
  const sessionId = await session();
  const target = await coupon();
  const client = origin();
  const input = await couponRequest(sessionId, target.code, 2);
  h.gateway.failNext(new PaymentProviderError("tempo", "PROVIDER_TIMEOUT"));
  const first = await reserveAs(client, input);
  assert.equal(first.outcome?.kind, "REFUSED");
  if (first.outcome?.kind !== "REFUSED") throw new Error();
  assert.equal(classifyAttempt(first.outcome.status, { code: first.outcome.code, retry: first.outcome.retry }), "UNCERTAIN");
  assert.deepEqual(await counters(client), { requests: 1, rejections: 0 }, "incerto não é código errado");
  await exhaust(client, sessionId);
  const resumed = ready((await reserveAs(client, input)).outcome);
  assert.equal(resumed.body.totalCents, 12_600);
  assert.equal(await h.count(sessionId), 1);
});

test("chave existente com outro código não serve para testar códigos: MISMATCH, nada avaliado nem contado", async () => {
  const sessionId = await session();
  const target = await coupon();
  const client = origin();
  const input = await couponRequest(sessionId, target.code, 2);
  ready((await reserveAs(client, input)).outcome);
  for (const code of ["SONDA-1", "SONDA-2", "SONDA-3"]) {
    const probe = await reserveAs(client, { ...input, couponCode: code, expectedTotalCents: 12_600 });
    assert.equal(probe.guard.kind, "PROCEED");
    assert.equal(probe.outcome?.kind, "REFUSED");
    if (probe.outcome?.kind !== "REFUSED") throw new Error();
    assert.equal(probe.outcome.couponReason, undefined, "nenhum motivo sobre o código sondado");
    assert.equal(probe.outcome.retry, "NEW_KEY");
  }
  assert.deepEqual(await counters(client), { requests: 1, rejections: 0 });
});

test("reserva paga, link disponível, vencida e cancelada: retomadas respondem como sempre, com a origem bloqueada", async () => {
  const sessionId = await session();
  const target = await coupon();
  const client = origin();
  const paid = await couponRequest(sessionId, target.code, 2);
  ready((await reserveAs(client, paid)).outcome);
  assert.equal(await h.pay(await h.reservation(paid)), "CONFIRMED", "webhook confirma com a origem bloqueada depois");
  const open = await couponRequest(sessionId, target.code, 1);
  const link = ready((await reserveAs(client, open)).outcome);
  const expiring = await couponRequest(sessionId, target.code, 1);
  ready((await reserveAs(client, expiring)).outcome);
  const cancelled = await couponRequest(sessionId, target.code, 1);
  ready((await reserveAs(client, cancelled)).outcome);
  await exhaust(client, sessionId);
  const code = (result: Awaited<ReturnType<typeof reserveAs>>) => result.outcome?.kind === "REFUSED" ? result.outcome.code : result.outcome?.kind;
  assert.equal(code(await reserveAs(client, paid)), "CHECKOUT_PAID");
  assert.equal(ready((await reserveAs(client, open)).outcome).body.checkoutUrl, link.body.checkoutUrl);
  await h.expire(expiring);
  assert.equal(code(await reserveAs(client, expiring)), "CHECKOUT_PAYMENT_CHECK");
  await h.fx.rows(`update public.reservations set status = 'CANCELLED' where idempotency_key = $1::uuid`, [cancelled.idempotencyKey]);
  assert.equal(code(await reserveAs(client, cancelled)), "CHECKOUT_CLOSED");
  assert.equal(await h.count(sessionId), 4, "nenhuma reserva nova");
});

test("cupons desligados depois de criar a reserva: a retomada segue (a rota já sabe que a chave existe)", async () => {
  const sessionId = await session();
  const target = await coupon();
  const client = origin();
  const input = await couponRequest(sessionId, target.code, 1);
  const first = ready((await reserveAs(client, input)).outcome);
  await exhaust(client, sessionId);
  h.admin.reset();
  const resumed = await reserveAs(client, input, on, { keyHasReservation: async () => true });
  assert.equal(ready(resumed.outcome).body.checkoutUrl, first.body.checkoutUrl);
  assert.ok(!h.admin.calls.rpc.includes("coupon_attempt_begin"));
  // Sem conseguir ler a chave: 503 SAME_KEY, nada decidido às cegas.
  const unknown = limited(await reserveAs(client, await couponRequest(sessionId, target.code), on, { keyHasReservation: async () => null }));
  assert.deepEqual([unknown.status, unknown.body.retry], [503, "SAME_KEY"]);
});

test("o limite não toca pagamento, webhook, reconciliação, expiração nem cancelamento", () => {
  const migrations = readdirSync(new URL("../supabase/migrations/", import.meta.url)).filter((file) => file.endsWith(".sql") && file !== MIGRATION);
  for (const file of migrations) assert.doesNotMatch(source(`supabase/migrations/${file}`), /coupon_attempt/, file);
  const sql = source(`supabase/migrations/${MIGRATION}`).replace(/--[^\n]*/g, "");
  assert.doesNotMatch(sql, /\balter table (?!public\.coupon_attempt_throttle)|\b(drop |truncate)\b/i, "só as tabelas novas");
  assert.doesNotMatch(sql, /(insert into|update|delete from) public\.(?!coupon_attempt_throttle)/i, "só as tabelas novas são escritas");
  assert.doesNotMatch(sql, /create or replace function public\.(?!coupon_attempt_take|preview_coupon_limited|coupon_attempt_begin|coupon_attempt_settle)\w+/i, "nenhuma função existente muda");
  for (const path of ["app/api/payments/infinitepay/webhook/route.ts", "lib/reservations/payment-reconciliation.ts", "lib/reservations/checkout.ts"]) {
    assert.doesNotMatch(source(path), /coupon_attempt|rate-limit|guardCouponCheckout/, path);
  }
});

test("a rota faz o fluxo testado: limite antes das regras e do checkout, devolução no fim, sem cupom de fora", () => {
  const route = source("app/api/reservations/route.ts");
  const guard = route.indexOf("await guardCouponCheckout(");
  assert.ok(guard > 0);
  assert.ok(guard < route.indexOf("loadSessionBookingRules("), "limite antes das consultas da sessão");
  assert.ok(guard < route.indexOf("startReservationCheckout("));
  assert.match(route, /couponCode: coupon\.code,/);
  assert.match(route, /client: couponClientIdentifier\(request\.headers\)/);
  assert.match(route, /couponRejected = rejectionCounts\(couponReason\);/);
  assert.match(route, /finally \{\s*if \(ticket\) await settleCouponAttempt\(.*, ticket, couponRejected\);/);
  const previewRoute = source("app/api/coupons/preview/route.ts");
  assert.match(previewRoute, /previewCoupon\(body, enabled, [^\n]*couponClientIdentifier\(request\.headers\)\)/);
  assert.match(previewRoute, /headers\["Retry-After"\] = String\(result\.retryAfterSeconds\)/);
  // Logs sem IP nem código.
  assert.doesNotMatch(route + previewRoute + source("lib/coupons/rate-limit.ts"), /console\.\w+\([^)]*(client|address|couponCode|bucket)\b/i);
});

// ===========================================================================
// 4. Formulário
// ===========================================================================

test("formulário: 429 na prévia mostra a espera e não reconfere sozinho; remover o cupom libera o envio", () => {
  const message = rateLimitedMessage(300);
  const state = stateFromPreview(429, { ok: false, reason: "RATE_LIMITED", message, retryAfterSeconds: 300 }, "ALMA10", 2);
  assert.deepEqual(state, { kind: "REJECTED", code: "ALMA10", quantity: 2, reason: "COUPON_RATE_LIMITED", message });
  const applied: CouponFieldState = { kind: "APPLIED", coupon: { code: "ALMA10", percentOff: 10, minQuantity: 1, quantity: 2, originalUnitPriceCents: 7_000, unitPriceCents: 6_300, originalTotalCents: 14_000, discountCents: 1_400, totalCents: 12_600 } };
  assert.deepEqual(stateAfterCheckoutRefusal(applied, { code: "COUPON_RATE_LIMITED", message, retryAfterSeconds: 300 }, 2), { kind: "REJECTED", code: "ALMA10", quantity: 2, reason: "COUPON_RATE_LIMITED", message });
  assert.equal(stateAfterCheckoutRefusal(applied, { code: "COUPON_RATE_LIMIT_UNAVAILABLE", message: "x" }, 2).kind, "ERROR");
});

test("formulário: 429/503 do limite provam que este envio não criou nada, mas não resolvem uma tentativa incerta", () => {
  for (const [status, code] of [[429, "COUPON_RATE_LIMITED"], [503, "COUPON_RATE_LIMIT_UNAVAILABLE"]] as const) {
    assert.equal(classifyAttempt(status, { code, message: "x" }, false), "NOT_CREATED", code);
    assert.equal(classifyAttempt(status, { code, message: "x" }, true), "UNCERTAIN", code);
  }
  const form = source("components/reservation/reservation-form.tsx");
  assert.match(form, /body\.code === "COUPON_RATE_LIMITED" \|\| body\.code === "COUPON_RATE_LIMIT_UNAVAILABLE"\)\) \{/);
});

// ===========================================================================
// 5. Banco: faxina, migration, diagnósticos e rollback
// ===========================================================================

test("faxina: só baldes com mais de 24 horas, até 50 por chamada; os recentes ficam", async () => {
  await h.fx.rows(`delete from public.coupon_attempt_throttle`);
  await h.fx.rows(`insert into public.coupon_attempt_throttle (bucket, window_started_at, requests)
                   select 'client:' || encode(extensions.digest('velho' || g, 'sha256'), 'hex'), now() - interval '25 hours' - g * interval '1 second', 1 from generate_series(1, 120) g`);
  await h.fx.rows(`insert into public.coupon_attempt_throttle (bucket, window_started_at, requests)
                   select 'client:' || encode(extensions.digest('novo' || g, 'sha256'), 'hex'), now() - interval '23 hours', 1 from generate_series(1, 30) g`);
  const sessionId = await session();
  await previewAs(origin(), sessionId, "FAXINA-1");
  const left = async () => h.fx.one(`select count(*) filter (where window_started_at < now() - interval '24 hours') as old, count(*) filter (where window_started_at >= now() - interval '24 hours') as recent from public.coupon_attempt_throttle`);
  assert.deepEqual(Object.values(await left()).map(Number), [70, 31]);
  await previewAs(origin(), sessionId, "FAXINA-2");
  await previewAs(origin(), sessionId, "FAXINA-3");
  assert.deepEqual(Object.values(await left()).map(Number), [0, 33]);
});

test("preflight, postcheck, migration repetida e rollback: nada existente muda", async () => {
  const other = await fullDatabase({ until: "202612090001_reservation_checkout_expected_total.sql" });
  const ofx = await rescheduleFixtures(async (sql, params = []) => (await other.query(sql, params)).rows as Row[]);
  await ofx.makeSession(ofx.IMERSAO.id, { price: 7_000, capacity: 10 });
  const check = async (sql: string) => new Map((await other.query<Row>(sql)).rows.map((row) => [row.check_name, row]));
  const PRE = source("supabase/diagnostics/coupon_attempt_throttle_preflight.sql");
  const POST = source("supabase/diagnostics/coupon_attempt_throttle_postcheck.sql");
  const ROLLBACK = source("supabase/rollback/202612100001_coupon_attempt_throttle.rollback.sql");
  // Somente leitura (fora dos literais, como 'update' em has_table_privilege).
  for (const sql of [PRE, POST]) assert.doesNotMatch(sql.replace(/--[^\n]*/g, "").replace(/'[^']*'/g, "''"), /\b(insert|update|delete|alter|drop|create|grant|revoke|truncate)\b/i);

  const before = await check(PRE);
  assert.equal(before.get("COUPON_ATTEMPT_THROTTLE_PREFLIGHT_OK")?.status, "OK", JSON.stringify([...before.values()]));
  assert.equal(before.get("A3_APLICADA_ANTES")?.status, "OK");
  // Antes da migration o postcheck nem roda: as tabelas que ele lê não existem.
  await assert.rejects(check(POST), /coupon_attempt_throttle\w*" does not exist/);

  await applyMigration(other, MIGRATION);
  const secret = (await other.query<Row>(`select encode(secret, 'hex') as s from public.coupon_attempt_throttle_secret`)).rows[0].s;
  await applyMigration(other, MIGRATION);
  assert.equal((await other.query<Row>(`select encode(secret, 'hex') as s from public.coupon_attempt_throttle_secret`)).rows[0].s, secret, "reaplicar não troca o segredo");
  const after = await check(POST);
  assert.equal(after.get("COUPON_ATTEMPT_THROTTLE_POSTCHECK_OK")?.status, "OK", JSON.stringify([...after.values()]));
  assert.equal(after.get("ASSINATURA_DAS_OUTRAS_FUNCOES")?.result, before.get("ASSINATURA_DAS_OUTRAS_FUNCOES")?.result);
  assert.equal((await check(PRE)).get("TABELAS_E_FUNCOES_NOVAS_AINDA_AUSENTES")?.status, "ATENCAO");

  await other.exec(ROLLBACK);
  await other.exec(ROLLBACK);
  const back = await check(PRE);
  assert.equal(back.get("COUPON_ATTEMPT_THROTTLE_PREFLIGHT_OK")?.status, "OK", JSON.stringify([...back.values()]));
  assert.equal(back.get("TABELAS_E_FUNCOES_NOVAS_AINDA_AUSENTES")?.status, "OK");
  assert.equal(back.get("ASSINATURA_DAS_OUTRAS_FUNCOES")?.result, before.get("ASSINATURA_DAS_OUTRAS_FUNCOES")?.result);
  await applyMigration(other, MIGRATION);
  assert.equal((await check(POST)).get("COUPON_ATTEMPT_THROTTLE_POSTCHECK_OK")?.status, "OK");
  await other.close();
});

test("ordem das migrations: o limite vem depois do A3 e não depende dele", () => {
  const files = readdirSync(new URL("../supabase/migrations/", import.meta.url)).filter((file) => file.endsWith(".sql")).sort();
  // Migrations posteriores (ex.: 202612110001, histórico) podem vir depois; o que
  // importa é o limite vir logo após o A3.
  const index = files.indexOf(MIGRATION);
  assert.ok(index > 0);
  assert.equal(files[index - 1], "202612090001_reservation_checkout_expected_total.sql");
  assert.doesNotMatch(source(`supabase/migrations/${MIGRATION}`).replace(/--[^\n]*/g, ""), /reservation_checkout|begin_reservation/);
});
