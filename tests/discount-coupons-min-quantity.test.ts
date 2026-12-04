/**
 * Cupons de desconto — mínimo de participantes por reserva (202612070001).
 *
 * Regra: cada cupom tem `min_quantity` (padrão 1, de 1 a 20). O mínimo conta
 * os participantes da mesma reserva. Abaixo dele o cupom não se aplica; a
 * partir dele o desconto vale para todos. Depois do primeiro uso o mínimo
 * fica travado, como o percentual.
 *
 * Roda contra o Postgres em memória (PGlite) com todas as migrations, pelos
 * caminhos reais: prévia, pré-reserva com cupom, confirmação, painel (rotas
 * sem Next) e auditoria. Migration, diagnósticos e rollback usam bancos novos.
 * A espera pela trava do cupom com conexões independentes está em
 * `discount-coupons-concurrency.test.ts`.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { lockedFieldErrors, validateCouponUpdate, type AdminCoupon } from "../lib/admin/coupons.ts";
import { createCouponAdminData, handleCouponCreate, handleCouponUpdate } from "../lib/admin/coupons-data.ts";
import {
  COUPON_MIN_QUANTITY_DEFAULT,
  COUPON_MIN_QUANTITY_MAX,
  COUPON_MIN_QUANTITY_MIN,
  couponAdminError,
  couponBreakdown,
  couponMinQuantityLabel,
  couponRejection,
  couponRejectionMessage,
  validateCouponAdminInput,
} from "../lib/coupons/rules.ts";
import { applyMigration, fullDatabase } from "./support/full-database.ts";
import { createPgliteAdmin } from "./support/pglite-admin.ts";
import { ADMIN, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const MIGRATION = "202612070001_coupon_min_quantity.sql";
const PREVIOUS = "202612060001";

function source(path: string) {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

const ROLLBACK = source("supabase/rollback/202612070001_coupon_min_quantity.rollback.sql");
const PREFLIGHT = source("supabase/diagnostics/coupon_min_quantity_preflight.sql");
const POSTCHECK = source("supabase/diagnostics/coupon_min_quantity_postcheck.sql");

const db = await fullDatabase();
const data = createCouponAdminData(createPgliteAdmin(db).client);
const fx = await rescheduleFixtures(async (sql, params = []) => (await db.query(sql, params)).rows as Row[]);
const { one, rows, call, IMERSAO, makeSession } = fx;
// O mínimo de cobrança só é gravado depois de confirmado na InfinitePay; nos testes, R$ 1,00.
await rows(`update public.coupon_settings set min_charge_cents = 100`);

const AS_ADMIN = { userId: ADMIN, role: "ADMIN" };

let sequence = 0;

function body(overrides: Record<string, unknown> = {}) {
  sequence += 1;
  return {
    code: `MINIMO-${sequence}`,
    percentOff: 10,
    validFrom: null,
    validUntil: null,
    maxUses: null,
    scope: "ALL_REGULAR",
    experienceIds: [],
    status: "ACTIVE",
    description: null,
    ...overrides,
  };
}

async function created(overrides: Record<string, unknown> = {}) {
  const result = await handleCouponCreate(data, AS_ADMIN, body(overrides));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body.coupon as AdminCoupon;
}

function editBody(coupon: AdminCoupon, changes: Record<string, unknown> = {}) {
  return {
    code: coupon.code,
    percentOff: coupon.percentOff,
    minQuantity: coupon.minQuantity,
    validFrom: coupon.validFrom,
    validUntil: coupon.validUntil,
    maxUses: coupon.maxUses,
    scope: coupon.scope,
    experienceIds: coupon.experiences.map((item) => item.id),
    description: coupon.description,
    expectedUpdatedAt: coupon.updatedAt,
    ...changes,
  };
}

async function fresh(couponId: string) {
  const coupon = await data.get(ADMIN, couponId);
  assert.ok(coupon);
  return coupon;
}

function regularSession(price = 7_000, capacity = 30) {
  return makeSession(IMERSAO.id, { price, capacity });
}

function preview(sessionId: string, quantity: number, code: string) {
  return call(`public.preview_coupon($1::uuid, $2, $3)`, [sessionId, quantity, code]);
}

function book(sessionId: string, code: string, quantity: number, key: string = crypto.randomUUID()) {
  sequence += 1;
  const cpf = String(72_000_000_000 + sequence);
  return call(
    `public.create_pre_reservation_with_coupon($1::uuid, $2, $3, $4, $5, $6, null, $7::uuid, $8)`,
    [sessionId, `Cliente Mínimo ${cpf}`, cpf, `+55619${cpf.slice(-8)}`, `minimo${cpf}@teste.local`, quantity, key, code],
  );
}

/** A recusa do banco: mensagem e o detalhe em JSON (o mínimo exigido). */
async function bookRefusal(sessionId: string, code: string, quantity: number) {
  try {
    await book(sessionId, code, quantity);
  } catch (error) {
    const failure = error as { message: string; detail?: string };
    return { message: failure.message, detail: failure.detail ? JSON.parse(failure.detail) : null };
  }
  assert.fail("a pré-reserva deveria ter sido recusada");
}

