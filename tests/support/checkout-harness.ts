/** Postgres em memória + InfinitePay simulada para o fluxo da reserva ao link. Nenhuma rede. */
import type { CheckoutLinkOptions, CheckoutOrder, CheckoutPorts, ReservationRequest } from "../../lib/reservations/checkout.ts";
import { fullDatabase } from "./full-database.ts";
import { createPgliteAdmin } from "./pglite-admin.ts";
import { rescheduleFixtures, type Row } from "./reschedule-email-fixtures.ts";

export function fakeGateway() {
  const calls: CheckoutOrder[] = [];
  /** Opções de cada chamada, na mesma ordem de `calls` (null = pedido sem proteção). */
  const options: Array<CheckoutLinkOptions | null> = [];
  const queue: Array<() => Promise<void>> = [];
  return {
    calls,
    options,
    failNext(error: unknown) { queue.push(async () => { throw error; }); },
    /** A próxima chamada fica suspensa até `resolve` ou `reject`. */
    hold() {
      let arrived!: () => void, resolve!: () => void, reject!: (error: unknown) => void;
      const reached = new Promise<void>((done) => { arrived = done; });
      const gate = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
      gate.catch(() => undefined);
      queue.push(async () => { arrived(); await gate; });
      return { reached, resolve, reject };
    },
    async createCheckout(order: CheckoutOrder, linkOptions?: CheckoutLinkOptions) {
      calls.push(order);
      options.push(linkOptions ?? null);
      const number = calls.length;
      const step = queue.shift();
      if (step) await step();
      return { checkoutUrl: `https://checkout.teste/${order.reservationId}/${number}`, providerReference: `slug-${number}` };
    },
  };
}

export async function checkoutHarness() {
  const db = await fullDatabase();
  const admin = createPgliteAdmin(db);
  const fx = await rescheduleFixtures(async (sql, params = []) => (await db.query(sql, params)).rows as Row[]);
  const gateway = fakeGateway();
  let sequence = 0;

  const ports: CheckoutPorts = {
    rpc: (name, args) => admin.client.rpc(name, args),
    storedCheckoutUrl: async (id) => (await fx.one(`select checkout_url from public.reservations where id = $1::uuid`, [id])).checkout_url ?? null,
    createCheckout: (order, linkOptions) => gateway.createCheckout(order, linkOptions),
    providerName: () => "INFINITEPAY",
    wait: async () => { await new Promise((resolve) => setTimeout(resolve, 2)); },
  };

  async function request(overrides: Partial<ReservationRequest> = {}): Promise<ReservationRequest> {
    sequence += 1;
    const sessionId = overrides.sessionId ?? await fx.makeSession(fx.IMERSAO.id, { price: 7_000, capacity: 20 });
    return {
      fullName: `Cliente Checkout ${sequence}`, cpf: String(60_000_000_000 + sequence), phone: `+55619${String(30_000_000 + sequence)}`,
      email: `checkout${sequence}@teste.local`, quantity: 2, idempotencyKey: crypto.randomUUID(), ...overrides, sessionId,
    };
  }
  const reservation = (input: ReservationRequest) => fx.one(`select * from public.reservations where idempotency_key = $1::uuid`, [input.idempotencyKey]);

  return {
    db, fx, admin, gateway, ports, request, reservation,
    attempts: (input: ReservationRequest) => fx.rows(`select a.* from public.reservation_checkout_attempts a join public.reservations r on r.id = a.reservation_id where r.idempotency_key = $1::uuid order by a.created_at`, [input.idempotencyKey]),
    count: async (sessionId: string) => Number((await fx.one(`select count(*) as n from public.reservations where session_id = $1::uuid`, [sessionId])).n),
    async expire(input: ReservationRequest) {
      await fx.rows(`update public.reservations set created_at = now() - interval '3 hours', expires_at = now() - interval '1 minute' where idempotency_key = $1::uuid`, [input.idempotencyKey]);
    },
    /** Webhook e reconciliação reais, com evento único por reserva salvo quando informado. */
    async pay(row: Row, eventId = `tx-${row.id}`) {
      const args = [row.id, eventId, row.total_cents];
      if (await fx.call(`public.confirm_reservation_payment($1::uuid, 'INFINITEPAY', $2, $3, '', '{}'::jsonb)`, args)) return "CONFIRMED";
      return fx.call(`public.reconcile_reservation_payment($1::uuid, 'INFINITEPAY', $2, $3, '', '{}'::jsonb)`, args);
    },
  };
}
