/** Identificadores, fila e alertas de pagamento: RPCs reais, provedor real e gateway simulado. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { SupabaseClient } from "@supabase/supabase-js";
import { InfinitePayProvider } from "../lib/payments/infinitepay.ts";
import { confirmPayment } from "../lib/reservations/payment-confirmation.ts";
import { decide, reconcilePendingPayments } from "../lib/reservations/payment-reconciliation.ts";
import { fullDatabase } from "./support/full-database.ts";
import { createPgliteAdmin } from "./support/pglite-admin.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const db = await fullDatabase();
const pgl = createPgliteAdmin(db);
const fx = await rescheduleFixtures(async (sql, params = []) => (await db.query(sql, params)).rows as Row[]);
const admin = {
  rpc: (name: string, args: Record<string, unknown>) => pgl.client.rpc(name, args),
  from: (table: string) => ({ select: (columns: string) => ({ eq: (key: string, value: unknown) => ({
    maybeSingle: async () => ({ data: (await fx.rows(`select ${columns} from public.${table} where ${key}::text = $1`, [String(value)]))[0] ?? null, error: null }),
  }) }) }),
} as unknown as SupabaseClient;

/** Como a documentação oficial: só reconhece com order_nsu, transação e slug certos. */
const paid = new Map<string, { order: string; slug: string; cents: number }>();
let asked: Array<Record<string, string>> = [];
let down = false;
process.env.INFINITEPAY_HANDLE = "teste";
globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as Record<string, string>;
  asked.push(body);
  if (down) throw new TypeError("fetch failed");
  const hit = paid.get(body.transaction_nsu);
  const ok = hit && hit.order === body.order_nsu && hit.slug === body.slug;
  return new Response(JSON.stringify(ok ? { success: true, paid: true, amount: hit.cents, paid_amount: hit.cents } : { success: false, paid: false }), { status: 200 });
}) as typeof fetch;
const ports = { admin, provider: new InfinitePayProvider(), jobs: async () => undefined };
test.beforeEach(async () => { asked = []; down = false; await fx.rows(`update public.payment_references set state = 'EXHAUSTED' where state = 'PENDING'`); });

let seq = 0;
async function booking(capacity = 10) {
  seq += 1;
  const session = await fx.makeSession(fx.IMERSAO.id, { price: 7_000, capacity });
  const cpf = String(40_000_000_000 + seq);
  const made = await fx.call(`public.create_pre_reservation($1::uuid, $2, $3, $4, $5, 1, '', gen_random_uuid())`, [session, `Cliente Referencia ${seq}`, cpf, `+55619${cpf.slice(-8)}`, `ref${seq}@teste.local`]);
  // Como em produção: a criação do link não devolve o slug.
  await fx.call(`public.attach_payment_checkout($1::uuid, 'INFINITEPAY', '', 'https://checkout.teste/x')`, [made.reservationId]);
  return { id: made.reservationId as string, session };
}
const approve = (order: string, tx: string, cents = 7_000, slug = `S-${tx}`) => { paid.set(tx, { order, slug, cents }); };
const notice = (id: string, tx: string, extra: Record<string, unknown> = {}) => confirmPayment({ orderId: id, transactionId: tx, invoiceSlug: `S-${tx}`, payload: {}, ...extra } as Parameters<typeof confirmPayment>[0], ports);
const row = (id: string) => fx.one(`select * from public.reservations where id = $1::uuid`, [id]);
const refs = (id: string) => fx.rows(`select * from public.payment_references where reservation_id = $1::uuid order by first_seen_at, transaction_id`, [id]);
const due = (id: string) => fx.rows(`update public.payment_references set next_check_at = now() - interval '1 second' where reservation_id = $1::uuid and state = 'PENDING'`, [id]);
const elapse = (id: string, min: number) => fx.rows(`update public.reservations set created_at = created_at - make_interval(mins => $2::int), expires_at = expires_at - make_interval(mins => $2::int), original_expires_at = original_expires_at - make_interval(mins => $2::int), payment_hold_until = payment_hold_until - make_interval(mins => $2::int) where id = $1::uuid`, [id, min]);