function pay(reservationId: string, amountCents: number) {
  return call(
    `public.confirm_reservation_payment($1::uuid, 'INFINITEPAY', $2, $3, 'https://recibo.teste/1', '{}'::jsonb)`,
    [reservationId, `tx-minimo-${reservationId}`, amountCents],
  );
}

async function sessionCounts(sessionId: string, couponId: string) {
  const row = await one(
    `select (select count(*)::int from public.reservations where session_id = $1::uuid) as reservations,
            (select count(*)::int from public.coupon_redemptions where coupon_id = $2::uuid) as uses`,
    [sessionId, couponId],
  );
  return { reservations: row.reservations as number, uses: row.uses as number };
}

async function audits(couponId: string) {
  return rows(
    `select action, metadata from public.admin_audit_log where entity_type = 'COUPON' and entity_id = $1::uuid order by created_at, id`,
    [couponId],
  );
}

// ===========================================================================
// 1. Regras puras
// ===========================================================================

test("regras: padrão 1, faixa de 1 a 20, só inteiros", () => {
  assert.deepEqual([COUPON_MIN_QUANTITY_MIN, COUPON_MIN_QUANTITY_MAX, COUPON_MIN_QUANTITY_DEFAULT], [1, 20, 1]);
  const ok = (minQuantity: unknown) => validateCouponAdminInput(body({ minQuantity }));
  const absent = validateCouponAdminInput(body());
  assert.equal(absent.success && absent.data.minQuantity, 1, "sem o campo, vale 1 (sem mínimo)");
  for (const value of [1, 2, 20]) {
    const result = ok(value);
    assert.equal(result.success && result.data.minQuantity, value, String(value));
  }
  for (const value of [0, -1, 21, 100, 1.5, 2.0001, Number.NaN, Number.POSITIVE_INFINITY, null, "2", "", true, [2], {}]) {
    const result = ok(value);
    assert.equal(result.success, false, JSON.stringify(value));
    assert.match((result as { errors: Record<string, string> }).errors.minQuantity, /entre 1 e 20/, JSON.stringify(value));
  }
});

test("regras: motivo da recusa, mensagem com o número e rótulo do painel", () => {
  assert.equal(couponRejection("COUPON_MIN_QUANTITY"), "COUPON_MIN_QUANTITY");
  assert.equal(couponRejectionMessage("COUPON_MIN_QUANTITY", 2), "Este cupom vale para reservas com pelo menos 2 participantes.");
  assert.equal(couponRejectionMessage("COUPON_MIN_QUANTITY", 20), "Este cupom vale para reservas com pelo menos 20 participantes.");
  assert.equal(couponRejectionMessage("COUPON_MIN_QUANTITY"), "Este cupom exige mais participantes nesta reserva.");
  assert.equal(couponRejectionMessage("COUPON_MIN_QUANTITY", null), "Este cupom exige mais participantes nesta reserva.");
  assert.equal(couponMinQuantityLabel(1), "Sem mínimo de participantes");
  assert.equal(couponMinQuantityLabel(3), "A partir de 3 participantes por reserva");
  const mapped = couponAdminError("22023: COUPON_INVALID_MIN_QUANTITY");
  assert.deepEqual([mapped.status, mapped.field], [400, "minQuantity"]);
  assert.match(mapped.message, /entre 1 e 20/);
});

