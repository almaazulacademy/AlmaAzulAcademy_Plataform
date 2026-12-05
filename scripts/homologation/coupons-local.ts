/**
 * Ambiente isolado de homologação do painel (só na máquina de quem roda).
 *
 *   pnpm homologation:coupons
 *
 * Sobe um Postgres em memória (PGlite) com todas as migrations do repositório,
 * um emulador mínimo da API do Supabase (login por senha, RPCs e leituras
 * simples) e o Next apontando para ele, com `COUPONS_ADMIN_ENABLED=true` só
 * neste processo. Nada toca produção: as chaves são fictícias, o endereço é
 * 127.0.0.1, as integrações (e-mail, planilha, pagamento) ficam sem
 * configuração e os dados somem ao encerrar. Recusa iniciar se existir arquivo
 * `.env` local, para o Next não carregar credenciais de verdade.
 *
 * As RPCs rodam com o papel que a chave indica (`anon` ou `service_role`), então
 * as permissões das funções são as do banco. O PGlite tem uma conexão só:
 * disputa real por lock é assunto dos testes com Postgres do CI.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import type { PGlite } from "@electric-sql/pglite";

import { fullDatabase } from "../../tests/support/full-database.ts";
import { rescheduleFixtures, type Row } from "../../tests/support/reschedule-email-fixtures.ts";

const API_PORT = 54399;
/** `--formulario-cupom`: liga COUPONS_CHECKOUT_ENABLED só neste processo e cria cupons fictícios. */
const FORM_COUPONS = process.argv.includes("--formulario-cupom");
const SITE_PORT = Number(process.env.HOMOLOGATION_PORT ?? 3217);
const ANON_KEY = "homologacao-anon";
const SERVICE_KEY = "homologacao-service";

/** Contas fictícias: só existem neste banco em memória. */
const PASSWORD = "homologacao-local";
const ACCOUNTS = [
  { id: "c0000000-0000-4000-8000-000000000001", email: "admin@teste.local", role: "ADMIN", name: "Admin Teste" },
  { id: "c0000000-0000-4000-8000-000000000005", email: "operador@teste.local", role: "OPERATOR", name: "Operador Teste" },
  { id: "c0000000-0000-4000-8000-000000000002", email: "instrutor@teste.local", role: "INSTRUCTOR", name: "Instrutor Teste" },
] as const;

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

for (const file of [".env", ".env.local", ".env.development", ".env.development.local", ".env.production", ".env.production.local"]) {
  if (existsSync(new URL(`../../${file}`, import.meta.url))) {
    console.error(`Recusado: ${file} existe e o Next o carregaria. Rode numa cópia do repositório sem arquivos .env.`);
    process.exit(1);
  }
}

type Fault = { code: string; message: string; delayMs?: number; times: number };
const faults = new Map<string, Fault>();

async function buildDatabase() {
  const db = await fullDatabase();
  const fx = await rescheduleFixtures(async (sql, params = []) => (await db.query(sql, params)).rows as Row[]);
  await db.query(`insert into auth.users (id, email) values ($1::uuid, $2) on conflict do nothing`, [ACCOUNTS[1].id, ACCOUNTS[1].email]);
  await db.query(`insert into public.admin_users (user_id, display_name, role, is_active) values ($1::uuid, $2, 'OPERATOR', true) on conflict do nothing`, [ACCOUNTS[1].id, ACCOUNTS[1].name]);
  await fx.call(
    `public.admin_create_event($1::uuid, $2::uuid, 'evento-ficticio', 'Evento Fictício de Homologação', 'x', '{}'::jsonb, null, now() + interval '12 days', 210, 15000, 24)`,
    [ACCOUNTS[0].id, fx.SUNSET_CONCHA.base_id],
  );
  // Só neste banco: em produção o mínimo continua nulo até a InfinitePay confirmar.
  await db.exec(`update public.coupon_settings set min_charge_cents = 100`);
  if (FORM_COUPONS) {
    // Cupons fictícios, só neste banco em memória, para ver o campo do formulário.
    await fx.call(`public.admin_create_coupon($1::uuid, 'ALMA10', 10, 1, null, null, null, 'ALL_REGULAR', '{}'::uuid[], 'ACTIVE', null)`, [ACCOUNTS[0].id]);
    await fx.call(`public.admin_create_coupon($1::uuid, 'DUPLA20', 20, 2, null, null, null, 'ALL_REGULAR', '{}'::uuid[], 'ACTIVE', null)`, [ACCOUNTS[0].id]);
    await fx.call(`public.admin_create_coupon($1::uuid, 'PAUSADO', 15, 1, null, null, null, 'ALL_REGULAR', '{}'::uuid[], 'INACTIVE', null)`, [ACCOUNTS[0].id]);
    const formSession = await fx.makeSession(fx.IMERSAO.id, { price: 7_000, capacity: 12 });
    console.log(`Formulário com cupom: http://localhost:${SITE_PORT}/reservar/${formSession}`);
  }
  // O Supabase dá à service role leitura das tabelas; as de cupom seguem fechadas.
  await db.exec(`
    grant usage on schema public to anon, authenticated, service_role;
    grant select on all tables in schema public to service_role;
    revoke all on public.coupons, public.coupon_experiences, public.coupon_redemptions, public.coupon_settings from anon, authenticated, service_role;
  `);
  return { db, fx };
}