test("caminhos de hoje: webhook confirma, repetido não duplica, retorno antes do webhook também confirma", async () => {
  const a = await booking(); approve(a.id, "A1");
  assert.equal((await notice(a.id, "A1")).outcome, "CONFIRMED");
  assert.equal((await notice(a.id, "A1")).outcome, "ALREADY_CONFIRMED");
  assert.equal((await fx.rows(`select 1 from public.payment_events where reservation_id = $1::uuid and event_type = 'PAYMENT_CONFIRMED'`, [a.id])).length, 1);
  const [ref] = await refs(a.id);
  assert.deepEqual([(await refs(a.id)).length, ref.state, ref.alert], [1, "APPROVED", null]);
  const b = await booking(); approve(b.id, "B1");
  assert.equal((await notice(b.id, "B1", { source: "RETURN_PAGE" })).outcome, "CONFIRMED");
  assert.equal((await notice(b.id, "B1")).outcome, "ALREADY_CONFIRMED");
  assert.equal((await refs(b.id))[0].first_source, "RETURN_PAGE");
});

test("1: aviso chegou antes do reconhecimento; a fila confirma depois, sem novo webhook", async () => {
  const a = await booking();
  const first = await notice(a.id, "C1");
  assert.deepEqual([first.outcome, first.retryable, first.definitivelyUnpaid], ["INCONCLUSIVE", true, false]);
  approve(a.id, "C1"); await due(a.id);
  assert.equal((await reconcilePendingPayments(3, ports)).confirmed, 1);
  assert.equal((await row(a.id)).status, "CONFIRMED");
});

test("1 e 2: sem transação ou slug não há consulta nem veredito", async () => {
  const a = await booking();
  const answer = await confirmPayment({ orderId: a.id, transactionId: "", invoiceSlug: "", payload: {} }, ports);
  assert.deepEqual([answer.outcome, answer.definitivelyUnpaid, asked.length], ["MISSING_IDENTIFIERS", false, 0]);
  assert.equal((await refs(a.id)).length, 0);
  await elapse(a.id, 121); await fx.rows(`select public.expire_pre_reservations()`);
  assert.equal((await reconcilePendingPayments(25, ports)).processed, 0);
  assert.equal(asked.length, 0, "reserva sem identificadores não gasta consulta");
});

test("2 e 3: resposta inconclusiva nunca libera a vaga; segura até o teto e depois fica registrada", async () => {
  assert.deepEqual([decide("INCONCLUSIVE"), decide("MISSING_IDENTIFIERS"), decide("PROVIDER_UNAVAILABLE")], ["HOLD", "HOLD", "HOLD"]);
  const a = await booking(1);
  await notice(a.id, "D1");
  await elapse(a.id, 121); await fx.rows(`select public.expire_pre_reservations()`);
  await due(a.id);
  const report = await reconcilePendingPayments(3, ports);
  assert.deepEqual([report.released, report.held], [0, 1]);
  assert.equal((await row(a.id)).status, "PRE_RESERVED");
  assert.notEqual((await row(a.id)).last_reconciliation_code, "NOT_PAID");
  await elapse(a.id, 400); await fx.rows(`select public.expire_pre_reservations()`);
  assert.equal((await row(a.id)).status, "EXPIRED");
  assert.equal((await fx.rows(`select 1 from public.payment_events where reservation_id = $1::uuid and event_type = 'PAYMENT_HOLD_EXHAUSTED'`, [a.id])).length, 1);
  // E, se o pagamento aparecer depois do prazo, ainda é recuperado.
  approve(a.id, "D1"); await due(a.id);
  assert.equal((await reconcilePendingPayments(3, ports)).confirmed, 1);
  assert.equal((await row(a.id)).status, "CONFIRMED");
});

test("4: consultar não renova a consulta; em 12 resultados sem certeza para e vira alerta", async () => {
  const a = await booking();
  await notice(a.id, "E1");
  const before = (await fx.rows(`select 1 from public.payment_events where reservation_id = $1::uuid`, [a.id])).length;
  let checks = 0;
  for (let round = 0; round < 40; round += 1) { await due(a.id); checks += (await reconcilePendingPayments(3, ports)).processed; }
  assert.equal(checks, 12);
  const [ref] = await refs(a.id);
  assert.deepEqual([ref.state, ref.alert, ref.attempts], ["EXHAUSTED", "UNRESOLVED", 12]);
  assert.equal((await fx.rows(`select 1 from public.payment_events where reservation_id = $1::uuid`, [a.id])).length, before, "a fila não fabrica sinal de pagamento");
  // Um aviso novo do gateway ainda confirma, e o alerta sai.
  approve(a.id, "E1");
  assert.equal((await notice(a.id, "E1")).outcome, "CONFIRMED");
  assert.deepEqual([(await refs(a.id))[0].state, (await refs(a.id))[0].alert], ["APPROVED", null]);
});