test("regras: edição sem o campo é recusada (formulário antigo não zera o mínimo); campo travado tem mensagem própria", () => {
  const coupon = { code: "X", percentOff: 10, minQuantity: 3, locked: true, scope: "ALL_REGULAR", experiences: [] } as unknown as AdminCoupon;
  const stale: Record<string, unknown> = editBody({ ...coupon, validFrom: null, validUntil: null, maxUses: null, description: null, updatedAt: "2026-12-04T10:00:00.000Z" } as AdminCoupon);
  delete stale.minQuantity;
  const refused = validateCouponUpdate(stale);
  assert.equal(refused.success, false);
  assert.match((refused as { errors: Record<string, string> }).errors.form, /Recarregue/);
  const locked = lockedFieldErrors(coupon, { code: "X", percentOff: 10, minQuantity: 2, scope: "ALL_REGULAR", experienceIds: [] });
  assert.deepEqual(Object.keys(locked), ["minQuantity"]);
  assert.match(locked.minQuantity, /Mínimo de participantes/);
  assert.deepEqual(lockedFieldErrors(coupon, { code: "X", percentOff: 10, minQuantity: 3, scope: "ALL_REGULAR", experienceIds: [] }), {});
  assert.deepEqual(lockedFieldErrors({ ...coupon, locked: false }, { code: "X", percentOff: 10, minQuantity: 2, scope: "ALL_REGULAR", experienceIds: [] }), {}, "antes do uso, livre");
});

// ===========================================================================
// 2. Banco: coluna e validação de entrada
// ===========================================================================

test("banco: cupons sem o campo ficam com 1; a restrição recusa 0 e 21 mesmo fora das funções", async () => {
  const coupon = await created();
  assert.equal(coupon.minQuantity, 1);
  assert.equal(Number((await one(`select min_quantity from public.coupons where id = $1::uuid`, [coupon.id])).min_quantity), 1);
  for (const value of [0, 21, -5]) {
    await assert.rejects(rows(`update public.coupons set min_quantity = $2 where id = $1::uuid`, [coupon.id, value]), /coupons_min_quantity_range/, String(value));
  }
  await assert.rejects(rows(`update public.coupons set min_quantity = null where id = $1::uuid`, [coupon.id]), /null value/);
});

test("banco: criar com 1, 2 e 20 grava o valor; 0, 21 e nulo são recusados pela função, sem cupom nem auditoria", async () => {
  for (const value of [1, 2, 20]) {
    const coupon = await created({ minQuantity: value });
    assert.equal(coupon.minQuantity, value);
    assert.equal((await fresh(coupon.id)).minQuantity, value);
  }
  for (const value of [0, 21, null]) {
    sequence += 1;
    const code = `MINIMO-INVALIDO-${sequence}`;
    await assert.rejects(
      call(`public.admin_create_coupon($1::uuid, $2, 10, $3, null, null, null, 'ALL_REGULAR', '{}'::uuid[], 'ACTIVE', null)`, [ADMIN, code, value]),
      /COUPON_INVALID_MIN_QUANTITY/,
      String(value),
    );
    assert.equal(Number((await one(`select count(*) as n from public.coupons where code = $1`, [code])).n), 0);
  }
  // A rota também recusa antes de chegar ao banco, com mensagem no campo.
  const route = await handleCouponCreate(data, AS_ADMIN, body({ minQuantity: 21 }));
  assert.equal(route.status, 400);
  assert.match((route.body.errors as Record<string, string>).minQuantity, /entre 1 e 20/);
});

// ===========================================================================
// 3. Prévia e pré-reserva: abaixo, igual e acima do mínimo
// ===========================================================================

