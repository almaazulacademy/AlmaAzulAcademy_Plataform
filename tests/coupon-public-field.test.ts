/**
 * Cupons — Etapa 3: campo "Tem um cupom de desconto?" no formulário público.
 *
 * - prévia (`/api/coupons/preview` → `preview_coupon`) pelas RPCs reais em PGlite;
 * - estado do campo no navegador (lógica pura de `lib/coupons/form-state.ts`);
 * - da prévia ao link: o checkout confere de novo e o link sai com o valor do banco;
 * - interruptor desligado: nem campo, nem prévia, nem código aceito;
 * - acessibilidade e layout do campo (fonte do componente).
 *
 * O projeto não usa DOM nos testes: a tela é conferida pela lógica que ela usa
 * e pelo próprio código-fonte, como nos outros testes de interface.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { couponFromReservationRequest } from "../lib/coupons/checkout-request.ts";
import { couponFieldVisible } from "../lib/coupons/field-visibility.ts";
import {
  attemptKey, codeToRecheck, COUPON_FORM_MESSAGES, couponBreakdownLines, couponSubmission, freshPreview,
  stateAfterCheckoutRefusal, stateFromPreview, type CouponFieldState,
} from "../lib/coupons/form-state.ts";
import { parsePreviewRequest, previewCoupon, previewFromDatabase, type CouponPreview } from "../lib/coupons/public-preview.ts";
import { startReservationCheckout, type CheckoutOutcome, type CheckoutPorts, type ReservationRequest } from "../lib/reservations/checkout.ts";
import { checkoutHarness } from "./support/checkout-harness.ts";
import { ADMIN } from "./support/reschedule-email-fixtures.ts";

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const NBSP = " ";
const brl = (text: string) => text.replaceAll(NBSP, " ");

const h = await checkoutHarness();
const on: CheckoutPorts = { ...h.ports, linkProtection: true };
const rpc = (name: string, args: Record<string, unknown>) => h.admin.client.rpc(name, args);
await h.fx.rows(`update public.coupon_settings set min_charge_cents = 100`);

let sequence = 0;
async function coupon(options: { percent?: number; minQuantity?: number; maxUses?: number | null; status?: string; validUntil?: string | null; scope?: string; experiences?: string[] } = {}) {
  sequence += 1;
  const code = `FORM-${sequence}`;
  const created = await h.fx.call(
    `public.admin_create_coupon($1::uuid, $2, $3, $4, null, $5::date, $6, $7, $8::uuid[], $9, null)`,
    [ADMIN, code, options.percent ?? 10, options.minQuantity ?? 1, options.validUntil ?? null, options.maxUses ?? null, options.scope ?? "ALL_REGULAR", options.experiences ?? [], options.status ?? "ACTIVE"],
  );
  return { id: created.id as string, code };
}
const session = (price = 7_000, capacity = 20) => h.fx.makeSession(h.fx.IMERSAO.id, { price, capacity });
const preview = (sessionId: string, quantity: number, couponCode: unknown) => previewCoupon({ sessionId, quantity, couponCode }, true, rpc);

async function onSaleEvent() {
  sequence += 1;
  const created = await h.fx.call(
    `public.admin_create_event($1::uuid, $2::uuid, $3, 'Evento Campo', 'x', '{}'::jsonb, null, now() + interval '12 days', 210, 15000, 24)`,
    [ADMIN, h.fx.SUNSET_CONCHA.base_id, `evento-campo-${sequence}`],
  );
  await h.fx.rows(`update public.sessions set status = 'OPEN' where id = $1::uuid`, [created.sessionId]);
  return { experienceId: created.experienceId as string, sessionId: created.sessionId as string };
}

function ready(outcome: CheckoutOutcome) {
  assert.equal(outcome.kind, "READY", JSON.stringify(outcome));
  if (outcome.kind !== "READY") throw new Error();
  return outcome;
}
async function request(sessionId: string, quantity: number, couponCode: string | null): Promise<ReservationRequest> {
  return { ...(await h.request({ sessionId, quantity })), couponCode };
}

// ===========================================================================
// 1. Prévia no servidor
// ===========================================================================

test("prévia válida: 2 × R$ 70,00 com 10% → original 140,00, desconto 14,00, total 126,00 (valores do banco)", async () => {
  const sessionId = await session();
  const target = await coupon({ percent: 10 });
  const result = await preview(sessionId, 2, ` ${target.code.toLowerCase()} `);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, {
    ok: true,
    coupon: {
      code: target.code, percentOff: 10, minQuantity: 1, quantity: 2, originalUnitPriceCents: 7_000, unitPriceCents: 6_300,
      originalTotalCents: 14_000, discountCents: 1_400, totalCents: 12_600,
    },
  });
  // A prévia não reserva nada nem conta uso.
  assert.equal(await h.count(sessionId), 0);
  assert.equal(Number((await h.fx.one(`select count(*) as n from public.coupon_redemptions where coupon_id = $1::uuid`, [target.id])).n), 0);
});

test("prévia recusada: cada motivo com a mensagem certa e sem preço", async () => {
  const sessionId = await session();
  const inactive = await coupon({ status: "INACTIVE" });
  const expired = await coupon({ validUntil: (await h.fx.one(`select (public.coupon_today() - 1)::text as d`)).d });
  const exhausted = await coupon({ maxUses: 1 });
  ready(await startReservationCheckout(await request(await session(), 1, exhausted.code), on));
  const event = await onSaleEvent();
  const regular = await coupon();

  const cases: Array<[unknown, string, string, number?]> = [
    [await preview(sessionId, 1, "NAO-EXISTE"), "COUPON_NOT_FOUND", "Cupom não encontrado."],
    [await preview(sessionId, 1, "!!"), "COUPON_NOT_FOUND", "Cupom não encontrado."],
    [await preview(sessionId, 1, inactive.code), "COUPON_INACTIVE", "Cupom inativo."],
    [await preview(sessionId, 1, expired.code), "COUPON_EXPIRED", "Cupom expirado."],
    [await preview(sessionId, 1, exhausted.code), "COUPON_EXHAUSTED", "Cupom com limite de utilizações esgotado."],
    [await preview(event.sessionId, 1, regular.code), "COUPON_NOT_ELIGIBLE", "Cupom não disponível para esta experiência."],
  ];
  for (const [result, reason, message] of cases) {
    assert.deepEqual(result, { status: 422, body: { ok: false, reason, message } });
  }
  assert.deepEqual(await preview(sessionId, 1, "  "), { status: 422, body: { ok: false, reason: "COUPON_NOT_FOUND", message: "Digite o código do cupom." } });
});

test("mínimo de 2 participantes: com 1 diz quantos faltam; com 2 aplica", async () => {
  const sessionId = await session();
  const target = await coupon({ minQuantity: 2, percent: 20 });
  assert.deepEqual(await preview(sessionId, 1, target.code), {
    status: 422,
    body: { ok: false, reason: "COUPON_MIN_QUANTITY", message: "Este cupom vale para reservas com pelo menos 2 participantes.", minQuantity: 2 },
  });
  const ok = await preview(sessionId, 2, target.code);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok && ok.body.coupon.totalCents, 11_200);
});

test("prévia: turma fechada, mínimo de cobrança ainda não gravado e falhas viram respostas claras", async () => {
  const closed = await session();
  const target = await coupon();
  await h.fx.rows(`update public.sessions set status = 'CLOSED' where id = $1::uuid`, [closed]);
  assert.deepEqual((await preview(closed, 1, target.code)).body, { ok: false, reason: "SESSION_UNAVAILABLE", message: "Esta turma não está mais disponível para reserva." });

  const open = await session();
  await h.fx.rows(`update public.coupon_settings set min_charge_cents = null`);
  try {
    assert.deepEqual((await preview(open, 1, target.code)).body, { ok: false, reason: "COUPON_UNAVAILABLE", message: "Cupons indisponíveis no momento." });
  } finally {
    await h.fx.rows(`update public.coupon_settings set min_charge_cents = 100`);
  }

  // Falha do banco, da rede ou resposta fora do formato: 503, nunca um desconto.
  const failing = async () => ({ data: null, error: { message: "connection reset" } });
  const throwing = async () => { throw new Error("rede"); };
  for (const port of [failing, throwing, null]) {
    const result = await previewCoupon({ sessionId: open, quantity: 1, couponCode: target.code }, true, port);
    assert.equal(result.status, 503);
    assert.equal(result.body.ok, false);
  }
  const request = { sessionId: open, quantity: 2, code: "ALMA10" };
  const good = { ok: true, code: "ALMA10", percentOff: 10, minQuantity: 1, quantity: 2, originalUnitPriceCents: 7_000, unitPriceCents: 6_300, originalTotalCents: 14_000, discountCents: 1_400, totalCents: 12_600 };
  assert.equal(previewFromDatabase(good, request).status, 200);
  for (const broken of [{ ...good, totalCents: 12_000 }, { ...good, quantity: 3 }, { ...good, code: "OUTRO" }, { ...good, unitPriceCents: 7_000 }, { ok: false, reason: "QUALQUER" }, "x", null]) {
    assert.equal(previewFromDatabase(broken, request).status, 503, JSON.stringify(broken));
  }
});

test("prévia: pedido malformado é recusado antes do banco", async () => {
  let calls = 0;
  const counting = async () => { calls += 1; return { data: null, error: null }; };
  const id = crypto.randomUUID();
  for (const body of [null, {}, { sessionId: "x", quantity: 1, couponCode: "A1B" }, { sessionId: id, quantity: 0, couponCode: "A1B" }, { sessionId: id, quantity: 21, couponCode: "A1B" }, { sessionId: id, quantity: 1.5, couponCode: "A1B" }, { sessionId: id, quantity: 1, couponCode: 10 }]) {
    assert.equal((await previewCoupon(body, true, counting)).status, 400, JSON.stringify(body));
  }
  assert.equal(parsePreviewRequest({ sessionId: id, quantity: 1, couponCode: "a" }).ok, false, "formato impossível nem chega ao banco");
  assert.equal(calls, 0);
});

// ===========================================================================
// 2. Interruptor desligado
// ===========================================================================

test("COUPONS_CHECKOUT_ENABLED desligada: prévia 404 sem tocar no banco, campo escondido, código recusado no envio", async () => {
  let calls = 0;
  const counting = async () => { calls += 1; return { data: true, error: null }; };
  const sessionId = await session();
  const target = await coupon();
  assert.deepEqual(await previewCoupon({ sessionId, quantity: 1, couponCode: target.code }, false, counting), {
    status: 404, body: { ok: false, reason: "DISABLED", message: "Cupons indisponíveis no momento." },
  });
  assert.equal(await couponFieldVisible(false, counting, sessionId), false);
  assert.equal(calls, 0);
  // Manipular o pedido não aplica cupom: a API recusa, nada é criado.
  assert.deepEqual(couponFromReservationRequest({ couponCode: target.code }, false), {
    ok: false, status: 409, code: "COUPONS_DISABLED", message: "Cupons indisponíveis no momento.", field: "couponCode",
  });
  assert.deepEqual(couponFromReservationRequest({}, false), { ok: true, code: null });

  const route = source("app/api/coupons/preview/route.ts");
  assert.match(route, /isCouponsCheckoutEnabled\(\)/);
  assert.match(route, /"Cache-Control": "no-store"/);
  const page = source("app/reservar/[sessionId]/page.tsx");
  assert.match(page, /const couponsEnabled = isCouponsCheckoutEnabled\(\);/);
  assert.match(page, /couponFieldVisible\(couponsEnabled,/);
  assert.equal(page.match(/couponField=\{couponField\}/g)?.length, 2, "regular e evento recebem a mesma decisão");
});

test("visibilidade: regular sempre; evento só com cupom ativo que o seleciona; falha esconde o campo", async () => {
  const regular = await session();
  assert.equal(await couponFieldVisible(true, rpc, regular), true);
  const event = await onSaleEvent();
  assert.equal(await couponFieldVisible(true, rpc, event.sessionId), false);
  await coupon({ scope: "SELECTED", experiences: [event.experienceId] });
  assert.equal(await couponFieldVisible(true, rpc, event.sessionId), true);
  assert.equal(await couponFieldVisible(true, async () => ({ data: null, error: { message: "x" } }), regular), false);
  assert.equal(await couponFieldVisible(true, async () => { throw new Error("rede"); }, regular), false);
  assert.equal(await couponFieldVisible(true, null, regular), false);
});

// ===========================================================================
// 3. Estado do campo no navegador
// ===========================================================================

const P: CouponPreview = {
  code: "ALMA10", percentOff: 10, minQuantity: 1, quantity: 2, originalUnitPriceCents: 7_000, unitPriceCents: 6_300,
  originalTotalCents: 14_000, discountCents: 1_400, totalCents: 12_600,
};
const applied: CouponFieldState = { kind: "APPLIED", coupon: P };

test("formulário sem cupom: envia sem código, como sempre", () => {
  assert.deepEqual(couponSubmission({ kind: "IDLE" }, "", 2), { ok: true, code: null });
  assert.deepEqual(couponSubmission({ kind: "IDLE" }, "   ", 2), { ok: true, code: null });
  const form = source("components/reservation/reservation-form.tsx");
  assert.match(form, /couponField = false/, "sem a decisão do servidor, nada de cupom");
  assert.match(form, /couponField \? couponSubmission\(coupon, couponDraft, quantity\) : \{ ok: true as const, code: null \}/);
  assert.match(form, /\.\.\.\(couponCode \? \{ couponCode \} : \{\}\)/, "só o código, e só quando há cupom");
  assert.doesNotMatch(form, /totalCents: /, "o navegador nunca manda valores");
  assert.match(form, /\{couponField \? \(\s*<CouponField/);
});

test("cupom válido: envia só o código; a prévia mostra original, percentual, desconto e total", () => {
  assert.deepEqual(couponSubmission(applied, "alma10", 2), { ok: true, code: "ALMA10" });
  assert.equal(freshPreview(applied, 2), P);
  const lines = couponBreakdownLines(P);
  assert.deepEqual(Object.fromEntries(Object.entries(lines).map(([key, value]) => [key, brl(value)])), {
    subtotal: "2 participantes × R$ 70,00 = R$ 140,00",
    discountLabel: "Cupom de 10%",
    discount: "− R$ 14,00",
    total: "R$ 126,00",
  });
  assert.equal(brl(couponBreakdownLines({ ...P, quantity: 1, originalTotalCents: 7_000, discountCents: 700, totalCents: 6_300 }).subtotal), "1 participante × R$ 70,00 = R$ 70,00");
});

test("cupom inválido, não aplicado ou em conferência: não envia e explica; preço não muda", () => {
  const rejected: CouponFieldState = { kind: "REJECTED", code: "X1X", quantity: 2, reason: "COUPON_NOT_FOUND", message: "Cupom não encontrado." };
  assert.deepEqual(couponSubmission(rejected, "X1X", 2), { ok: false, message: COUPON_FORM_MESSAGES.REJECTED });
  assert.equal(freshPreview(rejected, 2), null);
  assert.deepEqual(couponSubmission({ kind: "IDLE" }, "ALMA10", 2), { ok: false, message: COUPON_FORM_MESSAGES.NOT_APPLIED });
  assert.deepEqual(couponSubmission({ kind: "CHECKING", code: "ALMA10", quantity: 2 }, "ALMA10", 2), { ok: false, message: COUPON_FORM_MESSAGES.CHECKING });
  assert.deepEqual(couponSubmission({ kind: "ERROR", code: "ALMA10", quantity: 2, message: "x" }, "ALMA10", 2), { ok: false, message: COUPON_FORM_MESSAGES.TEMPORARY });
  // Aplicado, mas o cliente trocou o texto sem aplicar de novo.
  assert.deepEqual(couponSubmission(applied, "OUTRO1", 2), { ok: false, message: COUPON_FORM_MESSAGES.NOT_APPLIED });
});

test("quantidade mudou: a prévia deixa de valer, é conferida de novo e o envio espera", () => {
  assert.equal(freshPreview(applied, 3), null, "prévia antiga nunca aparece como desconto");
  assert.deepEqual(couponSubmission(applied, "ALMA10", 3), { ok: false, message: COUPON_FORM_MESSAGES.STALE });
  assert.equal(codeToRecheck(applied, 3), "ALMA10");
  assert.equal(codeToRecheck(applied, 2), null);
  // Mínimo de 2: com 1 é recusado; voltar a 2 confere de novo.
  const belowMin: CouponFieldState = { kind: "REJECTED", code: "DUPLA", quantity: 1, reason: "COUPON_MIN_QUANTITY", message: "Este cupom vale para reservas com pelo menos 2 participantes.", minQuantity: 2 };
  assert.equal(codeToRecheck(belowMin, 2), "DUPLA");
  assert.equal(codeToRecheck({ ...belowMin, reason: "COUPON_EXPIRED" }, 2), null, "outras recusas não dependem da quantidade");
  assert.equal(codeToRecheck({ kind: "ERROR", code: "ALMA10", quantity: 1, message: "x" }, 2), "ALMA10");
  // Resposta para outra quantidade ou outro código não vira desconto.
  assert.equal(stateFromPreview(200, { ok: true, coupon: P }, "ALMA10", 3).kind, "ERROR");
  assert.equal(stateFromPreview(200, { ok: true, coupon: P }, "OUTRO1", 2).kind, "ERROR");
  assert.deepEqual(stateFromPreview(200, { ok: true, coupon: P }, "ALMA10", 2), applied);
  const form = source("components/reservation/reservation-form.tsx");
  assert.match(form, /if \(ticket !== couponRequest\.current\) return;/, "só a resposta mais recente vale");
  assert.match(form, /codeToRecheck\(coupon, quantity\)/);
});

test("falha de conexão na prévia: erro passageiro, sem desconto; recusa do servidor mantém a mensagem dele", () => {
  assert.deepEqual(stateFromPreview(null, null, "ALMA10", 2), { kind: "ERROR", code: "ALMA10", quantity: 2, message: COUPON_FORM_MESSAGES.TEMPORARY });
  assert.deepEqual(stateFromPreview(503, { ok: false, reason: "TEMPORARY", message: "x" }, "ALMA10", 2), { kind: "ERROR", code: "ALMA10", quantity: 2, message: COUPON_FORM_MESSAGES.TEMPORARY });
  assert.deepEqual(stateFromPreview(500, "<html>", "ALMA10", 2).kind, "ERROR");
  assert.deepEqual(stateFromPreview(404, { ok: false }, "ALMA10", 2), { kind: "REJECTED", code: "ALMA10", quantity: 2, reason: "COUPON_UNAVAILABLE", message: "Cupons indisponíveis no momento." });
  assert.deepEqual(stateFromPreview(422, { ok: false, reason: "COUPON_MIN_QUANTITY", message: "m", minQuantity: 2 }, "DUPLA", 1), { kind: "REJECTED", code: "DUPLA", quantity: 1, reason: "COUPON_MIN_QUANTITY", message: "m", minQuantity: 2 });
});

test("remover o cupom e trocar de cupom: tentativa nova depois de um envio; mesma tentativa para reenvio idêntico", () => {
  let made = 0;
  const fresh = () => { made += 1; return `nova-${made}`; };
  assert.equal(attemptKey("k1", undefined, "ALMA10", fresh), "k1", "primeiro envio usa a chave da página");
  assert.equal(attemptKey("k1", "ALMA10", "ALMA10", fresh), "k1", "reenvio idêntico retoma o mesmo pedido");
  assert.equal(attemptKey("k1", null, null, fresh), "k1");
  assert.equal(attemptKey("k1", "ALMA10", null, fresh), "nova-1", "removeu o cupom depois de enviar");
  assert.equal(attemptKey("k1", null, "ALMA10", fresh), "nova-2", "aplicou cupom depois de enviar sem");
  assert.equal(attemptKey("k1", "ALMA10", "OUTRO1", fresh), "nova-3", "trocou de cupom");
  const form = source("components/reservation/reservation-form.tsx");
  assert.match(form, /function removeCoupon\(\) \{\s*couponRequest\.current \+= 1;\s*setCoupon\(\{ kind: "IDLE" \}\);\s*setCouponDraft\(""\);/);
  assert.match(form, /payload\.retry === "NEW_KEY"\) setIdempotencyKey\(crypto\.randomUUID\(\)\)/, "a regra do servidor continua valendo");
});

test("recusa do checkout por causa do cupom (esgotou depois da prévia): o campo mostra a recusa e o preço volta ao cheio", () => {
  const after = stateAfterCheckoutRefusal(applied, { code: "COUPON_REJECTED", couponReason: "COUPON_EXHAUSTED", message: "Cupom com limite de utilizações esgotado." }, 2);
  assert.deepEqual(after, { kind: "REJECTED", code: "ALMA10", quantity: 2, reason: "COUPON_EXHAUSTED", message: "Cupom com limite de utilizações esgotado." });
  assert.equal(freshPreview(after, 2), null);
  assert.deepEqual(stateAfterCheckoutRefusal(applied, { code: "COUPONS_DISABLED", message: "Cupons indisponíveis no momento." }, 2).kind, "REJECTED");
  assert.equal(stateAfterCheckoutRefusal(applied, { code: "INSUFFICIENT_SPOTS", message: "x" }, 2), applied, "outras recusas não mexem no cupom");
});

// ===========================================================================
// 4. Da prévia ao link
// ===========================================================================

test("prévia → checkout: o total mostrado é o gravado e o do link protegido da InfinitePay", async () => {
  const sessionId = await session(6_990);
  const target = await coupon({ percent: 15 });
  const shown = await preview(sessionId, 3, target.code);
  assert.equal(shown.status, 200);
  const total = shown.body.ok ? shown.body.coupon.totalCents : -1;
  assert.equal(total, 17_823, "6990 × 15% arredondado por participante");
  const outcome = ready(await startReservationCheckout(await request(sessionId, 3, target.code), on));
  assert.equal(outcome.body.totalCents, total);
  assert.equal(outcome.body.coupon?.totalCents, total);
  const index = h.gateway.calls.findIndex((item) => item.reservationId === outcome.body.reservationId);
  assert.equal(h.gateway.calls[index].totalCents, total, "valor exato do link");
  assert.equal(h.gateway.options[index]?.singlePayment, true, "pagamento único");
  const row = await h.fx.one(`select total_cents, created_at, expires_at from public.reservations where id = $1::uuid`, [outcome.body.reservationId]);
  assert.equal(row.total_cents, total);
  const validFor = (new Date(h.gateway.options[index]?.validUntil ?? 0).getTime() - new Date(row.created_at).getTime()) / 60_000;
  assert.ok(validFor > 119 && validFor <= 120, `link vale 120 min (${validFor})`);
});

test("cupom esgota entre a prévia e o checkout: recusa clara, nada criado, sem cobrar preço cheio", async () => {
  const sessionId = await session();
  const target = await coupon({ maxUses: 1 });
  assert.equal((await preview(sessionId, 1, target.code)).status, 200);
  ready(await startReservationCheckout(await request(await session(), 1, target.code), on)); // outra pessoa usa o último
  const before = h.gateway.calls.length;
  const outcome = await startReservationCheckout(await request(sessionId, 1, target.code), on);
  assert.equal(outcome.kind, "REFUSED");
  assert.equal(outcome.kind === "REFUSED" && outcome.code, "COUPON_REJECTED");
  assert.equal(outcome.kind === "REFUSED" && outcome.couponReason, "COUPON_EXHAUSTED");
  assert.equal(await h.count(sessionId), 0);
  assert.equal(h.gateway.calls.length, before, "nenhum link pedido");
  // A tela passa a mostrar a recusa.
  const next = stateAfterCheckoutRefusal({ kind: "APPLIED", coupon: { ...P, code: target.code, quantity: 1 } }, { couponReason: "COUPON_EXHAUSTED", message: "Cupom com limite de utilizações esgotado." }, 1);
  assert.equal(next.kind, "REJECTED");
});

test("reenvio idêntico retoma a mesma reserva; com outro cupom ou sem cupom na mesma chave é MISMATCH (chave nova)", async () => {
  const sessionId = await session();
  const a = await coupon({ percent: 10 }), b = await coupon({ percent: 20 });
  const input = await request(sessionId, 2, a.code);
  const first = ready(await startReservationCheckout(input, on));
  const again = ready(await startReservationCheckout({ ...input }, on));
  assert.equal(again.body.checkoutUrl, first.body.checkoutUrl);
  assert.equal(again.body.totalCents, 12_600);
  for (const couponCode of [b.code, null]) {
    const outcome = await startReservationCheckout({ ...input, couponCode }, on);
    assert.equal(outcome.kind === "REFUSED" && outcome.code, "CHECKOUT_MISMATCH", JSON.stringify(outcome));
    assert.equal(outcome.kind === "REFUSED" && outcome.retry, "NEW_KEY");
  }
  // A tentativa original continua como foi gravada.
  const row = await h.fx.one(`select total_cents from public.reservations where idempotency_key = $1::uuid`, [input.idempotencyKey]);
  assert.equal(row.total_cents, 12_600);
  // Nova chave (como a tela faz ao remover o cupom): nova reserva, preço cheio.
  const fresh = ready(await startReservationCheckout({ ...input, couponCode: null, idempotencyKey: crypto.randomUUID() }, on));
  assert.equal(fresh.body.totalCents, 14_000);
  assert.equal(fresh.body.coupon, undefined);
});

// ===========================================================================
// 5. Acessibilidade e layout
// ===========================================================================

test("acessibilidade: botão expansível, rótulo, erro ligado ao campo, anúncios e Enter que não envia a reserva", () => {
  const field = source("components/reservation/coupon-field.tsx");
  assert.match(field, /aria-expanded=\{open\}/);
  assert.match(field, /aria-controls="cupom-conteudo"/);
  assert.match(field, /<div id="cupom-conteudo" hidden=\{!open\}>/);
  assert.match(field, /<label htmlFor="cupom-codigo"[^>]*>Código do cupom<\/label>/);
  assert.match(field, /id="cupom-codigo"/);
  assert.match(field, /aria-invalid=\{Boolean\(message\)\}/);
  assert.match(field, /aria-describedby=\{message \? "cupom-mensagem" : undefined\}/);
  assert.match(field, /<p id="cupom-mensagem" role="alert"/);
  assert.match(field, /aria-live="polite" role="status"/);
  assert.match(field, /Desconto aplicado/);
  assert.match(field, /if \(event\.key === "Enter"\) \{ event\.preventDefault\(\);/);
  assert.match(field, /type="button" variant="outline" onClick=\{onApply\}/);
  assert.match(field, /Remover cupom/);
  assert.match(field, /aria-busy=\{checking\}/);
  for (const button of field.match(/<button[\s\S]*?>/g) ?? []) assert.match(button, /type="button"/, "nenhum botão do cupom envia o formulário");
  // O total do resumo só usa a prévia fresca.
  assert.match(source("components/reservation/reservation-form.tsx"), /coupon=\{couponField \? freshPreview\(coupon, quantity\) : null\}/);
});

test("celular e computador: campo e botão empilham no celular e ficam lado a lado a partir de sm; alvos de 48 px", () => {
  const field = source("components/reservation/coupon-field.tsx");
  assert.match(field, /className="mt-2 flex flex-col gap-3 sm:flex-row"/);
  assert.match(field, /className="h-12 w-full rounded-2xl/);
  assert.match(field, /className="h-12 shrink-0 sm:w-32"/);
  assert.match(field, /flex-wrap items-baseline justify-between/, "linhas do valor quebram sem estourar em telas estreitas");
  assert.match(field, /autoCapitalize="characters"/);
  assert.match(field, /maxLength=\{COUPON_CODE_MAX_LENGTH\}/);
});
