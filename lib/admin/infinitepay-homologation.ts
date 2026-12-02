/**
 * Homologação real dos links protegidos da InfinitePay pelo painel (fase 4B-2).
 *
 * TEMPORÁRIO. Existe para o dono da conta fazer T1–T7 só pelo navegador, com a
 * API Key que já está na Vercel (Sensitive, só Production) e que ninguém consegue
 * ler de volta: ela é usada aqui, no servidor, e em nenhum outro lugar.
 *
 * Fronteiras:
 * - Desligado por padrão: sem `INFINITEPAY_HOMOLOGATION_ENABLED=true` tudo é 404.
 * - Só ADMIN (o papel que o banco chama de dono, `is_active_owner_admin`),
 *   conferido em cada operação; OPERATOR, instrutor e visitante não passam.
 * - Fala só com `POST /links` e `POST /payment_check`. Não lê nem grava o banco
 *   da plataforma (fora o login), não cria reserva, não toca vaga, não pede
 *   webhook nem envia dado de cliente. R$ 1,00 fixo; validade fixa por teste.
 * - Nunca paga nada: pagar é sempre uma pessoa, no app do banco.
 * - O estado (links, identificadores da transação, consultas, anotações) fica em
 *   cookies HttpOnly cifrados com AES-256-GCM e presos ao usuário: o navegador
 *   não lê nada, a URL não carrega identificador de transação e não há migration.
 *   A chave de cifra é derivada (HKDF) da própria API Key: trocar a chave apaga o
 *   estado, e o cookie não revela a chave.
 *
 * Módulo sem Next, testado de verdade; as rotas só traduzem HTTP para cá.
 */

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

import { SITE_URL } from "@/lib/site";

export const HOMOLOGATION_PATH = "/admin/homologacao-infinitepay";
export const RETURN_PATH = "/api/admin/homologacao-infinitepay/retorno";
export const CHECKOUT_API = "https://api.checkout.infinitepay.io";
/** Um real por link. Não há parâmetro para mudar. */
export const PRICE_CENTS = 100;
const GATEWAY_TIMEOUT_MS = 15_000;

/** Links que cada teste cria e por quantos minutos valem. Fixos no servidor. */
export const LINK_TESTS = { t1: 60, t3: 60, t4: 5, t5: 3 } as const;
export type LinkTest = keyof typeof LINK_TESTS;
/** Testes em que alguém pode pagar: exigem autorização explícita na criação. */
export const FINANCIAL_TESTS: readonly LinkTest[] = ["t3", "t4"];
export const SLOTS = ["t1", "t2", "t2b", "t3", "t4", "t5", "t6", "t7"] as const;
export type Slot = (typeof SLOTS)[number];
export const VERDICTS = ["PENDENTE", "APROVADO", "REPROVADO", "INCONCLUSIVO"] as const;
export type Verdict = (typeof VERDICTS)[number];
export type CheckMode = "SEM_CHAVE" | "COM_CHAVE" | "CONTROLE";
export const FINANCIAL_CONFIRMATION = "AUTORIZO";

/** Limites: por usuário, no estado cifrado e, em paralelo, na memória da instância. */
export const LIMITS = {
  minIntervalMs: 5_000,
  gatewayCallsPerDay: 40,
  linksPerTest: 2,
  repeatsPerKind: 3,
  checksPerSlot: 6,
  noteChars: 280,
} as const;

const COOKIE_PREFIX = "aa_h4b_";
export const COOKIE_MAX_AGE = 60 * 60 * 24;
const COOKIE_LIMIT = 3_800;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const NONCE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type Check = {
  at: string; mode: CheckMode; target: "t3" | "t4"; http: number;
  success?: unknown; paid?: unknown; amount?: unknown; paidAmount?: unknown; installments?: unknown; captureMethod?: unknown;
  otherFields?: string[]; error?: string;
};
export type SlotState = {
  verdict: Verdict;
  note: string;
  noteAt?: string;
  link?: { orderNsu: string; validUntil: string; minutes: number; bodyHash: string; url: string | null; http: number; createdAt: string; responseFields?: string[]; error?: string };
  linkAttempts?: number;
  authorizedAt?: string;
  repeats?: Array<{ at: string; http: number; url: string | null; sameLinkAsT1: boolean; identicalBody: boolean; validUntil: string; error?: string }>;
  payment?: { transactionNsu: string; slug: string; captureMethod: string; returnedAt: string };
  checks?: Check[];
};
export type Meta = { ops: number[]; nonces: string[] };
export type HomologationState = { meta: Meta; slots: Record<Slot, SlotState> };