test("mínimo 2: 1 participante é recusado na prévia e na reserva; 2 e 3 recebem o desconto em todos", async () => {
  const session = await regularSession(7_000);
  const coupon = await created({ percentOff: 10, minQuantity: 2 });

  const below = await preview(session, 1, coupon.code);
  assert.deepEqual(below, { ok: false, reason: "COUPON_MIN_QUANTITY", minQuantity: 2 });
  const refusal = await bookRefusal(session, coupon.code, 1);
  assert.match(refusal.message, /COUPON_MIN_QUANTITY/);
  assert.deepEqual(refusal.detail, { minQuantity: 2 });
  assert.deepEqual(await sessionCounts(session, coupon.id), { reservations: 0, uses: 0 }, "a recusa não deixa pré-reserva nem uso");

  const equal = await preview(session, 2, coupon.code);
  assert.equal(equal.ok, true);
  assert.equal(equal.minQuantity, 2);
  assert.deepEqual([equal.unitPriceCents, equal.totalCents, equal.discountCents], [6_300, 12_600, 1_400]);
  const booked = await book(session, coupon.code, 2);
  assert.equal(Number(booked.totalCents), 12_600, "2 × R$ 70,00 com 10% = R$ 126,00");

  const above = await book(session, coupon.code, 3);
  assert.equal(Number(above.totalCents), 18_900);
  const reservations = await rows(
    `select r.quantity, r.unit_price_cents, r.total_cents, cr.original_total_cents, cr.discount_cents, cr.total_cents as charged
       from public.reservations r join public.coupon_redemptions cr on cr.reservation_id = r.id
      where cr.coupon_id = $1::uuid order by r.quantity`,
    [coupon.id],
  );
  assert.deepEqual(reservations.map((row) => [row.quantity, row.unit_price_cents, row.total_cents, row.original_total_cents, row.discount_cents, row.charged].map(Number)), [
    [2, 6_300, 12_600, 14_000, 1_400, 12_600],
    [3, 6_300, 18_900, 21_000, 2_100, 18_900],
  ]);
  for (const row of reservations) assert.equal(Number(row.total_cents), Number(row.quantity) * Number(row.unit_price_cents), "total = quantidade × unitário");
  assert.deepEqual(couponBreakdown(7_000, 10, 2), {
    quantity: 2, percentOff: 10, originalUnitPriceCents: 7_000, unitPriceCents: 6_300,
    originalTotalCents: 14_000, discountCents: 1_400, totalCents: 12_600,
  });
});

test("mínimo 1: qualquer reserva recebe o desconto (comportamento de antes)", async () => {
  const session = await regularSession(7_000);
  const coupon = await created({ percentOff: 15 });
  assert.equal((await preview(session, 1, coupon.code)).ok, true);
  assert.equal(Number((await book(session, coupon.code, 1)).totalCents), 5_950);
});

test("mínimo 20: 19 é recusado; 20 recebe o desconto; acima da capacidade continua sendo vaga, não cupom", async () => {
  const session = await regularSession(7_000, 25);
  const coupon = await created({ percentOff: 10, minQuantity: 20 });
  assert.deepEqual(await preview(session, 19, coupon.code), { ok: false, reason: "COUPON_MIN_QUANTITY", minQuantity: 20 });
  assert.match((await bookRefusal(session, coupon.code, 19)).message, /COUPON_MIN_QUANTITY/);
  const booked = await book(session, coupon.code, 20);
  assert.equal(Number(booked.totalCents), 20 * 6_300);
  const crowded = await bookRefusal(session, coupon.code, 20);
  assert.doesNotMatch(crowded.message, /COUPON_MIN_QUANTITY/, "falta de vaga não é confundida com o mínimo");
});

test("ordem das recusas: cupom inexistente, inativo ou de outra experiência não revela o mínimo", async () => {
  const session = await regularSession(7_000);
  const coupon = await created({ minQuantity: 3, status: "INACTIVE" });
  const answer = await preview(session, 1, coupon.code);
  assert.equal(answer.ok, false);
  assert.notEqual(answer.reason, "COUPON_MIN_QUANTITY");
  assert.equal(answer.minQuantity, undefined);
  assert.equal((await preview(session, 1, "NAO-EXISTE-MINIMO")).reason, "COUPON_NOT_FOUND");
});

test("mesma tentativa repetida: a idempotência devolve a mesma reserva, sem novo uso", async () => {
  const session = await regularSession(7_000);
  const coupon = await created({ minQuantity: 2 });
  const key = crypto.randomUUID();
  sequence += 1;
  const cpf = String(73_000_000_000 + sequence);
  const args = [session, `Repetida ${cpf}`, cpf, `+55619${cpf.slice(-8)}`, `rep${cpf}@teste.local`, 2, key, coupon.code];
  const expression = `public.create_pre_reservation_with_coupon($1::uuid, $2, $3, $4, $5, $6, null, $7::uuid, $8)`;
  const first = await call(expression, args);
  const again = await call(expression, args);
  assert.equal(again.reservationId, first.reservationId);
  assert.deepEqual(await sessionCounts(session, coupon.id), { reservations: 1, uses: 1 });
});

// ===========================================================================
// 4. Painel: edição antes e depois do primeiro uso, com auditoria
// ===========================================================================