type ApiError = { status: number; body: Record<string, unknown> };

function apiError(error: unknown): ApiError {
  const raw = error as { code?: string; message?: string };
  const code = raw.code ?? "XX000";
  return { status: code === "42501" ? 403 : 400, body: { code, message: raw.message ?? String(error), details: null, hint: null } };
}

async function asRole<T>(db: PGlite, role: "anon" | "service_role", run: (tx: Pick<PGlite, "query" | "exec">) => Promise<T>) {
  return db.transaction(async (tx) => {
    await tx.exec(`set local role ${role}`);
    return run(tx as unknown as Pick<PGlite, "query" | "exec">);
  });
}

/** Como o PostgREST: escolhe a função pelos nomes dos argumentos e converte o JSON pelos tipos dela. */
async function callRpc(db: PGlite, role: "anon" | "service_role", name: string, args: Record<string, unknown>) {
  const given = Object.keys(args);
  const candidates = (await db.query<{ names: string[] | null; types: string[]; returns_set: boolean; scalar: boolean; returns_void: boolean; defaults: number }>(
    `select p.proargnames[1:p.pronargs] as names,
            array(select format_type(t, null) from unnest(p.proargtypes) with ordinality a(t, i) order by i) as types,
            p.proretset as returns_set, p.pronargdefaults as defaults,
            t.typtype <> 'c' and t.typname <> 'record' as scalar, t.typname = 'void' as returns_void
     from pg_proc p join pg_type t on t.oid = p.prorettype
     where p.pronamespace = 'public'::regnamespace and p.proname = $1`, [name])).rows;
  const match = candidates.find((item) => {
    const names = item.names ?? [];
    return given.every((key) => names.includes(key)) && names.slice(0, names.length - item.defaults).every((key) => given.includes(key));
  });
  if (!match) return { status: 404, body: { code: "PGRST202", message: `Could not find the function public.${name} in the schema cache`, details: null, hint: null } };

  const columns = given.map((key) => `"${key}" ${match.types[(match.names ?? []).indexOf(key)]}`).join(", ");
  const named = given.map((key) => `"${key}" => a."${key}"`).join(", ");
  const from = given.length ? `from json_to_record($1::json) as a(${columns})` : "";
  const params = given.length ? [JSON.stringify(args)] : [];
  const sql = match.returns_set || !match.scalar
    ? `select coalesce(json_agg(r), '[]'::json) as value ${from ? `${from}, lateral` : "from"} public."${name}"(${named}) r`
    : `select to_json(public."${name}"(${named})) as value ${from}`;
  try {
    const value = await asRole(db, role, async (tx) => (await tx.query<{ value: unknown }>(sql, params)).rows[0]?.value ?? null);
    return match.returns_void ? { status: 204, body: null } : { status: 200, body: match.returns_set || match.scalar ? value : (value as unknown[])[0] ?? null };
  } catch (error) {
    return apiError(error);
  }
}

/** Leituras `select` com filtros `eq` e `in`, as únicas que o painel faz direto em tabela. */
async function readTable(db: PGlite, role: "anon" | "service_role", table: string, query: URLSearchParams) {
  const columns = (query.get("select") ?? "*").replace(/\s/g, "");
  if (!IDENTIFIER.test(table) || (columns !== "*" && !columns.split(",").every((item) => IDENTIFIER.test(item)))) {
    return { status: 400, body: { code: "PGRST100", message: `leitura não emulada: ${table}`, details: null, hint: null } };
  }
  const where: string[] = [];
  const params: unknown[] = [];
  for (const [column, value] of query) {
    if (["select", "order", "limit", "offset"].includes(column)) continue;
    const eq = value.match(/^eq\.(.*)$/);
    const list = value.match(/^in\.\((.*)\)$/);
    if (!IDENTIFIER.test(column) || (!eq && !list)) return { status: 400, body: { code: "PGRST100", message: `filtro não emulado: ${column}`, details: null, hint: null } };
    params.push(eq ? eq[1] : list![1].split(",").map((item) => item.replace(/^"|"$/g, "")));
    where.push(eq ? `${column}::text = $${params.length}` : `${column}::text = any($${params.length}::text[])`);
  }
  try {
    const sql = `select coalesce(json_agg(r), '[]'::json) as value from (select ${columns} from public.${table}${where.length ? ` where ${where.join(" and ")}` : ""}) r`;
    return { status: 200, body: await asRole(db, role, async (tx) => (await tx.query<{ value: unknown }>(sql, params)).rows[0].value) };
  } catch (error) {
    return apiError(error);
  }
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) as Record<string, unknown> : {};
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(status === 204 ? "" : JSON.stringify(body));
}

