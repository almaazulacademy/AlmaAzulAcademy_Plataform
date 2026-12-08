/**
 * Cupons — `Retry-After` do limite de tentativas: contrato entre o banco e a
 * aplicação.
 *
 * `coupon_attempt_take` calcula a espera com o início da PRÓPRIA transação
 * (`now()`), mas o início da janela do balde pode ter sido gravado por uma
 * transação concorrente que começou um pouco depois e chegou antes à linha.
 * A conta dá então 900 s mais uma fração, arredondada para cima: 901. Antes
 * desta correção a aplicação tratava 901 como resposta malformada e respondia
 * 503 em vez de 429 — a falha intermitente de
 * `coupon-rate-limit-concurrency.test.ts` ("30 prévias simultâneas…": 17 !== 20)
 * vista na validação do PR #92.
 *
 * Aqui o caso é reproduzido de forma determinística numa conexão só: dentro de
 * uma transação, o balde é gravado com `clock_timestamp()` depois de uma pausa
 * — exatamente o estado que a transação concorrente deixa —, e o fluxo real
 * da prévia e do checkout é exercitado contra o banco.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { previewCoupon, previewFromDatabase } from "../lib/coupons/public-preview.ts";
import {
  beginCouponAttempt, COUPON_RATE_LIMIT, guardCouponCheckout, rateLimitedMessage, rateLimitedResponse, retryAfterFrom,
  RETRY_AFTER_TOLERANCE_SECONDS,
} from "../lib/coupons/rate-limit.ts";
import { checkoutHarness } from "./support/checkout-harness.ts";

const WINDOW = COUPON_RATE_LIMIT.windowMinutes * 60;

// ===========================================================================
// 1. A regra, valor a valor
// ===========================================================================

test("Retry-After: 1 a 900 passam como vieram; 901 vira 900; acima disso, inválido", () => {
  assert.equal(WINDOW, 900, "janela de 15 minutos intocada");
  assert.equal(RETRY_AFTER_TOLERANCE_SECONDS, 1, "a menor tolerância que cobre o caso comprovado");
  assert.equal(retryAfterFrom(1), 1);
  assert.equal(retryAfterFrom(60), 60);
  assert.equal(retryAfterFrom(899), 899);
  assert.equal(retryAfterFrom(900), 900);
  assert.equal(retryAfterFrom(901), 900, "901 é a mesma janela, contada de uma transação que começou antes");
  for (const value of [902, 903, 960, 1800, 3600, 86_400, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE]) {
    assert.equal(retryAfterFrom(value), null, `acima da tolerância: ${value}`);
  }
});

test("Retry-After: zero, negativos, frações, NaN, Infinity e outros tipos continuam inválidos", () => {
  for (const value of [0, -0, -1, -900, -901, 0.5, 1.5, 899.9, 900.5, 900.0001, NaN, Infinity, -Infinity,
    "900", "901", " 900", "", null, undefined, true, false, {}, [], [900], { value: 900 }, BigInt(900), Symbol("900"), () => 900]) {
    assert.equal(retryAfterFrom(value), null, `inválido: ${typeof value === "symbol" ? "symbol" : String(value)}`);
  }
});

// ===========================================================================
// 2. Respostas da aplicação a partir do que o banco devolve
// ===========================================================================

const REQUEST = { sessionId: "00000000-0000-4000-8000-000000000001", quantity: 1, code: "QUALQUER" };
const limitedRow = (retryAfterSeconds: unknown, limit: unknown = "REJECTIONS") => ({ ok: false, reason: "RATE_LIMITED", limit, retryAfterSeconds });

test("prévia: 901 do banco responde 429 com 900 no corpo e na mensagem; o cabeçalho sai do mesmo valor", () => {
  for (const [raw, expected] of [[1, 1], [899, 899], [900, 900], [901, 900]] as const) {
    const response = previewFromDatabase(limitedRow(raw), REQUEST);
    assert.equal(response.status, 429, `banco devolveu ${raw}`);
    assert.equal(response.retryAfterSeconds, expected);
    if (response.body.ok) throw new Error();
    assert.equal(response.body.reason, "RATE_LIMITED");
    assert.equal(response.body.retryAfterSeconds, expected, "corpo = valor do cabeçalho");
    assert.equal(response.body.message, rateLimitedMessage(expected));
    assert.deepEqual(response.log, { event: "PREVIEW_RATE_LIMITED", reason: "REJECTIONS" });
  }
  const at901 = previewFromDatabase(limitedRow(901), REQUEST);
  assert.equal(at901.body.ok === false && at901.body.message,
    "Muitas tentativas de cupom. Aguarde alguns minutos ou continue sua reserva sem desconto. Tente de novo em cerca de 15 minutos.");
  // A rota copia exatamente `result.retryAfterSeconds` para o cabeçalho.
  const route = readFileSync(new URL("../app/api/coupons/preview/route.ts", import.meta.url), "utf8");
  assert.match(route, /headers\["Retry-After"\] = String\(result\.retryAfterSeconds\)/);
});

test("prévia: valor fora da regra ou resposta malformada continua 503, nunca uma prévia sem proteção", () => {
  for (const raw of [0, -1, 1.5, 902, 1800, NaN, Infinity, "900", null, undefined]) {
    const response = previewFromDatabase(limitedRow(raw), REQUEST);
    assert.equal(response.status, 503, `banco devolveu ${String(raw)}`);
    assert.deepEqual(response.log, { event: "PREVIEW_UNAVAILABLE", cause: "MALFORMED_RESPONSE" });
    assert.equal(response.retryAfterSeconds, undefined);
  }
  for (const data of [null, undefined, "RATE_LIMITED", 429, [], { ok: "false", reason: "RATE_LIMITED", retryAfterSeconds: 900 }]) {
    assert.equal(previewFromDatabase(data, REQUEST).status, 503, JSON.stringify(data) ?? String(data));
  }
});

const stubRpc = (data: unknown, error: { message: string; code?: string } | null = null) =>
  async () => ({ data, error });

test("checkout: 901 do banco vira 429 com Retry-After 900 igual ao corpo; fora da regra, 503", async () => {
  for (const [raw, expected] of [[1, 1], [900, 900], [901, 900]] as const) {
    for (const limit of ["REQUESTS", "REJECTIONS"] as const) {
      assert.deepEqual(await beginCouponAttempt(stubRpc({ allowed: false, limit, retryAfterSeconds: raw }), "198.51.100.7"),
        { kind: "LIMITED", retryAfterSeconds: expected, limit });
    }
    const guard = await guardCouponCheckout({ couponCode: "QUALQUER", keyHasReservation: async () => false, rpc: stubRpc({ allowed: false, limit: "REJECTIONS", retryAfterSeconds: raw }), client: "198.51.100.7" });
    assert.equal(guard.kind, "RESPOND");
    if (guard.kind !== "RESPOND") throw new Error();
    assert.equal(guard.status, 429);
    assert.equal(guard.headers["Retry-After"], String(expected));
    assert.equal(guard.body.retryAfterSeconds, expected);
    assert.equal(guard.headers["Retry-After"], String(guard.body.retryAfterSeconds), "cabeçalho = corpo");
    assert.equal(guard.body.code, "COUPON_RATE_LIMITED");
    assert.deepEqual({ status: guard.status, headers: guard.headers, body: guard.body }, rateLimitedResponse(expected));
  }
  const malformed = [
    { allowed: false, limit: "REJECTIONS", retryAfterSeconds: 902 },
    { allowed: false, limit: "REJECTIONS", retryAfterSeconds: 0 },
    { allowed: false, limit: "REJECTIONS", retryAfterSeconds: 900.5 },
    { allowed: false, limit: "REJECTIONS", retryAfterSeconds: "900" },
    { allowed: false, limit: "OUTRO", retryAfterSeconds: 900 },
    { allowed: false, retryAfterSeconds: 900 },
    { allowed: "false", limit: "REJECTIONS", retryAfterSeconds: 900 },
    { allowed: true },
    { allowed: true, bucket: "client:xyz", windowStartedAt: "2026-12-08T00:00:00Z" },
    null, [], "LIMITED",
  ];
  for (const data of malformed) {
    assert.deepEqual(await beginCouponAttempt(stubRpc(data), "198.51.100.7"), { kind: "UNAVAILABLE", cause: "MALFORMED_RESPONSE" }, JSON.stringify(data));
    const guard = await guardCouponCheckout({ couponCode: "QUALQUER", keyHasReservation: async () => false, rpc: stubRpc(data), client: "198.51.100.7" });
    assert.equal(guard.kind === "RESPOND" && guard.status, 503, JSON.stringify(data));
    assert.equal(guard.kind === "RESPOND" && guard.body.code, "COUPON_RATE_LIMIT_UNAVAILABLE");
  }
  // Erro do banco e falha de rede continuam indisponíveis, como antes.
  assert.deepEqual(await beginCouponAttempt(stubRpc(null, { message: "x", code: "08006" }), "198.51.100.7"), { kind: "UNAVAILABLE", cause: "DATABASE_08006" });
  assert.deepEqual(await beginCouponAttempt(async () => { throw new Error("rede"); }, "198.51.100.7"), { kind: "UNAVAILABLE", cause: "NETWORK" });
});

// ===========================================================================
// 3. Contrato com o PostgreSQL: a corrida reproduzida no banco de verdade
// ===========================================================================

const h = await checkoutHarness();
const rpc = (name: string, args: Record<string, unknown>) => h.admin.client.rpc(name, args);
await h.fx.rows(`update public.coupon_settings set min_charge_cents = 100`);
const BUCKET_SQL = `'client:' || encode(extensions.hmac(convert_to('coupon-client:' || lower($1), 'UTF8'), (select secret from public.coupon_attempt_throttle_secret), 'sha256'), 'hex')`;
let origins = 0;
const origin = () => { origins += 1; return `198.51.100.${origins + 10}`; };
const hasReservation = async (key: string) => Number((await h.fx.one(`select count(*) as n from public.reservations where idempotency_key = $1::uuid`, [key])).n) > 0;

/**
 * Abre uma transação e grava o balde da origem como uma transação concorrente
 * que começou `laterBySeconds` depois desta deixaria: 29 pedidos e 10 recusas
 * (limite de recusas atingido), janela iniciada em `clock_timestamp()`. Tudo é
 * desfeito no fim.
 */