test("antes do primeiro uso o mínimo muda e a auditoria registra antes e depois", async () => {
  const coupon = await created({ minQuantity: 2 });
  const [creation] = await audits(coupon.id);
  assert.equal(creation.action, "COUPON_CREATED");
  assert.equal(creation.metadata.coupon.minQuantity, 2);

  const result = await handleCouponUpdate(data, AS_ADMIN, coupon.id, editBody(coupon, { minQuantity: 4 }));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal((result.body.coupon as AdminCoupon).minQuantity, 4);
  const update = (await audits(coupon.id)).at(-1)!;
  assert.equal(update.action, "COUPON_UPDATED");
  assert.deepEqual([update.metadata.before.minQuantity, update.metadata.after.minQuantity], [2, 4]);

  // De volta a 1 (sem mínimo) também é permitido antes do uso.
  const back = await handleCouponUpdate(data, AS_ADMIN, coupon.id, editBody(await fresh(coupon.id), { minQuantity: 1 }));
  assert.equal(back.status, 200);
  assert.equal((await fresh(coupon.id)).minQuantity, 1);
});

test("depois do primeiro uso o mínimo trava: painel e banco recusam, nada muda nem é auditado", async () => {
  const session = await regularSession(7_000);
  const coupon = await created({ minQuantity: 2 });
  await book(session, coupon.code, 2);
  const used = await fresh(coupon.id);
  assert.equal(used.locked, true);
  const before = (await audits(coupon.id)).length;

  const route = await handleCouponUpdate(data, AS_ADMIN, coupon.id, editBody(used, { minQuantity: 1 }));
  assert.equal(route.status, 409);
  assert.match((route.body.errors as Record<string, string>).minQuantity, /Mínimo de participantes/);

  // Direto no banco, sem a conferência da rota.
  await assert.rejects(
    call(
      `public.admin_update_coupon($1::uuid, $2::uuid, $3, 10, 3, null, null, null, 'ALL_REGULAR', '{}'::uuid[], null)`,
      [ADMIN, coupon.id, coupon.code],
    ),
    /COUPON_LOCKED_FIELDS/,
  );
  assert.equal((await fresh(coupon.id)).minQuantity, 2);
  assert.equal((await audits(coupon.id)).length, before);

  // Os campos livres continuam editáveis, com o mínimo igual.
  const free = await handleCouponUpdate(data, AS_ADMIN, coupon.id, editBody(used, { description: "Grupo", maxUses: 10 }));
  assert.equal(free.status, 200, JSON.stringify(free.body));
  const update = (await audits(coupon.id)).at(-1)!;
  assert.deepEqual([update.metadata.before.minQuantity, update.metadata.after.minQuantity], [2, 2]);
});

test("o uso que trava pode ser pendente ou pago; uma reserva recusada pelo mínimo não trava", async () => {
  const session = await regularSession(7_000);
  const coupon = await created({ minQuantity: 3 });
  await bookRefusal(session, coupon.code, 2);
  assert.equal((await fresh(coupon.id)).locked, false, "recusa pelo mínimo não conta como uso");
  const booked = await book(session, coupon.code, 3);
  assert.equal(await pay(booked.reservationId, 18_900), true);
  const paid = await fresh(coupon.id);
  assert.equal(paid.locked, true);
  assert.equal(paid.minQuantity, 3);
});

// ===========================================================================
// 5. Compatibilidade com a proteção financeira
// ===========================================================================

test("proteção financeira: o total com cupom continua divisível pela quantidade; pagamento diferente não confirma", async () => {
  const session = await regularSession(6_990);
  const coupon = await created({ percentOff: 15, minQuantity: 2 });
  const booked = await book(session, coupon.code, 3);
  // 6990 × 15% = 1048,5 → 1049 de desconto por pessoa: unitário 5941, total 17823.
  assert.equal(Number(booked.totalCents), 3 * 5_941);
  const stored = await one(`select quantity, unit_price_cents, total_cents from public.reservations where id = $1::uuid`, [booked.reservationId]);
  assert.equal(Number(stored.total_cents), Number(stored.quantity) * Number(stored.unit_price_cents));
  assert.notEqual(await pay(booked.reservationId, 3 * 6_990), true, "o preço cheio não confirma a reserva com desconto");
  assert.equal(await pay(booked.reservationId, 17_823), true);
});