test("4: o intervalo cresce a cada tentativa", async () => {
  const a = await booking();
  await notice(a.id, "E9");
  const gaps: number[] = [];
  for (let round = 0; round < 8; round += 1) {
    await due(a.id); await reconcilePendingPayments(3, ports);
    gaps.push(Number((await fx.one(`select round(extract(epoch from (next_check_at - now())) / 60)::int as m from public.payment_references where reservation_id = $1::uuid`, [a.id])).m));
  }
  assert.deepEqual(gaps, [1, 2, 5, 10, 20, 40, 90, 180]);
});

test("5: centenas de antigas não escondem a reserva com vaga em jogo", async () => {
  const old = await booking();
  await fx.rows(`update public.reservations set status = 'EXPIRED', created_at = now() - interval '90 days', expires_at = now() - interval '89 days' where id = $1::uuid`, [old.id]);
  for (let index = 0; index < 30; index += 1) {
    const other = await booking();
    await fx.rows(`update public.reservations set status = 'EXPIRED', created_at = now() - interval '90 days', expires_at = now() - interval '89 days' where id = $1::uuid`, [other.id]);
    for (let n = 0; n < 10; n += 1) await fx.call(`public.record_payment_reference($1::uuid, $2, 'S', 'WEBHOOK')`, [other.id, `OLD-${index}-${n}`]);
  }
  await fx.rows(`update public.payment_references set next_check_at = now() - interval '80 days' where transaction_id like 'OLD-%'`);
  const fresh = await booking();
  await notice(fresh.id, "F1"); await due(fresh.id); asked = [];
  await reconcilePendingPayments(3, ports);
  assert.ok(asked.some((item) => item.transaction_nsu === "F1"));
  // E as antigas também andam, com teto: nenhuma passa de 12.
  for (let round = 0; round < 5; round += 1) await reconcilePendingPayments(25, ports);
  assert.ok(Number((await fx.one(`select count(*) as n from public.payment_references where transaction_id like 'OLD-%' and attempts = 1`)).n) >= 125, "quem foi menos consultado vem primeiro");
});

test("6: segunda transação aprovada na mesma reserva vira alerta; nada muda na reserva", async () => {
  const a = await booking(); approve(a.id, "G1"); approve(a.id, "G2");
  await notice(a.id, "G1");
  const before = await row(a.id);
  assert.equal((await notice(a.id, "G2")).outcome, "ALREADY_CONFIRMED");
  await due(a.id); await reconcilePendingPayments(3, ports);
  const second = (await refs(a.id)).find((item) => item.transaction_id === "G2");
  assert.deepEqual([second?.state, second?.alert, second?.charged_cents], ["APPROVED", "DUPLICATE_PAYMENT", 7_000]);
  assert.deepEqual(await row(a.id), before);
  await due(a.id);
  assert.equal((await reconcilePendingPayments(3, ports)).processed, 0, "resultado certo sai da fila");
});

test("6: transação inventada numa reserva confirmada não vira alerta de duplicidade", async () => {
  const a = await booking(); approve(a.id, "H1");
  await notice(a.id, "H1"); await notice(a.id, "FALSA", { source: "RETURN_PAGE" });
  await due(a.id); await reconcilePendingPayments(3, ports);
  assert.equal((await refs(a.id)).find((item) => item.transaction_id === "FALSA")?.alert, null);
});

test("cancelada: pagamento que não confirmou vira alerta; o que já tinha confirmado não", async () => {
  const a = await booking();
  await fx.call(`public.cancel_pre_reservation($1::uuid)`, [a.id]);
  approve(a.id, "I1");
  assert.equal((await notice(a.id, "I1")).outcome, "CANCELLED");
  await due(a.id); await reconcilePendingPayments(3, ports);
  assert.equal((await refs(a.id))[0].alert, "PAID_CANCELLED");
  assert.equal((await row(a.id)).status, "CANCELLED");
  // Como a 62ABB80331: paga, confirmada, cancelada depois, e o cliente reabre o retorno.
  const b = await booking(); approve(b.id, "I2");
  await notice(b.id, "I2");
  await fx.call(`public.admin_cancel_reservation($1::uuid, $2::uuid, 'Desistência')`, [ADMIN, b.id]);
  await notice(b.id, "I2", { source: "RETURN_PAGE" });
  assert.deepEqual([(await refs(b.id)).length, (await refs(b.id))[0].alert], [1, null]);
});

