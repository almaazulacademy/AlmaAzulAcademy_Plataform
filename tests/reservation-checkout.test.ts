/** Fase 4A: da pré-reserva ao link, com as RPCs reais e InfinitePay simulada. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { PaymentProviderError } from "../lib/payments/payment-provider.ts";
import { startReservationCheckout, type CheckoutOutcome } from "../lib/reservations/checkout.ts";
import { checkoutHarness } from "./support/checkout-harness.ts";
import { fullDatabase } from "./support/full-database.ts";

const h = await checkoutHarness();
const run = (input: Parameters<typeof startReservationCheckout>[0], ports = h.ports) => startReservationCheckout(input, ports);
const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const TIMEOUT = Object.assign(new Error("tempo"), { name: "TimeoutError" });

function ready(outcome: CheckoutOutcome) {
  assert.equal(outcome.kind, "READY", JSON.stringify(outcome));
  if (outcome.kind !== "READY") throw new Error();
  return outcome;
}
function refused(outcome: CheckoutOutcome, code: string, retry?: string) {
  assert.equal(outcome.kind, "REFUSED", JSON.stringify(outcome));
  if (outcome.kind !== "REFUSED") throw new Error();
  assert.deepEqual([outcome.code, outcome.retry], [code, retry]);
  return outcome;
}
const leaseOver = (input: { idempotencyKey: string }) => h.fx.rows(`update public.reservation_checkout_attempts set lease_until = now() - interval '1 second' where status = 'STARTED' and reservation_id = (select id from public.reservations where idempotency_key = $1::uuid)`, [input.idempotencyKey]);

test("caminho normal: uma reserva, um link, 2 horas e os mesmos campos de antes", async () => {
  const input = await h.request();
  const first = ready(await run(input));
  assert.equal(first.status, 201);
  assert.deepEqual(Object.keys(first.body).sort(), ["checkoutUrl", "experienceTitle", "expiresAt", "publicCode", "quantity", "reservationId", "totalCents"]);
  assert.equal(first.body.totalCents, 14_000);
  const row = await h.reservation(input);
  assert.equal(new Date(row.expires_at).getTime() - new Date(row.created_at).getTime(), 7_200_000);
  const again = ready(await run(input));
  assert.deepEqual([again.status, again.body.checkoutUrl], [200, first.body.checkoutUrl]);
  assert.deepEqual(h.gateway.calls.filter((item) => item.reservationId === row.id).length, 1);
  assert.deepEqual((await h.attempts(input)).map((item) => item.status), ["COMPLETED"]);
});

test("1 e 2: envios simultâneos esperam o primeiro e recebem o mesmo link", async () => {
  const input = await h.request();
  const slow = h.gateway.hold();
  const first = run(input);
  await slow.reached;
  const others = Array.from({ length: 5 }, () => run(input, { ...h.ports, wait: () => new Promise((done) => setTimeout(done, 40)) }));
  slow.resolve();
  const outcomes = [ready(await first), ...(await Promise.all(others)).map(ready)];
  assert.equal(new Set(outcomes.map((item) => item.body.checkoutUrl)).size, 1);
  assert.equal(h.gateway.calls.filter((item) => item.reservationId === outcomes[0].body.reservationId).length, 1);
  assert.equal(await h.count(input.sessionId), 1);
});

test("1: quem não tem a concessão é recusado sem cancelar nada; a falha do dono não afeta o vencedor", async () => {
  const input = await h.request();
  const slow = h.gateway.hold();
  const first = run(input);
  await slow.reached;
  refused(await run(input), "CHECKOUT_IN_PROGRESS", "SAME_KEY");
  // A função do primeiro trava além do prazo: o segundo assume e conclui.
  await leaseOver(input);
  const winner = ready(await run(input));
  slow.reject(TIMEOUT);
  refused(await first, "CHECKOUT_UNCERTAIN", "SAME_KEY");
  const row = await h.reservation(input);
  assert.deepEqual([row.status, row.checkout_url], ["PRE_RESERVED", winner.body.checkoutUrl]);
  assert.deepEqual((await h.attempts(input)).map((item) => item.status), ["SUPERSEDED", "COMPLETED"]);
  assert.equal(await h.pay(row), "CONFIRMED");
});

test("2: link atrasado de quem perdeu a concessão é descartado, e o cliente recebe o vencedor", async () => {
  const input = await h.request();
  const slow = h.gateway.hold();
  const first = run(input);
  await slow.reached;
  await leaseOver(input);
  const winner = ready(await run(input));
  slow.resolve();
  assert.equal(ready(await first).body.checkoutUrl, winner.body.checkoutUrl);
  assert.equal((await h.reservation(input)).checkout_url, winner.body.checkoutUrl);
  assert.deepEqual((await h.attempts(input)).map((item) => item.status), ["DISCARDED", "COMPLETED"]);
});

test("2: link atrasado enquanto outro envio trabalha não é gravado nem entregue", async () => {
  const input = await h.request();
  const one = h.gateway.hold();
  const first = run(input);
  await one.reached;
  await leaseOver(input);
  const two = h.gateway.hold();
  const second = run(input);
  await two.reached;
  one.resolve();
  refused(await first, "CHECKOUT_IN_PROGRESS", "SAME_KEY");
  assert.equal((await h.reservation(input)).checkout_url, null);
  two.resolve();
  ready(await second);
});

test("3: timeout do gateway mantém a vaga por até 15 minutos; reenviar conclui a mesma reserva com 2 horas", async () => {
  const input = await h.request();
  h.gateway.failNext(TIMEOUT);
  const failed = refused(await run(input), "CHECKOUT_UNCERTAIN", "SAME_KEY");
  assert.equal(failed.status, 503);
  let row = await h.reservation(input);
  assert.deepEqual([row.status, row.checkout_url], ["PRE_RESERVED", null]);
  const left = new Date(row.expires_at).getTime() - Date.now();
  assert.ok(left > 13 * 60_000 && left <= 15 * 60_000, String(left));
  assert.equal((await h.attempts(input))[0].error_code, "PROVIDER_TIMEOUT");
  const ok = ready(await run(input));
  row = await h.reservation(input);
  assert.deepEqual([ok.body.reservationId, await h.count(input.sessionId)], [row.id, 1]);
  assert.equal(new Date(row.expires_at).getTime() - new Date(row.created_at).getTime(), 7_200_000);
  assert.equal(new Date(ok.body.expiresAt).getTime(), new Date(row.expires_at).getTime());
});

test("3: falha certa libera a vaga na hora e encerra a chave; com a chave nova tudo recomeça", async () => {
  const input = await h.request({ quantity: 20 });
  h.gateway.failNext(new PaymentProviderError("x", "MISSING_CONFIGURATION"));
  assert.equal(refused(await run(input), "CHECKOUT_FAILED", "NEW_KEY").status, 502);
  const calls = h.gateway.calls.length;
  refused(await run(input), "CHECKOUT_CLOSED", "NEW_KEY");
  assert.equal(h.gateway.calls.length, calls, "chave encerrada não chama o gateway");
  assert.equal((await h.reservation(input)).status, "CANCELLED");
  ready(await run({ ...input, idempotencyKey: crypto.randomUUID() }));
});

test("3: falha certa depois de uma incerta não cancela: pode existir um link na InfinitePay", async () => {
  const input = await h.request();
  h.gateway.failNext(TIMEOUT);
  await run(input);
  h.gateway.failNext(new PaymentProviderError("x", "MISSING_CONFIGURATION"));
  refused(await run(input), "CHECKOUT_UNCERTAIN", "SAME_KEY");
  const row = await h.reservation(input);
  assert.equal(row.status, "PRE_RESERVED");
  assert.equal(await h.pay(row), "CONFIRMED", "o pagamento do link incerto confirma");
});

test("3: banco fora do ar ao registrar a falha não cancela nem prende a chave", async () => {
  const input = await h.request();
  h.gateway.failNext(TIMEOUT);
  h.admin.failRpc("fail_reservation_checkout", {});
  refused(await run(input), "CHECKOUT_UNCERTAIN", "SAME_KEY");
  refused(await run(input), "CHECKOUT_IN_PROGRESS", "SAME_KEY");
  await leaseOver(input);
  ready(await run(input));
});

test("gravação do link: resposta perdida é repetida sem duplicar; banco fora do ar não cancela", async () => {
  const input = await h.request();
  let lost = false;
  const outcome = ready(await run(input, { ...h.ports, rpc: async (name, args) => {
    const result = await h.ports.rpc(name, args);
    if (name === "complete_reservation_checkout" && !lost) { lost = true; throw new Error("conexão caiu"); }
    return result;
  } }));
  assert.equal((await h.reservation(input)).checkout_url, outcome.body.checkoutUrl);

  const down = await h.request();
  h.admin.failRpc("complete_reservation_checkout", {}, 2);
  refused(await run(down), "CHECKOUT_UNCERTAIN", "SAME_KEY");
  const row = await h.reservation(down);
  assert.deepEqual([row.status, row.checkout_url], ["PRE_RESERVED", null]);
  await leaseOver(down);
  ready(await run(down));
});

test("4: mesma chave com sessão, quantidade, contato ou observação diferente é recusada com clareza", async () => {
  const input = await h.request();
  const first = ready(await run(input));
  const other = await h.request();
  for (const change of [{ quantity: 3 }, { sessionId: other.sessionId }, { email: "outro@teste.local" }, { phone: "+5561988887777" }, { fullName: "Outra Pessoa Aqui" }, { notes: "alergia" }]) {
    const answer = refused(await run({ ...input, ...change }), "CHECKOUT_MISMATCH", "NEW_KEY");
    assert.equal(answer.status, 409);
  }
  assert.equal((await h.reservation(input)).checkout_url, first.body.checkoutUrl, "a original não muda");
  assert.equal(await h.count(input.sessionId), 1);
  const stranger = await run({ ...input, cpf: "61234567890" });
  assert.equal(stranger.kind === "CREATION_ERROR" && /IDEMPOTENCY_CONFLICT/.test(stranger.message), true, "outro CPF não vê nada da reserva");
});

test("5: vencida, expirada ou cancelada nunca devolve o link antigo nem chama o gateway", async () => {
  for (const [change, code, retry] of [
    ["expires_at = now() - interval '1 minute'", "CHECKOUT_PAYMENT_CHECK", undefined],
    ["status = 'EXPIRED'", "CHECKOUT_PAYMENT_CHECK", undefined],
    ["status = 'CANCELLED', cancelled_at = now()", "CHECKOUT_CLOSED", "NEW_KEY"],
    ["checkout_url = null, expires_at = now() - interval '1 minute'", "CHECKOUT_CLOSED", "NEW_KEY"],
  ] as const) {
    const input = await h.request();
    ready(await run(input));
    await h.fx.rows(`update public.reservations set created_at = now() - interval '3 hours', ${change} where idempotency_key = $1::uuid`, [input.idempotencyKey]);
    const calls = h.gateway.calls.length;
    refused(await run(input), code, retry);
    assert.equal(h.gateway.calls.length, calls);
  }
});

test("5: em retenção de pagamento não devolve link nem libera pedido novo", async () => {
  const input = await h.request();
  ready(await run(input));
  await h.expire(input);
  await h.fx.rows(`select public.expire_pre_reservations()`);
  assert.ok((await h.reservation(input)).payment_hold_until);
  refused(await run(input), "CHECKOUT_PAYMENT_CHECK", undefined);
});

test("5: expirou enquanto o gateway respondia: o link é descartado", async () => {
  const input = await h.request();
  const slow = h.gateway.hold();
  const first = run(input);
  await slow.reached;
  await h.expire(input);
  slow.resolve();
  refused(await first, "CHECKOUT_CLOSED", "NEW_KEY");
  assert.equal((await h.reservation(input)).checkout_url, null);
});

test("pagamento confirmado durante a nova tentativa: nada é regravado e o cliente é avisado", async () => {
  const input = await h.request();
  h.gateway.failNext(TIMEOUT);
  await run(input);
  const slow = h.gateway.hold();
  const retry = run(input);
  await slow.reached;
  assert.equal(await h.pay(await h.reservation(input)), "CONFIRMED");
  slow.resolve();
  refused(await retry, "CHECKOUT_PAID", undefined);
  const row = await h.reservation(input);
  assert.deepEqual([row.status, row.checkout_url], ["CONFIRMED", null]);
  // Falhar também não mexe numa reserva paga; e reenviar, mesmo com outros dados, só avisa.
  refused(await run({ ...input, quantity: 4 }), "CHECKOUT_PAID", undefined);
});

test("turma cancelada, arquivada ou iniciada não devolve nem grava link; fechada para vendas continua pagável", async () => {
  for (const change of ["status = 'CANCELLED'", "status = 'ARCHIVED'", "starts_at = now() - interval '1 minute'"]) {
    const input = await h.request();
    ready(await run(input));
    await h.fx.rows(`update public.sessions set ${change} where id = $1::uuid`, [input.sessionId]);
    refused(await run(input), "CHECKOUT_CLOSED", "NEW_KEY");
    const during = await h.request();
    const slow = h.gateway.hold();
    const pending = run(during);
    await slow.reached;
    await h.fx.rows(`update public.sessions set ${change} where id = $1::uuid`, [during.sessionId]);
    slow.resolve();
    refused(await pending, "CHECKOUT_CLOSED", "NEW_KEY");
    assert.equal((await h.reservation(during)).checkout_url, null);
  }
  const closed = await h.request();
  ready(await run(closed));
  await h.fx.rows(`update public.sessions set status = 'CLOSED' where id = $1::uuid`, [closed.sessionId]);
  ready(await run(closed));
});

test("cancelada pela equipe enquanto o gateway responde: o link não é gravado nem entregue", async () => {
  const input = await h.request();
  const slow = h.gateway.hold();
  const pending = run(input);
  await slow.reached;
  await h.fx.call(`public.cancel_pre_reservation($1::uuid)`, [(await h.reservation(input)).id]);
  slow.resolve();
  refused(await pending, "CHECKOUT_CLOSED", "NEW_KEY");
  assert.deepEqual([(await h.reservation(input)).status, (await h.reservation(input)).checkout_url], ["CANCELLED", null]);
});

test("Stand-by: reserva paga aguardando nova turma, e já reagendada, nunca recebe outro link", async () => {
  const input = await h.request();
  ready(await run(input));
  const row = await h.reservation(input);
  assert.equal(await h.pay(row), "CONFIRMED");
  await h.fx.setStandby(row.id);
  refused(await run(input), "CHECKOUT_PAID", undefined);
  const target = await h.fx.makeSession(h.fx.IMERSAO.id, { price: 7_000 });
  await h.fx.reschedule(row.id, target);
  const calls = h.gateway.calls.length;
  refused(await run(input), "CHECKOUT_PAID", undefined);
  assert.equal(h.gateway.calls.length, calls);
  assert.equal((await h.reservation(input)).total_cents, 14_000);
});

test("valor: o link só é gravado e devolvido se custar exatamente o total da reserva", async () => {
  const during = await h.request();
  const slow = h.gateway.hold();
  const pending = run(during);
  await slow.reached;
  await h.fx.rows(`update public.reservations set unit_price_cents = 6000 where idempotency_key = $1::uuid`, [during.idempotencyKey]);
  slow.resolve();
  refused(await pending, "CHECKOUT_IN_PROGRESS", "SAME_KEY");
  assert.equal(ready(await run(during)).body.totalCents, 12_000);

  const later = await h.request();
  ready(await run(later));
  await h.fx.rows(`update public.reservations set unit_price_cents = 6000 where idempotency_key = $1::uuid`, [later.idempotencyKey]);
  refused(await run(later), "CHECKOUT_PAYMENT_CHECK", undefined);

  const odd = await h.request();
  const calls = h.gateway.calls.length;
  const broken = await run(odd, { ...h.ports, rpc: async (name, args) => {
    const result = await h.ports.rpc(name, args);
    return name === "begin_reservation_checkout" ? { ...result, data: { ...(result.data as object), totalCents: 14_001 } } : result;
  } });
  refused(broken, "CHECKOUT_FAILED", "NEW_KEY");
  assert.equal(h.gateway.calls.length, calls, "total que não fecha com quantidade × unitário não chega ao gateway");
});

test("reserva criada pelo fluxo anterior é compatível: com link devolve o dela; sem link gera um", async () => {
  const withLink = await h.request();
  const create = (input: typeof withLink) => h.fx.call(`public.create_pre_reservation($1::uuid, $2, $3, $4, $5, $6, '', $7::uuid)`, [input.sessionId, input.fullName, input.cpf, input.phone, input.email, input.quantity, input.idempotencyKey]);
  const old = await create(withLink);
  await h.fx.call(`public.attach_payment_checkout($1::uuid, 'INFINITEPAY', 'slug-antigo', 'https://checkout.teste/antigo')`, [old.reservationId]);
  assert.equal(ready(await run(withLink)).body.checkoutUrl, "https://checkout.teste/antigo");
  const without = await h.request();
  await create(without);
  ready(await run(without));
  assert.equal(await h.count(without.sessionId), 1);
});

test("webhook repetido: um evento de pagamento, um estado", async () => {
  const input = await h.request();
  ready(await run(input));
  const row = await h.reservation(input);
  for (let index = 0; index < 3; index += 1) await h.pay(row);
  const events = await h.fx.rows(`select 1 from public.payment_events where reservation_id = $1::uuid and event_type like 'PAYMENT_CONFIRMED%'`, [row.id]);
  assert.equal(events.length, 1);
  assert.equal((await h.reservation(input)).total_cents, 14_000);
});

test("pagamento de link incerto depois do prazo é reconciliado, nunca perdido em CANCELLED", async () => {
  const input = await h.request();
  h.gateway.failNext(TIMEOUT);
  await run(input);
  await h.expire(input);
  await h.fx.rows(`select public.expire_pre_reservations()`);
  const row = await h.reservation(input);
  assert.equal(row.status, "EXPIRED");
  assert.equal(await h.pay(row), "RECONCILED");
});

test("sem vaga: mesma recusa de antes, sem reserva nem chamada ao gateway", async () => {
  const input = await h.request({ quantity: 20 });
  ready(await run(input));
  const calls = h.gateway.calls.length;
  const other = await run({ ...(await h.request({ sessionId: input.sessionId, quantity: 1 })) });
  assert.equal(other.kind === "CREATION_ERROR" && /INSUFFICIENT_SPOTS/.test(other.message), true);
  assert.equal(h.gateway.calls.length, calls);
  assert.equal(await h.count(input.sessionId), 1);
});

test("reserva com cupom continua com o valor congelado ao retomar a chave com o mesmo cupom; sem o cupom é MISMATCH", async () => {
  await h.fx.rows(`update public.coupon_settings set min_charge_cents = 100`);
  await h.fx.call(`public.admin_create_coupon('c0000000-0000-4000-8000-000000000001'::uuid, 'RETOMA10', 10, 1, null, null, null, 'ALL_REGULAR', '{}'::uuid[], 'ACTIVE', null)`);
  const input = await h.request({ quantity: 1 });
  await h.fx.call(`public.create_pre_reservation_with_coupon($1::uuid, $2, $3, $4, $5, 1, '', $6::uuid, 'RETOMA10')`, [input.sessionId, input.fullName, input.cpf, input.phone, input.email, input.idempotencyKey]);
  refused(await run(input), "CHECKOUT_MISMATCH", "NEW_KEY");
  assert.equal(ready(await run({ ...input, couponCode: "retoma10" })).body.totalCents, 6_300);
  assert.equal(h.gateway.calls.at(-1)?.totalCents, 6_300);
});

test("sem a migration, o fluxo anterior assume; qualquer outro erro não cai nele", async () => {
  const input = await h.request();
  const missing = { ...h.ports, rpc: (name: string, args: Record<string, unknown>) => name === "begin_reservation_checkout" ? Promise.resolve({ data: null, error: { code: "PGRST202", message: "Could not find the function public.begin_reservation_checkout(...) in the schema cache" } }) : h.ports.rpc(name, args) };
  ready(await run(input, missing));
  h.admin.failRpc("begin_reservation_checkout", { code: "42883", message: "function digest(text, unknown) does not exist" });
  assert.equal((await run(await h.request())).kind, "CREATION_ERROR", "erro de dentro da função não cai no fluxo sem proteção");
  h.admin.failRpc("begin_reservation_checkout", { code: "57014", message: "statement timeout" });
  const calls = h.gateway.calls.length;
  assert.equal((await run(await h.request())).kind, "CREATION_ERROR");
  assert.equal(h.gateway.calls.length, calls);
});

test("só o servidor executa; a trilha não guarda link nem dado pessoal; motor financeiro intacto", async () => {
  for (const name of ["begin_reservation_checkout", "complete_reservation_checkout", "fail_reservation_checkout"]) {
    const row = await h.fx.one(`select has_function_privilege('anon', oid, 'execute') a, has_function_privilege('authenticated', oid, 'execute') b, has_function_privilege('service_role', oid, 'execute') s from pg_proc where proname = $1`, [name]);
    assert.deepEqual([row.a, row.b, row.s], [false, false, true], name);
  }
  const columns = await h.fx.rows(`select column_name from information_schema.columns where table_name = 'reservation_checkout_attempts' order by 1`);
  assert.deepEqual(columns.map((item) => item.column_name), ["created_at", "error_code", "finished_at", "id", "lease_until", "link_single_payment", "link_valid_until", "reservation_id", "status", "total_cents"]);
  const sql = source("supabase/migrations/202612020001_reservation_checkout_idempotency.sql");
  for (const name of ["create_pre_reservation", "confirm_reservation_payment", "reconcile_reservation_payment", "expire_pre_reservations", "attach_payment_checkout", "cancel_pre_reservation"]) {
    assert.doesNotMatch(sql, new RegExp(`function public\\.${name}\\s*\\(`), name);
  }
  assert.doesNotMatch(sql, /alter table public\.reservations|unit_price_cents|payment_events/);
  const route = source("app/api/reservations/route.ts");
  assert.match(route, /orderId: created\.reservationId,[\s\S]*?quantity: created\.quantity,\s+unitPriceCents: Math\.round\(created\.totalCents \/ created\.quantity\)/);
  // Etapa 2: só o código do cupom entra, atrás da variável; nenhum valor vem do navegador.
  assert.match(route, /couponFromReservationRequest\(body, isCouponsCheckoutEnabled\(\)\)/);
  assert.doesNotMatch(route, /totalCents: body|unitPriceCents: body|body\.(totalCents|unitPriceCents|percentOff|discount)/);
  // Etapa 3: `retry: NEW_KEY` vira o resultado CLOSED (`classifyAttempt`), que troca a chave.
  assert.match(source("components/reservation/reservation-form.tsx"), /outcome === "CLOSED" \|\| outcome === "NOT_CREATED"\) setIdempotencyKey\(crypto\.randomUUID\(\)\)/);
});

test("preflight, postcheck e rollback", async () => {
  const other = await fullDatabase();
  const run = async (path: string) => new Map((await other.query<Record<string, string>>(source(path))).rows.map((row) => [row.check_name, row]));
  const PRE = "supabase/diagnostics/reservation_checkout_preflight.sql", POST = "supabase/diagnostics/reservation_checkout_postcheck.sql";
  const ROLLBACK = source("supabase/rollback/202612020001_reservation_checkout_idempotency.rollback.sql");
  await other.exec(ROLLBACK);
  const before = await run(PRE);
  assert.equal(before.get("CHECKOUT_PREFLIGHT_OK")?.status, "OK", JSON.stringify([...before.values()]));
  assert.equal((await run(POST)).get("CHECKOUT_POSTCHECK_OK")?.status, "FALHOU");
  await other.exec(source("supabase/migrations/202612020001_reservation_checkout_idempotency.sql"));
  const after = await run(POST);
  assert.equal(after.get("CHECKOUT_POSTCHECK_OK")?.status, "OK", JSON.stringify([...after.values()]));
  for (const key of ["ASSINATURA_DAS_OUTRAS_FUNCOES", "IMPRESSAO_DAS_RESERVAS"]) assert.equal(after.get(key)?.result, before.get(key)?.result, key);
});