function userJson(account: (typeof ACCOUNTS)[number]) {
  return { id: account.id, aud: "authenticated", role: "authenticated", email: account.email, app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z" };
}

function sessionJson(account: (typeof ACCOUNTS)[number]) {
  return { access_token: `sandbox-${account.id}`, token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: `refresh-${account.id}`, user: userJson(account) };
}

const { db, fx } = await buildDatabase();
let sequence = 0;

/** Utilizações pelos caminhos reais do banco, para os indicadores e o histórico. */
async function scenario(input: Record<string, unknown>) {
  const text = (key: string) => String(input[key] ?? "");
  if (input.action === "session") return { sessionId: await fx.makeSession(text("base") === "concha" ? fx.SUNSET_CONCHA.id : fx.IMERSAO.id, { price: Number(input.price ?? 7000), capacity: 60 }) };
  // Etapa 3.1: muda o preço de uma turma fictícia entre a prévia e o envio.
  if (input.action === "price") return fx.rows(`update public.sessions set price_cents = $2 where id = $1::uuid returning id, price_cents`, [text("sessionId"), Number(input.price)]);
  if (input.action === "book") {
    sequence += 1;
    const cpf = String(72_000_000_000 + sequence);
    const booked = await fx.call(
      `public.create_pre_reservation_with_coupon($1::uuid, $2, $3, $4, $5, $6, null, gen_random_uuid(), $7)`,
      [text("sessionId"), `Cliente Fictício ${sequence}`, cpf, `+55619${cpf.slice(-8)}`, `cliente${sequence}@teste.local`, Number(input.quantity ?? 1), text("code")],
    );
    await fx.call(`public.attach_payment_checkout($1::uuid, 'INFINITEPAY', '', 'https://checkout.teste/ficticio')`, [booked.reservationId]);
    return booked;
  }
  if (input.action === "pay") return fx.call(`public.confirm_reservation_payment($1::uuid, 'INFINITEPAY', $2, $3, 'https://recibo.teste/1', '{}'::jsonb)`, [text("reservationId"), `tx-${text("reservationId")}`, Number(input.cents)]);
  if (input.action === "late") return fx.call(`public.reconcile_reservation_payment($1::uuid, 'INFINITEPAY', $2, $3, '', '{}'::jsonb)`, [text("reservationId"), `tx-late-${text("reservationId")}`, Number(input.cents)]);
  if (input.action === "cancel") return fx.call(`public.admin_cancel_reservation($1::uuid, $2::uuid, 'Reembolso fictício')`, [ACCOUNTS[0].id, text("reservationId")]);
  if (input.action === "expire") {
    await fx.rows(`update public.reservations set created_at = now() - interval '3 hours', expires_at = now() - interval '1 minute' where id = $1::uuid`, [text("reservationId")]);
    return fx.rows(`select public.expire_pre_reservations()`);
  }
  if (input.action === "fault") {
    faults.set(text("rpc"), { code: text("code"), message: text("message"), delayMs: Number(input.delayMs ?? 0), times: Number(input.times ?? 1) });
    return { ok: true };
  }
  if (input.action === "reference") {
    const id = await fx.call(`public.record_payment_reference($1::uuid, $2, $3, 'WEBHOOK')`, [text("reservationId"), text("tx"), `slug-${text("tx")}`]);
    if (input.exhaust) await fx.rows(`update public.payment_references set attempts = 12 where id = $1::uuid`, [id]);
    return { id, alert: await fx.call(`public.settle_payment_reference($1::uuid, $2, $3)`, [id, text("verdict"), input.cents === undefined ? null : Number(input.cents)]) };
  }
  if (input.action === "reserve") return fx.reserve(await fx.makeSession(fx.IMERSAO.id, { price: 7000 }), Number(input.quantity ?? 1));
  if (input.action === "manual") return fx.call(`public.admin_confirm_reservation($1::uuid, $2::uuid, 'Pix por fora')`, [ACCOUNTS[0].id, text("reservationId")]);
  if (input.action === "reservation") return fx.one(`select status, total_cents, updated_at from public.reservations where id = $1::uuid`, [text("reservationId")]);
  if (input.action === "audit-payments") return fx.rows(`select action, actor_user_id, reason, metadata from public.admin_audit_log where action like 'PAYMENT_ALERT%' order by created_at`);
  if (input.action === "audit") return fx.rows(`select action, entity_id, actor_user_id, reason, metadata from public.admin_audit_log where entity_type = 'COUPON' order by created_at desc limit 50`);
  throw new Error("ação desconhecida");
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${API_PORT}`);
    const bearer = (request.headers.authorization ?? "").replace(/^Bearer /i, "");

    if (url.pathname === "/__scenario" && request.method === "POST") return send(response, 200, await scenario(await readJson(request)));

    if (url.pathname === "/auth/v1/token") {
      const body = await readJson(request);
      const account = url.searchParams.get("grant_type") === "password"
        ? ACCOUNTS.find((item) => item.email === body.email && body.password === PASSWORD)
        : ACCOUNTS.find((item) => `refresh-${item.id}` === body.refresh_token);
      return account ? send(response, 200, sessionJson(account)) : send(response, 400, { code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" });
    }
    if (url.pathname === "/auth/v1/user") {
      const account = ACCOUNTS.find((item) => `sandbox-${item.id}` === bearer);
      return account ? send(response, 200, userJson(account)) : send(response, 401, { code: 401, error_code: "bad_jwt", msg: "invalid JWT" });
    }
    if (url.pathname === "/auth/v1/logout") return send(response, 204, null);

    const role = request.headers.apikey === SERVICE_KEY ? "service_role" : request.headers.apikey === ANON_KEY ? "anon" : null;
    if (!role) return send(response, 401, { message: "Invalid API key" });

    const rpc = url.pathname.match(/^\/rest\/v1\/rpc\/([a-z0-9_]+)$/)?.[1];
    if (rpc) {
      const args = await readJson(request);
      const fault = faults.get(rpc);
      if (fault) {
        fault.times -= 1;
        if (fault.times <= 0) faults.delete(rpc);
        if (fault.delayMs) await new Promise((resolve) => setTimeout(resolve, fault.delayMs));
        if (fault.code) return send(response, 500, { code: fault.code, message: fault.message, details: null, hint: null });
      }
      const result = await callRpc(db, role, rpc, args);
      return send(response, result.status, result.body);
    }
    const table = url.pathname.match(/^\/rest\/v1\/([a-z0-9_]+)$/)?.[1];
    if (table && request.method === "GET") {
      const result = await readTable(db, role, table, url.searchParams);
      if (result.status === 200 && String(request.headers.accept).includes("vnd.pgrst.object")) {
        const list = result.body as unknown[];
        return list.length === 1 ? send(response, 200, list[0]) : send(response, 406, { code: "PGRST116", message: "not a single row", details: `The result contains ${list.length} rows`, hint: null });
      }
      return send(response, result.status, result.body);
    }
    return send(response, 404, { message: "não emulado" });
  } catch (error) {
    return send(response, 500, { message: error instanceof Error ? error.message : String(error) });
  }
});

server.listen(API_PORT, "127.0.0.1", () => {
  console.log(`Banco fictício e API em http://127.0.0.1:${API_PORT}; site em http://localhost:${SITE_PORT}/login`);
  const command = process.argv.includes("--producao") ? ["start"] : ["dev"];
  const site = spawn(process.execPath, ["node_modules/next/dist/bin/next", ...command, "-H", "127.0.0.1", "-p", String(SITE_PORT)], {
    stdio: "inherit",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      NODE_ENV: command[0] === "dev" ? "development" : "production",
      // Limite de cupom: fora da Vercel, um balde local só porque este processo pediu.
      COUPON_RATE_LIMIT_LOCAL_BUCKET: "1",
      NEXT_TELEMETRY_DISABLED: "1",
      NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${API_PORT}`,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON_KEY,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
      NEXT_PUBLIC_SITE_URL: `http://localhost:${SITE_PORT}`,
      COUPONS_ADMIN_ENABLED: process.argv.includes("--painel-desligado") ? "false" : "true",
      COUPONS_CHECKOUT_ENABLED: FORM_COUPONS ? "true" : "false",
    },
  });
  site.on("exit", (code) => process.exit(code ?? 0));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { site.kill(signal); process.exit(0); });
});