export type Actor = { userId: string; role: string };
export type Deps = {
  enabled: boolean;
  actor: Actor | null;
  apiKey: string | undefined;
  handle: string | undefined;
  cookies: (name: string) => string | undefined;
  fetch: typeof fetch;
  now: () => Date;
  log: (line: string) => void;
  /** Sufixo aleatório do order_nsu; injetável para teste. */
  random?: () => string;
};
export type CookieWrite = { name: string; value: string };
export type Outcome = { status: number; body: Record<string, unknown>; cookies: CookieWrite[]; redirect?: string };

// --- Configuração e acesso ----------------------------------------------------

export function isHomologationEnabled(env: Record<string, string | undefined> = process.env) {
  return env.INFINITEPAY_HOMOLOGATION_ENABLED?.trim() === "true";
}

function configured(deps: Deps) {
  const key = deps.apiKey?.trim() ?? "";
  const handle = deps.handle?.trim().replace(/^\$/, "") ?? "";
  if (!/^[\x21-\x7e]{8,256}$/.test(key) || !/^[A-Za-z0-9._-]{2,64}$/.test(handle)) return null;
  return { key, handle };
}

/** A mesma régua em toda operação, nesta ordem. */
export function gate(deps: Deps, options: { sameOrigin: boolean | null }): Outcome | null {
  if (!deps.enabled) return fail(404, "Recurso não disponível.");
  if (options.sameOrigin === false) return fail(403, "Origem da solicitação inválida.");
  if (!deps.actor) return fail(401, "Sessão administrativa inválida ou expirada.");
  if (deps.actor.role !== "ADMIN") return fail(403, "Somente o administrador principal usa a homologação.");
  if (!configured(deps)) return fail(503, "Homologação sem configuração no servidor.");
  return null;
}

function fail(status: number, message: string, cookies: CookieWrite[] = []): Outcome {
  return { status, body: { message }, cookies };
}

// --- Estado cifrado -------------------------------------------------------------

function cipherKey(apiKey: string) {
  return Buffer.from(hkdfSync("sha256", apiKey, "alma-azul-homologacao-4b", "estado-v1", 32));
}

export function cookieName(slot: Slot | "meta") {
  return `${COOKIE_PREFIX}${slot}`;
}

export function seal(value: unknown, apiKey: string, name: string, userId: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cipherKey(apiKey), iv);
  cipher.setAAD(Buffer.from(`${name}|${userId}`));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