test("Stand-by: segunda transação alerta, sem mexer na reserva; reagendamento segue normal", async () => {
  const a = await booking(); approve(a.id, "J1"); approve(a.id, "J2");
  await notice(a.id, "J1"); await fx.setStandby(a.id);
  assert.equal((await notice(a.id, "J2")).outcome, "AWAITING_RESCHEDULE");
  await due(a.id); await reconcilePendingPayments(3, ports);
  assert.equal((await refs(a.id)).find((item) => item.transaction_id === "J2")?.alert, "DUPLICATE_PAYMENT");
  assert.equal((await row(a.id)).status, "AWAITING_RESCHEDULE");
  await fx.reschedule(a.id, await fx.makeSession(fx.IMERSAO.id, { price: 7_000 }));
  assert.equal((await row(a.id)).status, "CONFIRMED");
});

test("confirmada à mão e paga no link: alerta próprio", async () => {
  const a = await booking();
  await fx.call(`public.admin_confirm_reservation($1::uuid, $2::uuid, 'Pix por fora')`, [ADMIN, a.id]);
  approve(a.id, "K1"); await notice(a.id, "K1"); await due(a.id); await reconcilePendingPayments(3, ports);
  assert.equal((await refs(a.id))[0].alert, "PAID_AND_MANUAL");
});

test("pago após lotar: alerta, sem overbooking; valor menor: alerta, sem confirmar", async () => {
  const a = await booking(1);
  await fx.rows(`update public.reservations set status = 'EXPIRED', created_at = now() - interval '4 hours', expires_at = now() - interval '1 hour' where id = $1::uuid`, [a.id]);
  await fx.reserve(a.session, 1);
  approve(a.id, "L1");
  assert.equal((await notice(a.id, "L1")).outcome, "NO_CAPACITY");
  assert.equal((await refs(a.id))[0].alert, "PAID_NOT_CONFIRMED");
  const b = await booking(); approve(b.id, "L2", 100);
  assert.equal((await notice(b.id, "L2")).outcome, "AMOUNT_MISMATCH");
  assert.deepEqual([(await refs(b.id))[0].alert, (await row(b.id)).status], ["AMOUNT_MISMATCH", "PRE_RESERVED"]);
});

test("gateway fora do ar: guarda o par, segura a vaga e confirma quando voltar", async () => {
  const a = await booking(); approve(a.id, "M1"); down = true;
  assert.equal((await notice(a.id, "M1")).outcome, "PROVIDER_UNAVAILABLE");
  assert.deepEqual([(await refs(a.id))[0].state, (await refs(a.id))[0].last_verdict], ["PENDING", "ERROR"]);
  down = false; await due(a.id);
  assert.equal((await reconcilePendingPayments(3, ports)).confirmed, 1);
});

test("sem a migration: webhook confirma como hoje e a fila fica desligada", async () => {
  const a = await booking(); approve(a.id, "N1");
  const old = { ...ports, admin: { ...admin, rpc: (name: string, args: Record<string, unknown>) => /payment_reference/.test(name) ? Promise.resolve({ data: null, error: { code: "PGRST202", message: "Could not find the function" } }) : pgl.client.rpc(name, args) } as unknown as SupabaseClient };
  assert.equal((await confirmPayment({ orderId: a.id, transactionId: "N1", invoiceSlug: "S-N1", payload: {} }, old)).outcome, "CONFIRMED");
  assert.equal((await reconcilePendingPayments(3, old)).outcome, "DISABLED");
});

test("entrada pública: valores estranhos são recusados e cada reserva guarda no máximo 10 pares", async () => {
  const a = await booking();
  for (const [tx, slug] of [["", "S"], ["T", ""], ["a b", "S"], ["x".repeat(129), "S"], ["T';drop", "S"]]) {
    assert.equal(await fx.call(`public.record_payment_reference($1::uuid, $2, $3, 'WEBHOOK')`, [a.id, tx, slug]), null);
  }
  for (let index = 0; index < 15; index += 1) await fx.call(`public.record_payment_reference($1::uuid, $2, 'S', 'RETURN_PAGE')`, [a.id, `SPAM-${index}`]);
  assert.equal((await refs(a.id)).length, 10);
  // Mesmo com o teto cheio, o aviso verdadeiro confirma.
  approve(a.id, "REAL");
  assert.equal((await notice(a.id, "REAL")).outcome, "CONFIRMED");
});