test("proteção financeira: o mínimo de cobrança continua valendo depois do mínimo de participantes", async () => {
  const session = await regularSession(110);
  const coupon = await created({ percentOff: 50, minQuantity: 2 });
  // 2 × R$ 0,55 = R$ 1,10: atinge o mínimo de participantes e o de cobrança (R$ 1,00).
  assert.equal((await preview(session, 2, coupon.code)).ok, true);
  await rows(`update public.coupon_settings set min_charge_cents = 200`);
  try {
    const answer = await preview(session, 2, coupon.code);
    assert.equal(answer.ok, false);
    assert.notEqual(answer.reason, "COUPON_MIN_QUANTITY");
    await assert.rejects(book(session, coupon.code, 2), (error: Error) => !/COUPON_MIN_QUANTITY/.test(error.message));
  } finally {
    await rows(`update public.coupon_settings set min_charge_cents = 100`);
  }
});

test("sem mínimo de cobrança gravado nenhum cupom se aplica, com ou sem mínimo de participantes", async () => {
  const session = await regularSession(7_000);
  const coupon = await created({ minQuantity: 2 });
  await rows(`update public.coupon_settings set min_charge_cents = null`);
  try {
    assert.equal((await preview(session, 2, coupon.code)).ok, false);
    await assert.rejects(book(session, coupon.code, 2));
  } finally {
    await rows(`update public.coupon_settings set min_charge_cents = 100`);
  }
});

test("o fluxo protegido de hoje (sem cupom) não mudou: a migration não toca begin_reservation_checkout nem create_pre_reservation", () => {
  const sql = source(`supabase/migrations/${MIGRATION}`);
  for (const name of ["begin_reservation_checkout", "create_pre_reservation(", "confirm_reservation_payment", "reconcile", "infinitepay"]) {
    assert.doesNotMatch(sql.replace(/--[^\n]*/g, ""), new RegExp(`function public\\.${name.replace("(", "\\(")}`, "i"), name);
  }
});

// ===========================================================================
// 6. Migration, diagnósticos e rollback
// ===========================================================================

test("migration: aplicada duas vezes sem erro; não altera cupons, usos nem reservas que já existiam", async () => {
  const other = await fullDatabase({ until: "202612060001_zz" });
  assert.ok(PREVIOUS < MIGRATION);
  const ofx = await rescheduleFixtures(async (sql, params = []) => (await other.query(sql, params)).rows as Row[]);
  await ofx.rows(`update public.coupon_settings set min_charge_cents = 100`);
  const old = await ofx.call(
    `public.admin_create_coupon($1::uuid, 'ANTIGO', 10, null, null, 5, 'ALL_REGULAR', '{}'::uuid[], 'ACTIVE', null)`,
    [ADMIN],
  );
  const session = await ofx.makeSession(ofx.IMERSAO.id, { price: 7_000, capacity: 10 });
  await ofx.call(
    `public.create_pre_reservation_with_coupon($1::uuid, 'Antiga', '70000000999', '+5561900000999', 'antiga@teste.local', 1, null, $2::uuid, 'ANTIGO')`,
    [session, crypto.randomUUID()],
  );
  const snapshot = async () => (await other.query<Row>(
    `select (select jsonb_agg(to_jsonb(c) order by c.id) from public.coupons c)::text as coupons,
            (select jsonb_agg(to_jsonb(u) order by u.id) from public.coupon_redemptions u)::text as uses,
            (select jsonb_agg(to_jsonb(r) order by r.id) from public.reservations r)::text as reservations`,
  )).rows[0];
  const before = await snapshot();

  await applyMigration(other, MIGRATION);
  await applyMigration(other, MIGRATION);

  const after = await snapshot();
  assert.equal(after.uses, before.uses);
  assert.equal(after.reservations, before.reservations);
  const coupons = JSON.parse(after.coupons) as Row[];
  assert.deepEqual(coupons.map((row) => row.min_quantity), [1]);
  assert.equal(JSON.stringify(coupons.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== "min_quantity")))), JSON.stringify(JSON.parse(before.coupons)));
  assert.equal(old.code, "ANTIGO");
});