export function unseal<T>(sealed: string | undefined, apiKey: string, name: string, userId: string): T | null {
  if (!sealed || sealed.length > 4_096) return null;
  try {
    const raw = Buffer.from(sealed, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", cipherKey(apiKey), raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(`${name}|${userId}`));
    decipher.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")) as T;
  } catch {
    // Adulterado, de outro usuário, de outra chave ou de outra versão: estado vazio.
    return null;
  }
}

const emptySlot = (): SlotState => ({ verdict: "PENDENTE", note: "" });

export function readState(deps: Deps): HomologationState {
  const config = configured(deps);
  const userId = deps.actor?.userId ?? "";
  const read = <T>(name: string) => (config && userId ? unseal<T>(deps.cookies(name), config.key, name, userId) : null);
  const meta = read<Meta>(cookieName("meta"));
  const slots = Object.fromEntries(SLOTS.map((slot) => [slot, { ...emptySlot(), ...(read<SlotState>(cookieName(slot)) ?? {}) }])) as Record<Slot, SlotState>;
  return { meta: { ops: Array.isArray(meta?.ops) ? meta.ops.filter((item) => typeof item === "number") : [], nonces: Array.isArray(meta?.nonces) ? meta.nonces.filter((item) => typeof item === "string") : [] }, slots };
}

function write(deps: Deps, state: HomologationState, names: Array<Slot | "meta">): CookieWrite[] {
  const config = configured(deps);
  const userId = deps.actor?.userId;
  if (!config || !userId) return [];
  return names.map((slot) => {
    const name = cookieName(slot);
    let value: unknown = slot === "meta" ? state.meta : state.slots[slot];
    let sealed = seal(value, config.key, name, userId);
    // Cabe num cookie: descarta primeiro o histórico mais antigo, nunca o link ou a transação.
    while (sealed.length > COOKIE_LIMIT && slot !== "meta") {
      const current = value as SlotState;
      if (current.checks && current.checks.length > 1) current.checks = current.checks.slice(1);
      else if (current.repeats && current.repeats.length > 1) current.repeats = current.repeats.slice(1);
      else current.note = current.note.slice(0, Math.floor(current.note.length / 2));
      value = current;
      sealed = seal(value, config.key, name, userId);
      if (!current.note && (current.checks?.length ?? 0) <= 1 && (current.repeats?.length ?? 0) <= 1) break;
    }
    if (JSON.stringify(value).includes(config.key)) throw new Error("estado com segredo");
    return { name, value: sealed };
  });
}

// --- Limites ----------------------------------------------------------------------

const memory = new Map<string, number[]>();

/** Só para testes. */
export function resetMemoryLimits() {
  memory.clear();
}

function rateLimited(deps: Deps, state: HomologationState) {
  const now = deps.now().getTime();
  const userId = deps.actor?.userId ?? "";
  const day = now - 86_400_000;
  const fromCookie = state.meta.ops.filter((item) => item > day);
  const fromMemory = (memory.get(userId) ?? []).filter((item) => item > day);
  const all = [...fromCookie, ...fromMemory];
  const last = all.length ? Math.max(...all) : 0;
  if (now - last < LIMITS.minIntervalMs) return "Aguarde alguns segundos entre uma chamada e outra.";
  if (Math.max(fromCookie.length, fromMemory.length) >= LIMITS.gatewayCallsPerDay) return "Limite diário de chamadas da homologação atingido.";
  return null;
}

function registerCall(deps: Deps, state: HomologationState) {
  const now = deps.now().getTime();
  const day = now - 86_400_000;
  state.meta.ops = [...state.meta.ops.filter((item) => item > day), now].slice(-LIMITS.gatewayCallsPerDay);
  const userId = deps.actor?.userId ?? "";
  memory.set(userId, [...(memory.get(userId) ?? []).filter((item) => item > day), now].slice(-LIMITS.gatewayCallsPerDay));
}

/** Mesma ação reenviada (duplo clique, recarga): processada uma vez só. */
function seenNonce(state: HomologationState, nonce: string) {
  if (state.meta.nonces.includes(nonce)) return true;
  state.meta.nonces = [...state.meta.nonces, nonce].slice(-40);
  return false;
}

// --- Pedido à InfinitePay -----------------------------------------------------------

export function formatValidUntil(at: Date) {
  const local = new Date(at.getTime() - 3 * 3_600_000);
  return `${local.toISOString().slice(0, 19)}-03:00`;
}

export function orderNsu(test: LinkTest, at: Date, random: string) {
  if (!/^[a-z0-9]{8}$/.test(random)) throw new Error("sufixo inválido");
  return `homolog-4b-${test}-${at.toISOString().replace(/\D/g, "").slice(0, 14)}-${random}`;
}

export function returnUrl(test: LinkTest) {
  return `${SITE_URL}${RETURN_PATH}?teste=${test}`;
}

/** Determinístico: os mesmos dados dão os mesmos bytes (T2). Sem webhook, sem cliente, sem desconto. */
export function buildLinkBody(input: { handle: string; orderNsu: string; test: LinkTest; validUntil: string }) {
  return JSON.stringify({
    handle: input.handle,
    order_nsu: input.orderNsu,
    items: [{ quantity: 1, price: PRICE_CENTS, description: `Homologação 4B (${input.test}) — teste, não é reserva` }],
    redirect_url: returnUrl(input.test),
    options: { single_payment: true, valid_until: input.validUntil },
  });
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

async function call(deps: Deps, path: "/links" | "/payment_check", body: string, apiKey: string | null) {
  try {
    const response = await deps.fetch(`${CHECKOUT_API}${path}`, {
      method: "POST",
      headers: apiKey ? { "Content-Type": "application/json", "X-Api-Key": apiKey } : { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    });
    const json: unknown = await response.json().catch(() => null);
    return { http: response.status, json: json && typeof json === "object" ? json as Record<string, unknown> : null };
  } catch (error) {
    return { http: 0, json: null, error: error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "FALHA_DE_REDE" };
  }
}

function linkUrlOf(json: Record<string, unknown> | null) {
  const value = json ? json.url ?? json.checkout_url ?? json.link : null;
  if (typeof value !== "string") return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

const CHECK_FIELDS = ["success", "paid", "amount", "paid_amount", "installments", "capture_method"];

// --- Ações --------------------------------------------------------------------------

type Action =
  | { action: "criar"; test: LinkTest; confirmation?: string }
  | { action: "repetir" | "variar" }
  | { action: "consultar"; target: "t3" | "t4"; record: "t3" | "t4" | "t6" | "t7"; mode: CheckMode }
  | { action: "anotar"; slot: Slot; verdict: Verdict; note: string };

/** Valida o corpo inteiro; qualquer campo fora do esperado recusa. */
export function parseAction(input: unknown): { nonce: string; command: Action } | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const value = input as Record<string, unknown>;
  const nonce = typeof value.nonce === "string" ? value.nonce : "";
  if (!NONCE.test(nonce)) return null;
  const keys = Object.keys(value).sort().join(",");
  if (value.action === "criar" && typeof value.test === "string" && value.test in LINK_TESTS) {
    if (keys !== "action,nonce,test" && keys !== "action,confirmation,nonce,test") return null;
    if (value.confirmation !== undefined && typeof value.confirmation !== "string") return null;
    return { nonce, command: { action: "criar", test: value.test as LinkTest, confirmation: value.confirmation as string | undefined } };
  }
  if ((value.action === "repetir" || value.action === "variar") && keys === "action,nonce") return { nonce, command: { action: value.action } };
  if (value.action === "consultar" && keys === "action,mode,nonce,record,target") {
    const target = value.target, record = value.record, mode = value.mode;
    const valid = (target === "t3" || target === "t4") && (mode === "SEM_CHAVE" || mode === "COM_CHAVE" || mode === "CONTROLE")
      && ((record === target && mode === "SEM_CHAVE") || (record === "t6" && target === "t3") || (record === "t7" && mode === "SEM_CHAVE"));
    return valid ? { nonce, command: { action: "consultar", target, record, mode } as Action } : null;
  }
  if (value.action === "anotar" && keys === "action,nonce,note,slot,verdict") {
    if (typeof value.slot !== "string" || !(SLOTS as readonly string[]).includes(value.slot)) return null;
    if (typeof value.verdict !== "string" || !(VERDICTS as readonly string[]).includes(value.verdict)) return null;
    if (typeof value.note !== "string") return null;
    const note = value.note.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    if (note.length > LIMITS.noteChars) return null;
    return { nonce, command: { action: "anotar", slot: value.slot as Slot, verdict: value.verdict as Verdict, note } };
  }
  return null;
}

export async function handleAction(input: unknown, deps: Deps, sameOrigin: boolean): Promise<Outcome> {
  const blocked = gate(deps, { sameOrigin });
  if (blocked) return blocked;
  const parsed = parseAction(input);
  if (!parsed) return fail(400, "Solicitação inválida.");
  const config = configured(deps)!;
  const state = readState(deps);
  if (seenNonce(state, parsed.nonce)) return fail(409, "Esta ação já foi processada.");
  const command = parsed.command;
  const stamp = deps.now().toISOString();

  if (command.action === "anotar") {
    const slot = state.slots[command.slot];
    slot.verdict = command.verdict;
    slot.note = command.note;
    slot.noteAt = stamp;
    deps.log(`[homologacao-4b] anotar ${command.slot} ${command.verdict}`);
    return { status: 200, body: { message: "Anotação registrada." }, cookies: write(deps, state, ["meta", command.slot]) };
  }

  const limited = rateLimited(deps, state);
  if (limited) return fail(429, limited, write(deps, state, ["meta"]));

  if (command.action === "criar") {
    const slot = state.slots[command.test];
    if (FINANCIAL_TESTS.includes(command.test) && command.confirmation !== FINANCIAL_CONFIRMATION) {
      return fail(400, `Teste com pagamento real: confirme digitando ${FINANCIAL_CONFIRMATION}.`, write(deps, state, ["meta"]));
    }
    if (slot.link?.url) return fail(409, "Este teste já tem um link. Use o que está na tela.", write(deps, state, ["meta"]));
    if ((slot.linkAttempts ?? 0) >= LIMITS.linksPerTest) return fail(429, "Limite de links deste teste atingido.", write(deps, state, ["meta"]));
    const at = deps.now();
    const minutes = LINK_TESTS[command.test];
    const nsu = orderNsu(command.test, at, (deps.random ?? (() => randomBytes(4).toString("hex")))());
    const validUntil = formatValidUntil(new Date(at.getTime() + minutes * 60_000));
    const body = buildLinkBody({ handle: config.handle, orderNsu: nsu, test: command.test, validUntil });
    registerCall(deps, state);
    const reply = await call(deps, "/links", body, config.key);
    const url = linkUrlOf(reply.json);
    slot.linkAttempts = (slot.linkAttempts ?? 0) + 1;
    if (FINANCIAL_TESTS.includes(command.test)) slot.authorizedAt = stamp;
    slot.link = { orderNsu: nsu, validUntil, minutes, bodyHash: hash(body), url, http: reply.http, createdAt: stamp, responseFields: reply.json ? Object.keys(reply.json).slice(0, 20) : undefined, error: reply.error };
    deps.log(`[homologacao-4b] criar ${command.test} http=${reply.http}${reply.error ? ` ${reply.error}` : ""}`);
    return { status: url ? 201 : 502, body: { message: url ? "Link criado." : "A InfinitePay não devolveu um link." }, cookies: write(deps, state, ["meta", command.test]) };
  }

  if (command.action === "repetir" || command.action === "variar") {
    const original = state.slots.t1.link;
    if (!original?.url) return fail(409, "Crie primeiro o link do T1.", write(deps, state, ["meta"]));
    const slotName: Slot = command.action === "repetir" ? "t2" : "t2b";
    const slot = state.slots[slotName];
    if ((slot.repeats?.length ?? 0) >= LIMITS.repeatsPerKind) return fail(429, "Limite de repetições atingido.", write(deps, state, ["meta"]));
    const validUntil = command.action === "repetir" ? original.validUntil : formatValidUntil(new Date(Date.parse(original.validUntil) + 60_000));
    const body = buildLinkBody({ handle: config.handle, orderNsu: original.orderNsu, test: "t1", validUntil });
    registerCall(deps, state);
    const reply = await call(deps, "/links", body, config.key);
    const url = linkUrlOf(reply.json);
    slot.repeats = [...(slot.repeats ?? []), { at: stamp, http: reply.http, url, sameLinkAsT1: Boolean(url) && url === original.url, identicalBody: hash(body) === original.bodyHash, validUntil, error: reply.error }];
    deps.log(`[homologacao-4b] ${command.action} http=${reply.http}`);
    return { status: 200, body: { message: url ? (url === original.url ? "Mesmo link do T1." : "Link diferente do T1.") : "Sem link na resposta." }, cookies: write(deps, state, ["meta", slotName]) };
  }

  if (command.action !== "consultar") return fail(400, "Solicitação inválida.");
  const payment = state.slots[command.target].payment;
  const link = state.slots[command.target].link;
  if (!payment || !link) return fail(409, "Ainda não há pagamento registrado para este teste.", write(deps, state, ["meta"]));
  const slot = state.slots[command.record];
  const body = JSON.stringify({ handle: config.handle, order_nsu: link.orderNsu, transaction_nsu: payment.transactionNsu, slug: command.mode === "CONTROLE" ? `${payment.slug}x` : payment.slug });
  registerCall(deps, state);
  const reply = await call(deps, "/payment_check", body, command.mode === "COM_CHAVE" ? config.key : null);
  slot.checks = [...(slot.checks ?? []), checkOf(reply, command.target, command.mode, stamp)].slice(-LIMITS.checksPerSlot);
  deps.log(`[homologacao-4b] consultar ${command.record}/${command.target} ${command.mode} http=${reply.http}`);
  return { status: 200, body: { message: "Consulta registrada." }, cookies: write(deps, state, ["meta", command.record]) };
}

function checkOf(reply: { http: number; json: Record<string, unknown> | null; error?: string }, target: "t3" | "t4", mode: CheckMode, at: string): Check {
  const json = reply.json ?? {};
  return {
    at, mode, target, http: reply.http,
    success: json.success, paid: json.paid, amount: json.amount, paidAmount: json.paid_amount, installments: json.installments, captureMethod: json.capture_method,
    otherFields: Object.keys(json).filter((key) => !CHECK_FIELDS.includes(key)).slice(0, 20),
    error: reply.error,
  };
}

/**
 * Volta da InfinitePay depois de um pagamento. Guarda só os identificadores
 * necessários (nada do comprovante), consulta sem chave e redireciona para a
 * página sem nenhum identificador na URL.
 */
export async function handleReturn(params: URLSearchParams, deps: Deps): Promise<Outcome> {
  const blocked = gate(deps, { sameOrigin: null });
  if (blocked?.status === 401) return { ...blocked, redirect: `/login?next=${encodeURIComponent(HOMOLOGATION_PATH)}` };
  if (blocked) return blocked;
  const test = params.get("teste") ?? "";
  const state = readState(deps);
  const done = (code: string, names: Array<Slot | "meta"> = []) => ({ status: 303, body: {}, cookies: write(deps, state, names), redirect: `${HOMOLOGATION_PATH}?retorno=${code}` });
  if (!(test in LINK_TESTS)) return done("invalido");
  const slotName = test as LinkTest;
  const slot = state.slots[slotName];
  const nsu = params.get("order_nsu") ?? "", transaction = params.get("transaction_nsu") ?? "", slug = params.get("slug") ?? "";
  const capture = (params.get("capture_method") ?? "").slice(0, 32);
  if (!slot.link || nsu !== slot.link.orderNsu || !ID.test(transaction) || !ID.test(slug) || !/^[a-z_]{0,32}$/.test(capture)) return done("invalido");
  if (slot.payment && slot.payment.transactionNsu !== transaction) {
    // Segunda transação no mesmo link: é exatamente o que o T3 quer provar que não acontece.
    const alarm: Check = { at: deps.now().toISOString(), mode: "SEM_CHAVE", target: slotName === "t4" ? "t4" : "t3", http: 0, error: "SEGUNDA_TRANSACAO_NO_MESMO_LINK" };
    slot.checks = [...(slot.checks ?? []), alarm].slice(-LIMITS.checksPerSlot);
    deps.log(`[homologacao-4b] retorno ${slotName} segunda transação`);
    return done("segunda-transacao", [slotName]);
  }
  slot.payment = { transactionNsu: transaction, slug, captureMethod: capture, returnedAt: deps.now().toISOString() };
  deps.log(`[homologacao-4b] retorno ${slotName}`);
  if ((slotName === "t3" || slotName === "t4") && !rateLimited(deps, state)) {
    const config = configured(deps)!;
    registerCall(deps, state);
    const reply = await call(deps, "/payment_check", JSON.stringify({ handle: config.handle, order_nsu: nsu, transaction_nsu: transaction, slug }), null);
    slot.checks = [...(slot.checks ?? []), checkOf(reply, slotName, "SEM_CHAVE", deps.now().toISOString())].slice(-LIMITS.checksPerSlot);
    deps.log(`[homologacao-4b] consultar ${slotName} SEM_CHAVE http=${reply.http}`);
  }
  return done(slotName, ["meta", slotName]);
}

/** O que a página mostra. Nunca a chave; o link de pagamento só para quem já passou pela régua. */
export function summarize(state: HomologationState) {
  return { slots: state.slots, callsToday: state.meta.ops.length, limits: LIMITS };
}
export type HomologationSummary = ReturnType<typeof summarize>;