test("alertas: equipe lê, só ADMIN registra, com nota e auditoria; instrutor não vê", async () => {
  const a = await booking(); approve(a.id, "O1"); approve(a.id, "O2");
  await notice(a.id, "O1"); await notice(a.id, "O2"); await due(a.id); await reconcilePendingPayments(3, ports);
  const list = await fx.call(`public.admin_list_payment_alerts($1::uuid)`, [ADMIN]);
  const item = list.find((entry: Row) => entry.reservationId === a.id);
  assert.equal(item.alert, "DUPLICATE_PAYMENT");
  assert.doesNotMatch(JSON.stringify(list), /cpf|email|phone|full_?name|Cliente Referencia/i);
  await assert.rejects(fx.call(`public.admin_list_payment_alerts($1::uuid)`, [INSTRUCTOR]), /ADMIN_FORBIDDEN/);
  await assert.rejects(fx.call(`public.admin_resolve_payment_alert($1::uuid, $2::uuid, 'ok ok')`, [INSTRUCTOR, item.id]), /ADMIN_FORBIDDEN/);
  await assert.rejects(fx.call(`public.admin_resolve_payment_alert($1::uuid, $2::uuid, ' ')`, [ADMIN, item.id]), /REASON_REQUIRED/);
  const before = await row(a.id);
  assert.equal(await fx.call(`public.admin_resolve_payment_alert($1::uuid, $2::uuid, 'Estornado no app')`, [ADMIN, item.id]), true);
  assert.equal(await fx.call(`public.admin_resolve_payment_alert($1::uuid, $2::uuid, 'Estornado no app')`, [ADMIN, item.id]), false);
  assert.deepEqual(await row(a.id), before);
  assert.equal((await fx.rows(`select 1 from public.admin_audit_log where action = 'PAYMENT_ALERT_RESOLVED' and entity_id = $1::uuid`, [a.id])).length, 1);
});

test("migration só cria objetos; funções fechadas; preflight, postcheck e rollback", async () => {
  const sql = source("supabase/migrations/202612030001_payment_references.sql").replace(/--[^\n]*/g, "");
  assert.doesNotMatch(sql, /alter table public\.(reservations|payment_events)|update public\.(reservations|payment_events)|insert into public\.payment_events|delete from/i);
  for (const name of ["confirm_reservation_payment", "reconcile_reservation_payment", "expire_pre_reservations", "create_pre_reservation"]) assert.doesNotMatch(sql, new RegExp(`function public\\.${name}\\(`));
  const other = await fullDatabase();
  const run = async (path: string) => new Map((await other.query<Row>(source(path))).rows.map((item) => [item.check_name, item]));
  const PRE = "supabase/diagnostics/payment_references_preflight.sql", POST = "supabase/diagnostics/payment_references_postcheck.sql";
  const rollback = source("supabase/rollback/202612030001_payment_references.rollback.sql");
  await other.exec(rollback);
  const before = await run(PRE);
  assert.equal(before.get("PAYMENT_REFERENCES_PREFLIGHT_OK")?.status, "OK");
  assert.equal((await run(POST)).get("PAYMENT_REFERENCES_POSTCHECK_OK")?.status, "FALHOU");
  await other.exec(source("supabase/migrations/202612030001_payment_references.sql"));
  const after = await run(POST);
  assert.equal(after.get("PAYMENT_REFERENCES_POSTCHECK_OK")?.status, "OK", JSON.stringify([...after.values()]));
  assert.equal(after.get("ASSINATURA_DAS_OUTRAS_FUNCOES")?.result, before.get("ASSINATURA_DAS_OUTRAS_FUNCOES")?.result);
});

test("relatório de extrato: só leitura, sem dado pessoal, sem afirmar pagamento", async () => {
  const sql = source("supabase/diagnostics/payment_statement_comparison.sql");
  const bare = sql.replace(/--[^\n]*/g, "");
  assert.doesNotMatch(bare, /\b(insert|update|delete|alter|drop|create)\b|full_name|email|phone|cpf/i);
  const result = (await db.query<Row>(bare)).rows;
  assert.ok(result.length > 0);
  assert.ok(result.every((item) => /^(Paga e cancelada|Mais de uma|Transação conhecida|Confirmada à mão|Expirada)/.test(item.conferir)));
});