test("preflight, postcheck e rollback: estado antes, depois e de volta", async () => {
  const other = await fullDatabase({ until: "202612060001_zz" });
  const run = async (sql: string) => new Map((await other.query<Row>(sql)).rows.map((row) => [row.check_name, row]));

  const pre = await run(PREFLIGHT);
  assert.equal(pre.get("COUPON_MIN_QUANTITY_PREFLIGHT_OK")?.status, "OK", JSON.stringify([...pre.values()]));
  assert.equal(pre.get("FUNCOES_QUE_MUDAM")?.status, "OK");
  assert.equal((await run(POSTCHECK)).get("COUPON_MIN_QUANTITY_POSTCHECK_OK")?.status, "FALHOU");

  await applyMigration(other, MIGRATION);
  const post = await run(POSTCHECK);
  assert.equal(post.get("COUPON_MIN_QUANTITY_POSTCHECK_OK")?.status, "OK", JSON.stringify([...post.values()]));
  for (const name of ["IMPRESSAO_DOS_CUPONS", "IMPRESSAO_DOS_USOS", "IMPRESSAO_DAS_RESERVAS", "ASSINATURA_DAS_OUTRAS_FUNCOES"]) {
    assert.equal(post.get(name)?.result, pre.get(name)?.result, name);
  }
  // Depois da migration o preflight avisa que ela já foi aplicada, sem dar falha.
  assert.equal((await run(PREFLIGHT)).get("COLUNA_AINDA_AUSENTE")?.status, "ATENCAO");

  // Rollback recusado com cupom ativo de mínimo maior que 1.
  const ofx = await rescheduleFixtures(async (sql, params = []) => (await other.query(sql, params)).rows as Row[]);
  const grupo = await ofx.call(
    `public.admin_create_coupon($1::uuid, 'GRUPO', 10, 2, null, null, null, 'ALL_REGULAR', '{}'::uuid[], 'ACTIVE', null)`,
    [ADMIN],
  );
  await assert.rejects(other.exec(ROLLBACK), /ROLLBACK_RECUSADO/);
  await other.exec("rollback").catch(() => undefined);
  assert.equal((await run(POSTCHECK)).get("FUNCOES_COM_A_DEFINICAO_DO_REPOSITORIO")?.status, "OK", "a recusa não desfez nada");

  // Desativado o cupom, o rollback volta exatamente às funções de antes e mantém a coluna.
  await ofx.call(`public.admin_set_coupon_status($1::uuid, $2::uuid, 'INACTIVE', 'teste')`, [ADMIN, grupo.id]);
  await other.exec(ROLLBACK);
  const back = await run(PREFLIGHT);
  assert.equal(back.get("FUNCOES_QUE_MUDAM")?.status, "OK", JSON.stringify(back.get("FUNCOES_QUE_MUDAM")));
  assert.equal(back.get("ASSINATURAS_NOVAS_AINDA_AUSENTES")?.status, "OK");
  assert.equal(back.get("ASSINATURA_DAS_OUTRAS_FUNCOES")?.result, pre.get("ASSINATURA_DAS_OUTRAS_FUNCOES")?.result);
  assert.equal(Number((await other.query<Row>(`select min_quantity from public.coupons where code = 'GRUPO'`)).rows[0].min_quantity), 2, "a coluna e o valor ficam");

  // Rollback de novo não falha, e a migration pode ser reaplicada.
  await other.exec(ROLLBACK);
  await applyMigration(other, MIGRATION);
  assert.equal((await run(POSTCHECK)).get("FUNCOES_COM_A_DEFINICAO_DO_REPOSITORIO")?.status, "OK");
});

test("permissões: só o servidor chama as funções; anon e authenticated não", async () => {
  const granted = await rows(
    `select p.proname, has_function_privilege('anon', p.oid, 'execute') as anon,
            has_function_privilege('authenticated', p.oid, 'execute') as auth,
            has_function_privilege('service_role', p.oid, 'execute') as service
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname in ('preview_coupon', 'create_pre_reservation_with_coupon', 'admin_create_coupon',
            'admin_update_coupon', 'admin_update_coupon_if_unchanged', 'coupon_admin_input_error', 'admin_coupon_json')`,
  );
  assert.equal(granted.length, 7);
  for (const row of granted) {
    assert.equal(row.anon, false, row.proname);
    assert.equal(row.auth, false, row.proname);
  }
  for (const name of ["admin_create_coupon", "admin_update_coupon", "admin_update_coupon_if_unchanged"]) {
    assert.equal(granted.find((row) => row.proname === name)?.service, true, name);
  }
});
