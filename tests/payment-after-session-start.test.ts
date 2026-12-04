/**
 * Pagamento identificado depois do início da turma: RPCs reais, provedor real e
 * gateway simulado (PGlite com todas as migrations).
 *
 * Regra: a confirmação automática para no horário de início. O pagamento fica
 * registrado com a transação, a reserva não ocupa vaga, nenhum e-mail sai e a
 * revisão administrativa mostra o caso.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { SupabaseClient } from "@supabase/supabase-js";
import { InfinitePayProvider } from "../lib/payments/infinitepay.ts";
import { confirmPayment } from "../lib/reservations/payment-confirmation.ts";
import { decide, reconcilePendingPayments } from "../lib/reservations/payment-reconciliation.ts";
import { fullDatabase } from "./support/full-database.ts";
import { createPgliteAdmin } from "./support/pglite-admin.ts";
import { ADMIN, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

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

const paid = new Map<string, { order: string; slug: string; cents: number }>();
process.env.INFINITEPAY_HANDLE = "teste";
globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as Record<string, string>;
  const hit = paid.get(body.transaction_nsu);
  const ok = hit && hit.order === body.order_nsu && hit.slug === body.slug;
  return new Response(JSON.stringify(ok ? { success: true, paid: true, amount: hit.cents, paid_amount: hit.cents } : { success: false, paid: false }), { status: 200 });
}) as typeof fetch;

let jobs: string[] = [];
const ports = { admin, provider: new InfinitePayProvider(), jobs: async (id: string) => { jobs.push(id); } };
test.beforeEach(async () => {
  jobs = [];
  await fx.rows(`update public.payment_references set state = 'EXHAUSTED' where state = 'PENDING'`);
});

let seq = 0;
async function booking(capacity = 10, quantity = 1) {
  seq += 1;
  const session = await fx.makeSession(fx.IMERSAO.id, { price: 7_000, capacity });
  const cpf = String(51_000_000_000 + seq);
  const made = await fx.call(`public.create_pre_reservation($1::uuid, $2, $3, $4, $5, $6, '', gen_random_uuid())`, [session, `Cliente Inicio ${seq}`, cpf, `+55619${cpf.slice(-8)}`, `inicio${seq}@teste.local`, quantity]);
  await fx.call(`public.attach_payment_checkout($1::uuid, 'INFINITEPAY', '', 'https://checkout.teste/x')`, [made.reservationId]);
  return { id: made.reservationId as string, session };
}
const approve = (order: string, tx: string, cents = 7_000) => { paid.set(tx, { order, slug: `S-${tx}`, cents }); };
const notice = (id: string, tx: string, extra: Record<string, unknown> = {}) => confirmPayment({ orderId: id, transactionId: tx, invoiceSlug: `S-${tx}`, payload: {}, ...extra } as Parameters<typeof confirmPayment>[0], ports);
const row = (id: string) => fx.one(`select * from public.reservations where id = $1::uuid`, [id]);
const events = (id: string, type?: string) => fx.rows(
  `select event_type, provider_event_id, amount_cents, payload from public.payment_events where reservation_id = $1::uuid ${type ? "and event_type = $2" : ""} order by processed_at`,
  type ? [id, type] : [id],
);
const startSession = (session: string, ago = "5 minutes") => fx.rows(`update public.sessions set starts_at = now() - $2::interval where id = $1::uuid`, [session, ago]);
const moveSession = (session: string, delta: string) => fx.rows(`update public.sessions set starts_at = now() + $2::interval where id = $1::uuid`, [session, delta]);
const expire = (id: string) => fx.rows(`update public.reservations set created_at = now() - interval '4 hours', expires_at = now() - interval '1 minute', payment_hold_until = now() - interval '1 minute' where id = $1::uuid`, [id])
  .then(() => fx.rows(`select public.expire_pre_reservations()`));
const reason = async (id: string) => (await fx.one(`select public.payment_review_reason($1::uuid) as r`, [id])).r;
const counters = async () => (await fx.one(`select public.payment_review_counters() as c`)).c as Record<string, number>;

test("pré-reserva válida e turma já iniciada: não confirma, registra o pagamento e pede revisão", async () => {
  const a = await booking(); approve(a.id, "IN1");
  await startSession(a.session);
  const result = await notice(a.id, "IN1");
  assert.deepEqual([result.outcome, result.confirmed, result.needsReview, result.retryable], ["SESSION_STARTED", false, true, false]);
  const r = await row(a.id);
  assert.notEqual(r.status, "CONFIRMED");
  assert.equal(r.last_reconciliation_code, "SESSION_STARTED");
  assert.ok(new Date(r.expires_at as string).getTime() <= Date.now(), "a reserva deixa de ocupar vaga");
  assert.equal(jobs.length, 0, "nenhum e-mail nem planilha");
  const [event] = await events(a.id, "PAYMENT_AFTER_SESSION_START");
  assert.equal(event.provider_event_id, "IN1:after-start", "a identidade da transação fica no evento");
  assert.equal(event.amount_cents, 7_000);
  assert.ok((event.payload as Record<string, unknown>).session_starts_at);
  assert.equal((await events(a.id)).filter((e) => String(e.event_type).startsWith("PAYMENT_CONFIRMED")).length, 0);
  assert.equal(await reason(a.id), "PAID_AFTER_SESSION_START");
  const [ref] = await fx.rows(`select state, alert from public.payment_references where reservation_id = $1::uuid`, [a.id]);
  assert.deepEqual([ref.state, ref.alert], ["APPROVED", "PAID_NOT_CONFIRMED"]);
});

test("aviso repetido (webhook, retorno e painel) não duplica o evento nem confirma", async () => {
  const a = await booking(); approve(a.id, "IN2");
  await startSession(a.session);
  for (const origin of ["WEBHOOK", "RETURN_PAGE", "ADMIN", "WEBHOOK"]) {
    assert.equal((await notice(a.id, "IN2", { source: origin })).outcome, "SESSION_STARTED");
  }
  assert.equal((await events(a.id, "PAYMENT_AFTER_SESSION_START")).length, 1);
  assert.notEqual((await row(a.id)).status, "CONFIRMED");
  assert.equal(jobs.length, 0);
});

test("reserva já expirada, com vaga, paga depois do início: antes reconciliava; agora só alerta", async () => {
  const a = await booking(); approve(a.id, "IN3");
  await expire(a.id);
  assert.equal((await row(a.id)).status, "EXPIRED");
  await startSession(a.session, "2 days");
  const result = await notice(a.id, "IN3");
  assert.equal(result.outcome, "SESSION_STARTED");
  assert.equal((await row(a.id)).status, "EXPIRED");
  assert.equal((await events(a.id, "PAYMENT_CONFIRMED_RECONCILED")).length, 0);
  assert.equal((await events(a.id, "PAYMENT_AFTER_SESSION_START")).length, 1);
});

test("regressão: reserva expirada com turma futura e vaga continua reconciliando", async () => {
  const a = await booking(); approve(a.id, "IN4");
  await expire(a.id);
  const result = await notice(a.id, "IN4");
  assert.deepEqual([result.outcome, result.confirmed], ["RECONCILED", true]);
  assert.equal((await row(a.id)).status, "CONFIRMED");
  assert.deepEqual(jobs, [a.id]);
});

test("regressão: turma futura e lotada continua NO_CAPACITY; turma iniciada e lotada vira SESSION_STARTED", async () => {
  const full = await booking(1); approve(full.id, "IN5");
  await expire(full.id);
  const other = await fx.call(`public.create_pre_reservation($1::uuid, 'Outro Cliente', '52000000001', '+5561900000001', 'outro@teste.local', 1, '', gen_random_uuid())`, [full.session]);
  assert.ok(other.reservationId);
  assert.equal((await notice(full.id, "IN5")).outcome, "NO_CAPACITY");

  const late = await booking(1); approve(late.id, "IN6");
  await expire(late.id);
  await fx.call(`public.create_pre_reservation($1::uuid, 'Outro Cliente 2', '52000000002', '+5561900000002', 'outro2@teste.local', 1, '', gen_random_uuid())`, [late.session]);
  await startSession(late.session);
  assert.equal((await notice(late.id, "IN6")).outcome, "SESSION_STARTED");
  const used = (await fx.one(`select coalesce(sum(quantity), 0)::int n from public.reservations where session_id = $1::uuid and status = 'CONFIRMED'`, [late.session])).n;
  assert.equal(used, 0, "a capacidade não é tocada");
});

test("regressão: confirmada, cancelada e em Stand-by seguem os caminhos de hoje depois do início", async () => {
  const done = await booking(); approve(done.id, "IN7");
  assert.equal((await notice(done.id, "IN7")).outcome, "CONFIRMED");
  await startSession(done.session);
  jobs = [];
  assert.equal((await notice(done.id, "IN7")).outcome, "ALREADY_CONFIRMED");
  assert.equal((await events(done.id, "PAYMENT_AFTER_SESSION_START")).length, 0);

  const gone = await booking(); approve(gone.id, "IN8");
  await fx.call(`public.admin_cancel_reservation($1::uuid, $2::uuid, 'teste')`, [ADMIN, gone.id]);
  await startSession(gone.session);
  assert.equal((await notice(gone.id, "IN8")).outcome, "CANCELLED");
  assert.equal((await events(gone.id, "PAYMENT_AFTER_SESSION_START")).length, 0);
});

test("limite exato: confirma até o instante do início, não depois", async () => {
  const soon = await booking(); approve(soon.id, "IN9");
  await moveSession(soon.session, "1 minute");
  assert.equal((await notice(soon.id, "IN9")).outcome, "CONFIRMED");

  const now = await booking(); approve(now.id, "IN10");
  await moveSession(now.session, "0 seconds");
  assert.equal((await notice(now.id, "IN10")).outcome, "SESSION_STARTED", "início = agora já não confirma");
});

test("troca de horário: turma adiada volta a aceitar; turma antecipada para o passado deixa de aceitar", async () => {
  const a = await booking(); approve(a.id, "IN11");
  await startSession(a.session);
  assert.equal((await notice(a.id, "IN11")).outcome, "SESSION_STARTED");

  const b = await booking(); approve(b.id, "IN12");
  await startSession(b.session);
  await moveSession(b.session, "3 days");
  assert.equal((await notice(b.id, "IN12")).outcome, "CONFIRMED");

  const c = await booking(); approve(c.id, "IN13");
  await moveSession(c.session, "-1 hour");
  assert.equal((await notice(c.id, "IN13")).outcome, "SESSION_STARTED");
});

test("fila: aviso inconclusivo antes do início, pagamento reconhecido depois: a fila gera incidente, não confirma", async () => {
  const a = await booking();
  assert.equal((await notice(a.id, "IN14")).outcome, "INCONCLUSIVE");
  approve(a.id, "IN14");
  await startSession(a.session);
  await fx.rows(`update public.payment_references set next_check_at = now() - interval '1 second' where reservation_id = $1::uuid`, [a.id]);
  const report = await reconcilePendingPayments(3, ports);
  assert.deepEqual([report.confirmed, report.incidents], [0, 1]);
  assert.notEqual((await row(a.id)).status, "CONFIRMED");
  assert.equal(jobs.length, 0);
  assert.equal(decide("SESSION_STARTED"), "INCIDENT");
});

test("contadores e motivo de revisão", async () => {
  const before = (await counters()).paidAfterSessionStart;
  const a = await booking(); approve(a.id, "IN15");
  await startSession(a.session);
  await notice(a.id, "IN15");
  assert.equal((await counters()).paidAfterSessionStart, before + 1);
  const listed = await fx.one(`select public.admin_payments_needing_review($1::uuid, 200, 30) as r`, [ADMIN]);
  const item = ((listed.r as { items: Array<{ reservationId: string; reason: string }> }).items).find((entry) => entry.reservationId === a.id);
  assert.equal(item?.reason, "PAID_AFTER_SESSION_START");
});

test("confirmação manual pelo painel não muda (decisão humana)", async () => {
  const a = await booking(); approve(a.id, "IN16");
  await startSession(a.session);
  await notice(a.id, "IN16");
  await fx.call(`public.admin_confirm_reservation($1::uuid, $2::uuid, 'remarcado com o cliente')`, [ADMIN, a.id]);
  assert.equal((await row(a.id)).status, "CONFIRMED");
});

test("margem de corte e permissões", async () => {
  assert.equal((await fx.one(`select public.payment_auto_confirm_cutoff_minutes() as m`)).m, 0);
  assert.equal((await fx.one(`select public.payment_session_open_for_auto_confirm(null) as ok`)).ok, false);
  for (const fn of ["payment_auto_confirm_cutoff_minutes()", "payment_session_open_for_auto_confirm(timestamptz)", "confirm_reservation_payment(uuid,text,text,integer,text,jsonb)", "reconcile_reservation_payment(uuid,text,text,integer,text,jsonb)"]) {
    const grants = await fx.one(`select has_function_privilege('anon', 'public.${fn}', 'execute') a, has_function_privilege('authenticated', 'public.${fn}', 'execute') b, has_function_privilege('service_role', 'public.${fn}', 'execute') c`);
    assert.deepEqual([grants.a, grants.b, grants.c], [false, false, true], fn);
  }
});

test("código: retorno, painel e verificação conhecem o novo resultado", () => {
  assert.match(source("app/pagamento/retorno/page.tsx"), /SESSION_STARTED/);
  assert.match(source("app/api/admin/reservations/[reservationId]/verify-payment/route.ts"), /SESSION_STARTED:/);
  assert.match(source("components/admin/payment-review-panel.tsx"), /PAID_AFTER_SESSION_START:/);
  assert.match(source("lib/payments/observability.ts"), /"PAYMENT_AFTER_SESSION_START"/);
});

test("preflight, migration repetida, postcheck e rollback", async () => {
  const other = await fullDatabase({ until: "202612040001_reservation_checkout_link_protection.sql" });
  const run = async (path: string) => new Map((await other.query<Record<string, string>>(source(path))).rows.map((item) => [item.check_name, item]));
  const PRE = "supabase/diagnostics/payment_after_session_start_preflight.sql";
  const POST = "supabase/diagnostics/payment_after_session_start_postcheck.sql";
  const MIGRATION = source("supabase/migrations/202612050001_payment_after_session_start.sql");
  const before = await run(PRE);
  assert.equal(before.get("PAYMENT_AFTER_START_PREFLIGHT_OK")?.status, "OK", JSON.stringify([...before.values()]));
  assert.equal((await run(POST)).get("PAYMENT_AFTER_START_POSTCHECK_OK")?.status, "FALHOU");
  await other.exec(MIGRATION);
  await other.exec(MIGRATION);
  const after = await run(POST);
  assert.equal(after.get("PAYMENT_AFTER_START_POSTCHECK_OK")?.status, "OK", JSON.stringify([...after.values()]));
  for (const key of ["ASSINATURA_DAS_OUTRAS_FUNCOES", "IMPRESSAO_DAS_RESERVAS", "IMPRESSAO_DOS_EVENTOS", "IMPRESSAO_DAS_REFERENCIAS"]) assert.equal(after.get(key)?.result, before.get(key)?.result, key);
  assert.equal((await run(PRE)).get("PAYMENT_AFTER_START_PREFLIGHT_OK")?.status, "FALHOU", "o preflight recusa rodar duas vezes");
  await other.exec(source("supabase/rollback/202612050001_payment_after_session_start.rollback.sql"));
  const back = await run(PRE);
  assert.equal(back.get("PAYMENT_AFTER_START_PREFLIGHT_OK")?.status, "OK", "o rollback devolve exatamente as funções anteriores");
  assert.equal(back.get("ASSINATURA_DAS_OUTRAS_FUNCOES")?.result, before.get("ASSINATURA_DAS_OUTRAS_FUNCOES")?.result);
});