async function racedBucket<T>(client: string, laterBySeconds: number, run: () => Promise<T>) {
  await h.fx.rows("begin");
  try {
    await h.fx.rows(`select pg_sleep($1)`, [laterBySeconds]);
    await h.fx.rows(`insert into public.coupon_attempt_throttle (bucket, window_started_at, requests, rejections)
                     values (${BUCKET_SQL}, clock_timestamp(), 29, 10)`, [client]);
    return await run();
  } finally {
    await h.fx.rows("rollback");
  }
}

test("banco: a corrida produz exatamente 901 com até 1 s de diferença, e 902 só com mais de 1 s", async () => {
  const take = (client: string) => h.fx.call(`public.coupon_attempt_take($1, false)`, [client]);
  // Mesma transação abrindo a janela: a conta fecha em 900.
  await h.fx.rows("begin");
  const own = origin();
  await h.fx.rows(`insert into public.coupon_attempt_throttle (bucket, window_started_at, requests, rejections) values (${BUCKET_SQL}, now(), 29, 10)`, [own]);
  assert.deepEqual(await take(own), { allowed: false, limit: "REJECTIONS", retryAfterSeconds: 900 });
  await h.fx.rows("rollback");
  // Janela aberta por quem começou depois: 901 (o caso das 30 prévias simultâneas).
  for (const later of [0.01, 0.2, 0.9]) {
    const client = origin();
    assert.deepEqual(await racedBucket(client, later, () => take(client)), { allowed: false, limit: "REJECTIONS", retryAfterSeconds: 901 }, `${later} s`);
  }
  // Mais de 1 s entre o início desta transação e chegar ao balde: 902.
  const slow = origin();
  assert.deepEqual(await racedBucket(slow, 1.05, () => take(slow)), { allowed: false, limit: "REJECTIONS", retryAfterSeconds: 902 });
});

