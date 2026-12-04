/**
 * Estornos registrados pelo administrador principal (Correção B): RPCs reais,
 * provedor real e gateway simulado que, como a InfinitePay real (T7), continua
 * dizendo paid=true depois de um estorno.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { SupabaseClient } from "@supabase/supabase-js";
import { parseReaisToCents, parseRefundInput, parseVoidInput, refundDatabaseError } from "../lib/admin/refunds.ts";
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

const paid = new Map<string, { order: string; cents: number }>();
process.env.INFINITEPAY_HANDLE = "teste";
globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as Record<string, string>;
  const hit = paid.get(body.transaction_nsu);
  const ok = hit && hit.order === body.order_nsu && body.slug === `S-${body.transaction_nsu}`;
  return new Response(JSON.stringify(ok ? { success: true, paid: true, amount: hit.cents, paid_amount: hit.cents } : { success: false, paid: false }), { status: 200 });
}) as typeof fetch;
let jobs: string[] = [];
const ports = { admin, provider: new InfinitePayProvider(), jobs: async (id: string) => { jobs.push(id); } };
test.beforeEach(async () => { jobs = []; await fx.rows(`update public.payment_references set state = 'EXHAUSTED' where state = 'PENDING'`); });

let seq = 0;
async function booking(capacity = 10) {
  seq += 1;
  const session = await fx.makeSession(fx.IMERSAO.id, { price: 7_000, capacity });
  const cpf = String(61_000_000_000 + seq);
  const made = await fx.call(`public.create_pre_reservation($1::uuid, $2, $3, $4, $5, 1, '', gen_random_uuid())`, [session, `Cliente Estorno ${seq}`, cpf, `+55619${cpf.slice(-8)}`, `estorno${seq}@teste.local`]);
  await fx.call(`public.attach_payment_checkout($1::uuid, 'INFINITEPAY', '', 'https://checkout.teste/x')`, [made.reservationId]);
  return { id: made.reservationId as string, session };
}
const approve = (order: string, tx: string, cents = 7_000) => { paid.set(tx, { order, cents }); };
const notice = (id: string, tx: string) => confirmPayment({ orderId: id, transactionId: tx, invoiceSlug: `S-${tx}`, payload: {} } as Parameters<typeof confirmPayment>[0], ports);
const row = (id: string) => fx.one(`select * from public.reservations where id = $1::uuid`, [id]);
const key = () => crypto.randomUUID();
const record = (id: string, tx: string, cents: number, options: { actor?: string; confirm?: number; at?: string; key?: string; evidence?: string } = {}) =>
  fx.call(`public.admin_record_payment_refund($1::uuid, $2::uuid, $3, $4, $5, $6::timestamptz, 'cliente pediu reembolso', $7, $8::uuid)`,
    [options.actor ?? ADMIN, id, tx, cents, options.confirm ?? cents, options.at ?? new Date().toISOString(), options.evidence ?? "Suas vendas: estorno conferido", options.key ?? key()]);
const voidRefund = (refundId: string, k = key(), actor = ADMIN) => fx.call(`public.admin_void_payment_refund($1::uuid, $2::uuid, 'registrado por engano', $3::uuid)`, [actor, refundId, k]);
const payments = async (id: string) => (await fx.call(`public.admin_reservation_payments($1::uuid, $2::uuid)`, [ADMIN, id])) as { refundState: string; payments: Array<Record<string, unknown>>; refunds: Array<Record<string, unknown>> };
const summary = async () => (await fx.call(`public.admin_payment_cash_summary($1::uuid, 200)`, [ADMIN])) as Record<string, unknown> & { loose: Array<Record<string, unknown>>; confirmedFullyRefunded: Array<Record<string, unknown>> };
const startSession = (session: string) => fx.rows(`update public.sessions set starts_at = now() - interval '5 minutes' where id = $1::uuid`, [session]);

async function paidAndConfirmed(tx: string) {
  const b = await booking(); approve(b.id, tx);
  assert.equal((await notice(b.id, tx)).outcome, "CONFIRMED");
  return b;
}

test("registro: só o administrador principal, com valor confirmado, comprovante e auditoria", async () => {
  const b = await paidAndConfirmed("RF1");
  await assert.rejects(() => record(b.id, "RF1", 7_000, { actor: INSTRUCTOR }), /ADMIN_FORBIDDEN/);
  await assert.rejects(() => record(b.id, "RF1", 7_000, { confirm: 700 }), /AMOUNT_NOT_CONFIRMED/);
  await assert.rejects(() => record(b.id, "RF1", 7_001), /REFUND_EXCEEDS_PAYMENT/);
  await assert.rejects(() => record(b.id, "OUTRA", 100), /TRANSACTION_NOT_IN_RESERVATION/);
  await assert.rejects(() => record(b.id, "RF1", 100, { at: new Date(Date.now() + 3_600_000).toISOString() }), /INVALID_REFUND_DATE/);
  await assert.rejects(() => record(b.id, "RF1", 100, { at: "2026-01-01T00:00:00Z" }), /REFUND_BEFORE_PAYMENT/);
  await assert.rejects(() => record(b.id, "RF1", 100, { evidence: " " }), /EVIDENCE_REQUIRED/);
  const done = await record(b.id, "RF1", 7_000);
  assert.equal(done.duplicate, false);
  const audit = await fx.one(`select action, reason, metadata from public.admin_audit_log where entity_id = $1::uuid and action = 'PAYMENT_REFUND_RECORDED'`, [b.id]);
  assert.equal((audit.metadata as Record<string, unknown>).amountCents, 7_000);
  assert.equal((audit.metadata as Record<string, unknown>).transactionId, "RF1");
  const original = await fx.rows(`select 1 from public.payment_events where reservation_id = $1::uuid and event_type = 'PAYMENT_CONFIRMED'`, [b.id]);
  assert.equal(original.length, 1, "o pagamento original continua no histórico");
  assert.equal((await row(b.id)).status, "CONFIRMED", "registrar estorno não cancela a reserva");
  assert.equal((await payments(b.id)).refundState, "FULL");
});

test("idempotência: a mesma chave não duplica; com dados diferentes, recusa", async () => {
  const b = await paidAndConfirmed("RF2");
  const k = key();
  const first = await record(b.id, "RF2", 3_000, { key: k });
  const again = await record(b.id, "RF2", 3_000, { key: k });
  assert.deepEqual([first.id, again.duplicate], [again.id, true]);
  await assert.rejects(() => record(b.id, "RF2", 2_000, { key: k }), /IDEMPOTENCY_CONFLICT/);
  assert.equal((await fx.rows(`select 1 from public.payment_refunds where reservation_id = $1::uuid`, [b.id])).length, 1);
});

test("estorno parcial, depois o restante; acima do pago, recusa; anular libera de novo", async () => {
  const b = await paidAndConfirmed("RF3");
  const part = await record(b.id, "RF3", 2_000);
  assert.equal((await payments(b.id)).refundState, "PARTIAL");
  await assert.rejects(() => record(b.id, "RF3", 5_001), /REFUND_EXCEEDS_PAYMENT/);
  await record(b.id, "RF3", 5_000);
  assert.equal((await payments(b.id)).refundState, "FULL");
  await voidRefund(part.id as string);
  await assert.rejects(() => voidRefund(part.id as string), /REFUND_ALREADY_VOIDED/);
  const view = await payments(b.id);
  assert.equal(view.refundState, "PARTIAL");
  assert.equal(view.refunds.length, 3, "o registro anulado e a anulação ficam no histórico");
  assert.equal(view.refunds.filter((item) => item.voided).length, 1);
  await record(b.id, "RF3", 2_000);
  assert.equal((await payments(b.id)).refundState, "FULL");
  assert.equal((await fx.rows(`select 1 from public.admin_audit_log where entity_id = $1::uuid and action = 'PAYMENT_REFUND_VOIDED'`, [b.id])).length, 1);
});

test("só acrescenta: update, delete e truncate são recusados até para a service role", async () => {
  const b = await paidAndConfirmed("RF4");
  const done = await record(b.id, "RF4", 7_000);
  await assert.rejects(() => fx.rows(`update public.payment_refunds set amount_cents = 1 where id = $1::uuid`, [done.id]), /APPEND_ONLY/);
  await assert.rejects(() => fx.rows(`delete from public.payment_refunds where id = $1::uuid`, [done.id]), /APPEND_ONLY/);
  await assert.rejects(() => fx.rows(`truncate public.payment_refunds`), /APPEND_ONLY/);
  const grants = await fx.one(`select has_table_privilege('anon', 'public.payment_refunds', 'select') a, has_table_privilege('authenticated', 'public.payment_refunds', 'select') b, has_table_privilege('service_role', 'public.payment_refunds', 'select') c`);
  assert.deepEqual([grants.a, grants.b, grants.c], [false, false, false]);
});

test("paid=true depois do estorno não confirma: pré-reserva, expirada e fila", async () => {
  // Pagamento depois do início: registrado, não confirmado. Estorno registrado.
  const a = await booking(); approve(a.id, "RF5");
  await startSession(a.session);
  assert.equal((await notice(a.id, "RF5")).outcome, "SESSION_STARTED");
  assert.equal(await fx.one(`select public.payment_review_reason($1::uuid) r`, [a.id]).then((r) => r.r), "PAID_AFTER_SESSION_START");
  await record(a.id, "RF5", 7_000);
  assert.equal((await fx.one(`select public.payment_review_reason($1::uuid) r`, [a.id])).r, null, "tudo devolvido: sai da revisão");
  // A turma é adiada e o gateway ainda diz "pago": mesmo assim não confirma.
  await fx.rows(`update public.sessions set starts_at = now() + interval '3 days' where id = $1::uuid`, [a.session]);
  const again = await notice(a.id, "RF5");
  assert.deepEqual([again.outcome, again.confirmed], ["REFUNDED", false]);
  assert.notEqual((await row(a.id)).status, "CONFIRMED");
  assert.equal(jobs.length, 0);
  assert.equal((await fx.rows(`select 1 from public.payment_events where reservation_id = $1::uuid and event_type = 'PAYMENT_REFUNDED_NOT_CONFIRMED'`, [a.id])).length, 1);
  assert.equal(decide("REFUNDED"), "INCIDENT");

  // Transação vista com consulta inconclusiva, estornada no app e registrada antes de verificar.
  const b = await booking();
  assert.equal((await notice(b.id, "RF6")).outcome, "INCONCLUSIVE");
  assert.equal((await payments(b.id)).payments.find((p) => p.transactionId === "RF6")?.origin, "PAYMENT_REFERENCE_PENDING");
  await record(b.id, "RF6", 7_000);
  approve(b.id, "RF6");
  await fx.rows(`update public.payment_references set next_check_at = now() - interval '1 second' where reservation_id = $1::uuid`, [b.id]);
  const report = await reconcilePendingPayments(3, ports);
  assert.equal(report.confirmed, 0);
  assert.notEqual((await row(b.id)).status, "CONFIRMED");
  const [ref] = await fx.rows(`select state, alert from public.payment_references where reservation_id = $1::uuid`, [b.id]);
  assert.deepEqual([ref.state, ref.alert], ["APPROVED", null], "sem alerta para transação já estornada");
});

test("segundo pagamento: o alerta de duplicidade some quando o estorno total é registrado", async () => {
  const b = await paidAndConfirmed("RF7");
  approve(b.id, "RF7B");
  await notice(b.id, "RF7B");
  await fx.rows(`update public.payment_references set next_check_at = now() - interval '1 second' where reservation_id = $1::uuid and transaction_id = 'RF7B'`, [b.id]);
  await reconcilePendingPayments(3, ports);
  const before = await fx.one(`select alert, resolved_at from public.payment_references where reservation_id = $1::uuid and transaction_id = 'RF7B'`, [b.id]);
  assert.equal(before.alert, "DUPLICATE_PAYMENT");
  assert.equal(before.resolved_at, null);
  const view = await payments(b.id);
  assert.deepEqual(view.payments.map((p) => [p.transactionId, p.origin]).sort(), [["RF7", "PAYMENT_CONFIRMED"], ["RF7B", "PAYMENT_REFERENCE_APPROVED"]]);
  await record(b.id, "RF7B", 7_000);
  const after = await fx.one(`select alert, resolved_at, resolution from public.payment_references where reservation_id = $1::uuid and transaction_id = 'RF7B'`, [b.id]);
  assert.ok(after.resolved_at);
  assert.match(String(after.resolution), /^Estorno registrado/);
  assert.equal((await payments(b.id)).refundState, "PARTIAL", "o pagamento que confirmou continua sem estorno");
  assert.equal((await row(b.id)).status, "CONFIRMED");
});

test("caixa: bruto, estornos, líquido, sem destino e confirmada com tudo estornado", async () => {
  const before = await summary();
  const kept = await paidAndConfirmed("RF8");
  const gone = await paidAndConfirmed("RF9");
  await fx.call(`public.admin_cancel_reservation($1::uuid, $2::uuid, 'cliente desistiu')`, [ADMIN, gone.id]);
  const mid = await summary();
  assert.equal(Number(mid.grossCents) - Number(before.grossCents), 14_000);
  assert.ok(mid.loose.some((item) => item.reservationId === gone.id), "cancelada e paga, sem estorno: aparece para conferir");
  assert.ok(!mid.loose.some((item) => item.reservationId === kept.id));
  await record(gone.id, "RF9", 7_000);
  await record(kept.id, "RF8", 7_000);
  const after = await summary();
  assert.equal(Number(after.grossCents), Number(mid.grossCents), "o bruto não muda: o pagamento original continua");
  assert.equal(Number(after.refundedCents) - Number(mid.refundedCents), 14_000);
  assert.equal(Number(after.netCents), Number(after.grossCents) - Number(after.refundedCents));
  assert.ok(!after.loose.some((item) => item.reservationId === gone.id));
  assert.ok(after.confirmedFullyRefunded.some((item) => item.reservationId === kept.id), "confirmada com tudo estornado pede cancelamento");
});

test("remarcação: pagamento após o início confirmado pelo painel conta uma vez; cortesia manual fica fora do bruto", async () => {
  const before = await summary();
  // Pagou depois do início; a equipe remarca e confirma pelo painel (evento 'manual-<uuid>').
  const late = await booking(); approve(late.id, "RF20");
  await startSession(late.session);
  assert.equal((await notice(late.id, "RF20")).outcome, "SESSION_STARTED");
  await fx.rows(`update public.sessions set starts_at = now() + interval '3 days' where id = $1::uuid`, [late.session]);
  await fx.call(`public.admin_confirm_reservation($1::uuid, $2::uuid, 'remarcado com o cliente')`, [ADMIN, late.id]);
  assert.equal((await row(late.id)).status, "CONFIRMED");
  // Cortesia: confirmada pelo painel sem nenhum pagamento online.
  const gift = await booking();
  await fx.call(`public.admin_confirm_reservation($1::uuid, $2::uuid, 'cortesia')`, [ADMIN, gift.id]);
  const mid = await summary();
  assert.equal(Number(mid.grossCents) - Number(before.grossCents), 7_000, "o pagamento tardio entra uma vez; a confirmação manual não é dinheiro");
  assert.ok(!mid.loose.some((item) => item.reservationId === late.id), "o pagamento tardio sustenta a reserva remarcada");
  assert.ok(!mid.loose.some((item) => item.reservationId === gift.id));
  assert.equal(Number(mid.manualOnlyCount) - Number(before.manualOnlyCount), 1);
  const view = await payments(late.id);
  assert.deepEqual(view.payments.map((p) => p.transactionId), ["RF20"], "só a transação real pode receber estorno");
  await assert.rejects(() => record(gift.id, "manual-qualquer", 7_000), /TRANSACTION_NOT_IN_RESERVATION/);
  // Registrar e anular não mexem na reserva.
  const snapshot = JSON.stringify(await row(late.id));
  const made = await record(late.id, "RF20", 7_000);
  assert.equal((await payments(late.id)).refundState, "FULL");
  assert.ok((await summary()).confirmedFullyRefunded.some((item) => item.reservationId === late.id));
  await voidRefund(made.id as string);
  assert.equal(JSON.stringify(await row(late.id)), snapshot, "a reserva fica exatamente como estava");
  assert.equal((await payments(late.id)).refundState, "NONE");
});

test("caixa com estorno parcial e anulação: bruto fixo, estornado e líquido acompanham", async () => {
  const b = await paidAndConfirmed("RF30");
  const base = await summary();
  const part = await record(b.id, "RF30", 2_500);
  let now = await summary();
  assert.deepEqual([Number(now.grossCents) - Number(base.grossCents), Number(now.refundedCents) - Number(base.refundedCents), Number(now.netCents) - Number(base.netCents)], [0, 2_500, -2_500]);
  assert.ok(!now.loose.some((item) => item.reservationId === b.id), "parcial numa confirmada: continua sustentando a reserva");
  await voidRefund(part.id as string);
  now = await summary();
  assert.deepEqual([Number(now.grossCents), Number(now.refundedCents), Number(now.netCents)], [Number(base.grossCents), Number(base.refundedCents), Number(base.netCents)], "anulado não conta");
  await record(b.id, "RF30", 7_000);
  now = await summary();
  assert.equal(Number(now.refundedCents) - Number(base.refundedCents), 7_000);
  assert.equal(Number(now.netCents), Number(now.grossCents) - Number(now.refundedCents));
});

test("webhook: 200 só para resultado tratado e gravado; falha de banco continua 503 (reenvio)", async () => {
  const route = source("app/api/payments/infinitepay/webhook/route.ts");
  assert.match(route, /if \(outcome === "PROVIDER_UNAVAILABLE" \|\| outcome === "INCONCLUSIVE"\) return 503;/);
  const flow = source("lib/reservations/payment-confirmation.ts");
  // Erro na RPC de reconciliação (nada gravado) vira PROVIDER_UNAVAILABLE, portanto 503.
  assert.match(flow, /if \(reconciliation\.error\) \{[\s\S]*?return result\("PROVIDER_UNAVAILABLE"\);/);
  // REFUNDED só sai depois de o banco gravar o evento e a referência, na mesma transação.
  const a = await booking();
  assert.equal((await notice(a.id, "RF31")).outcome, "INCONCLUSIVE", "sem resposta certa: 503, a InfinitePay reenvia");
  await record(a.id, "RF31", 7_000);
  approve(a.id, "RF31");
  const done = await notice(a.id, "RF31");
  assert.deepEqual([done.outcome, done.retryable, done.confirmed], ["REFUNDED", false, false], "tratado: 200");
  assert.equal((await fx.rows(`select 1 from public.payment_events where provider_event_id = 'RF31:refunded'`)).length, 1, "gravado antes da resposta");
  const [ref] = await fx.rows(`select state from public.payment_references where reservation_id = $1::uuid and transaction_id = 'RF31'`, [a.id]);
  assert.equal(ref.state, "APPROVED", "a transação fica guardada para conferência");
});

test("leitura exige administrador; funções fechadas para a API pública", async () => {
  await assert.rejects(() => fx.call(`public.admin_payment_cash_summary($1::uuid, 10)`, [INSTRUCTOR]), /ADMIN_FORBIDDEN/);
  for (const fn of [
    "payment_ledger_entries(uuid)", "payment_refunded_cents(uuid,text)", "reservation_refund_state(uuid)",
    "admin_record_payment_refund(uuid,uuid,text,integer,integer,timestamptz,text,text,uuid)", "admin_void_payment_refund(uuid,uuid,text,uuid)",
    "admin_reservation_payments(uuid,uuid)", "admin_payment_cash_summary(uuid,integer)",
  ]) {
    const g = await fx.one(`select has_function_privilege('anon', 'public.${fn}', 'execute') a, has_function_privilege('authenticated', 'public.${fn}', 'execute') b, has_function_privilege('service_role', 'public.${fn}', 'execute') c`);
    assert.deepEqual([g.a, g.b, g.c], [false, false, true], fn);
  }
});

test("entrada: valores em reais, confirmação, data, comprovante sem dado pessoal e chave", () => {
  assert.equal(parseReaisToCents("70"), 7_000);
  assert.equal(parseReaisToCents("70,5"), 7_050);
  assert.equal(parseReaisToCents("R$ 1.070,00"), 107_000);
  for (const bad of ["", "0", "-1", "70.5", "abc", "1,234"]) assert.equal(parseReaisToCents(bad), null, bad);
  const base = { transactionId: "TX-1", amountCents: 7_000, confirmAmountCents: 7_000, refundedAt: "2026-12-03T14:22:00-03:00", reason: "pago depois do início", evidence: "Suas vendas, estorno 03/12 14:22, NSU 123456789012", idempotencyKey: crypto.randomUUID() };
  const ok = parseRefundInput(base, Date.parse("2026-12-04T00:00:00Z"));
  assert.ok(ok.ok, JSON.stringify(ok));
  if (ok.ok) assert.equal(ok.value.refundedAt, "2026-12-03T17:22:00.000Z");
  const rejects = (patch: Record<string, unknown>) => assert.equal(parseRefundInput({ ...base, ...patch }, Date.parse("2026-12-04T00:00:00Z")).ok, false, JSON.stringify(patch));
  rejects({ confirmAmountCents: 700 });
  rejects({ refundedAt: "2026-12-05T00:00:00Z" });
  rejects({ evidence: "cliente@exemplo.com" });
  rejects({ evidence: "CPF 123.456.789-01" });
  rejects({ reason: "ligar (61) 99999-1234" });
  rejects({ idempotencyKey: "x" });
  rejects({ transactionId: "a b" });
  assert.equal(parseVoidInput({ reason: "engano", idempotencyKey: crypto.randomUUID() }).ok, true);
  assert.equal(refundDatabaseError({ message: "REFUND_EXCEEDS_PAYMENT" }).status, 409);
  assert.equal(refundDatabaseError({ message: "qualquer" }).status, 503);
});

test("código: rotas exigem ADMIN e mesma origem; painel e confirmação conhecem o estorno", () => {
  for (const route of ["app/api/admin/reservations/[reservationId]/refunds/route.ts", "app/api/admin/reservations/[reservationId]/refunds/[refundId]/void/route.ts"]) {
    const code = source(route);
    assert.match(code, /isSameOriginRequest/);
    assert.match(code, /role !== "ADMIN"/);
  }
  assert.match(source("app/api/admin/reservations/[reservationId]/verify-payment/route.ts"), /REFUNDED:/);
  assert.match(source("app/pagamento/retorno/page.tsx"), /"REFUNDED"/);
  assert.match(source("app/admin/reservas/[reservationId]/page.tsx"), /ReservationPaymentsPanel/);
  assert.match(source("app/admin/page.tsx"), /CashSummaryPanel/);
});

test("preflight, migration repetida, postcheck e rollback (a tabela fica)", async () => {
  const other = await fullDatabase({ until: "202612050001_payment_after_session_start.sql" });
  const run = async (path: string) => new Map((await other.query<Record<string, string>>(source(path))).rows.map((item) => [item.check_name, item]));
  const PRE = "supabase/diagnostics/payment_refunds_preflight.sql";
  const POST = "supabase/diagnostics/payment_refunds_postcheck.sql";
  const MIGRATION = source("supabase/migrations/202612060001_payment_refunds.sql");
  const before = await run(PRE);
  assert.equal(before.get("REFUNDS_PREFLIGHT_OK")?.status, "OK", JSON.stringify([...before.values()]));
  await assert.rejects(() => other.query(source(POST)));
  await other.exec(MIGRATION);
  await other.exec(MIGRATION);
  const after = await run(POST);
  assert.equal(after.get("REFUNDS_POSTCHECK_OK")?.status, "OK", JSON.stringify([...after.values()]));
  for (const k of ["ASSINATURA_DAS_OUTRAS_FUNCOES", "IMPRESSAO_DAS_RESERVAS", "IMPRESSAO_DOS_EVENTOS", "IMPRESSAO_DAS_REFERENCIAS"]) assert.equal(after.get(k)?.result, before.get(k)?.result, k);
  assert.equal((await run(PRE)).get("REFUNDS_PREFLIGHT_OK")?.status, "FALHOU", "o preflight recusa rodar duas vezes");
  await other.exec(source("supabase/rollback/202612060001_payment_refunds.rollback.sql"));
  const back = await other.query<Record<string, string>>(source(PRE));
  const failed = back.rows.filter((item) => item.status === "FALHOU").map((item) => item.check_name);
  assert.deepEqual(failed, ["OBJETOS_NOVOS_AUSENTES", "REFUNDS_PREFLIGHT_OK"], "só a tabela guardada difere: as funções voltaram exatas");
  assert.ok((await other.query(`select to_regclass('public.payment_refunds') t`)).rows[0]);
});