test("painel: falha de leitura não parece 'sem alertas', nada afirma 'não pago', e resolver é só de ADMIN", () => {
  const page = source("app/admin/page.tsx");
  assert.match(page, /listPaymentAlerts\(context\.profile\.userId\)\.catch\(\(\) => null\)/);
  assert.match(page, /unavailable=\{paymentAlerts === null\} canResolve=\{context\.profile\.role === "ADMIN"\}/);
  for (const path of ["components/admin/status-badge.tsx", "app/admin/reservas/page.tsx"]) assert.doesNotMatch(source(path), /["> ]Não pago["<]/, path);
  assert.match(source("app/admin/reservas/[reservationId]/page.tsx"), /Isso não prova que o cliente não pagou/);
  const route = source("app/api/admin/payments/alerts/[alertId]/resolve/route.ts");
  const order = ["isSameOriginRequest(request)", "await authorizeAdminApi()", 'role !== "ADMIN"', "isUuid(alertId)", "admin_resolve_payment_alert"].map((item) => route.indexOf(item));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every((item) => item > 0));
  assert.doesNotMatch(route, /confirm_reservation|cancel_reservation|from\("/);
});

test("trilha: consulta inconclusiva guarda o que o gateway respondeu, sem dado sensível", async () => {
  const a = await booking();
  await notice(a.id, "Z1");
  const log = await fx.one(`select payload from public.payment_webhook_log where order_id::text = $1 and step = 'PAYMENT_NOT_APPROVED' order by received_at desc limit 1`, [a.id]);
  assert.deepEqual([log.payload.inconclusive, log.payload.gateway.paid, log.payload.gateway.success], [true, false, false]);
  assert.doesNotMatch(JSON.stringify(log.payload), /handle"\s*:\s*"teste|@|cpf"/i);
});

test("resultado que nunca foi gravado: para em 12, com alerta, e não em silêncio", async () => {
  const a = await booking();
  const id = await fx.call(`public.record_payment_reference($1::uuid, 'ST1', 'S-ST1', 'WEBHOOK')`, [a.id]);
  for (let round = 0; round < 12; round += 1) {
    await due(a.id);
    assert.equal((await fx.rows(`select * from public.claim_payment_references(25)`)).filter((item) => item.reference_id === id).length, 1);
  }
  await due(a.id);
  assert.equal((await fx.rows(`select * from public.claim_payment_references(25)`)).filter((item) => item.reference_id === id).length, 0);
  assert.deepEqual([(await refs(a.id))[0].state, (await refs(a.id))[0].alert], ["EXHAUSTED", "UNRESOLVED"]);
});

test("concessão: quem já foi entregue não é entregue de novo antes de 5 minutos", async () => {
  const a = await booking();
  const id = await fx.call(`public.record_payment_reference($1::uuid, 'CL1', 'S-CL1', 'WEBHOOK')`, [a.id]);
  await due(a.id);
  const mine = async () => (await fx.rows(`select * from public.claim_payment_references(25)`)).filter((item) => item.reference_id === id).length;
  assert.deepEqual([await mine(), await mine()], [1, 0]);
});

test("histórico anterior à migration: reabrir o retorno não gera consulta nem alerta; outra transação alerta", async () => {
  const a = await booking(); approve(a.id, "HI1"); approve(a.id, "HI2");
  await fx.call(`public.confirm_reservation_payment($1::uuid, 'INFINITEPAY', 'HI1', 7000, '', '{}'::jsonb)`, [a.id]);
  await notice(a.id, "HI1", { source: "RETURN_PAGE" });
  assert.deepEqual([(await refs(a.id))[0].state, asked.length], ["APPROVED", 0]);
  await fx.rows(`delete from public.payment_references where reservation_id = $1::uuid`, [a.id]);
  await notice(a.id, "HI2"); await due(a.id); await reconcilePendingPayments(3, ports);
  assert.equal((await refs(a.id))[0].alert, "DUPLICATE_PAYMENT");
});

test("resultado aprovado não é rebaixado por nenhum outro, em qualquer ordem", async () => {
  const a = await booking();
  const id = await fx.call(`public.record_payment_reference($1::uuid, 'OK1', 'S-OK1', 'WEBHOOK')`, [a.id]);
  await fx.call(`public.settle_payment_reference($1::uuid, 'APPROVED', 7000)`, [id]);
  const before = (await refs(a.id))[0];
  for (const verdict of ["MISMATCH", "INCONCLUSIVE", "ERROR", "APPROVED"]) await fx.call(`public.settle_payment_reference($1::uuid, $2, null)`, [id, verdict]);
  assert.deepEqual((await refs(a.id))[0], before);
});