test("prévia contra o banco: a janela aberta por transação concorrente responde 429 com 900, sem avaliar o código", async () => {
  const sessionId = await h.fx.makeSession(h.fx.IMERSAO.id, { price: 7_000, capacity: 60 });
  const client = origin();
  const blocked = await racedBucket(client, 0.05, async () => {
    const response = await previewCoupon({ sessionId, quantity: 1, couponCode: "ERRADO-1" }, true, rpc, client);
    const counters = await h.fx.one(`select requests, rejections from public.coupon_attempt_throttle where bucket = ${BUCKET_SQL}`, [client]);
    return { response, counters };
  });
  assert.equal(blocked.response.status, 429, JSON.stringify(blocked.response));
  assert.equal(blocked.response.retryAfterSeconds, 900);
  assert.equal(blocked.response.body.ok === false && blocked.response.body.retryAfterSeconds, 900);
  assert.deepEqual(blocked.response.log, { event: "PREVIEW_RATE_LIMITED", reason: "REJECTIONS" });
  assert.deepEqual({ requests: Number(blocked.counters.requests), rejections: Number(blocked.counters.rejections) }, { requests: 30, rejections: 10 },
    "o pedido conta, a recusa não: o código nem foi avaliado");

  // Acima da tolerância: continua falhando de forma segura (503), sem prévia.
  const slow = origin();
  const unavailable = await racedBucket(slow, 1.05, () => previewCoupon({ sessionId, quantity: 1, couponCode: "ERRADO-2" }, true, rpc, slow));
  assert.equal(unavailable.status, 503);
  assert.deepEqual(unavailable.log, { event: "PREVIEW_UNAVAILABLE", cause: "MALFORMED_RESPONSE" });
});

test("checkout contra o banco: a janela aberta por transação concorrente responde 429 com Retry-After 900; nada criado", async () => {
  const sessionId = await h.fx.makeSession(h.fx.IMERSAO.id, { price: 7_000, capacity: 60 });
  const links = h.gateway.calls.length;
  for (const [later, status] of [[0.05, 429], [1.05, 503]] as const) {
    const client = origin();
    const input = { ...(await h.request({ sessionId, quantity: 1 })), couponCode: "QUALQUER-CODIGO" };
    const guard = await racedBucket(client, later, () => guardCouponCheckout({
      couponCode: input.couponCode, keyHasReservation: () => hasReservation(input.idempotencyKey), rpc, client,
    }));
    assert.equal(guard.kind, "RESPOND", `${later} s`);
    if (guard.kind !== "RESPOND") throw new Error();
    assert.equal(guard.status, status, `${later} s: ${JSON.stringify(guard.body)}`);
    if (status === 429) {
      assert.equal(guard.headers["Retry-After"], "900");
      assert.equal(guard.body.retryAfterSeconds, 900);
      assert.equal(guard.body.code, "COUPON_RATE_LIMITED");
    } else {
      assert.equal(guard.body.code, "COUPON_RATE_LIMIT_UNAVAILABLE");
      assert.equal(guard.headers["Retry-After"], undefined);
    }
    assert.equal(await hasReservation(input.idempotencyKey), false, "nenhuma reserva");
  }
  assert.equal(h.gateway.calls.length, links, "nenhum link de pagamento");
});
