/**
 * Homologação real dos links protegidos da InfinitePay pelo painel (fase 4B-2).
 *
 * TEMPORÁRIO. Existe para o dono da conta fazer T1–T7 só pelo navegador, com a
 * API Key que já está na Vercel (Sensitive, só Production) e que ninguém consegue
 * ler de volta: ela é usada aqui, no servidor, e em nenhum outro lugar.
 *
 * Fronteiras:
 * - Desligado por padrão: sem `INFINITEPAY_HOMOLOGATION_ENABLED=true` tudo é 404.
 * - Só ADMIN (o papel que o banco chama de dono), conferido em cada operação.
 * - Fala só com `POST /links` e `POST /payment_check`. Não lê nem grava o banco
 *   (fora o login), não cria reserva, não toca vaga, não pede webhook nem envia
 *   dado de cliente. R$ 1,00 fixo; validade fixa por teste. Nunca paga nada.
 * - Estado em cookies HttpOnly, comprimidos e cifrados (AES-256-GCM, chave
 *   derivada da API Key), presos ao usuário e à sessão de homologação, com
 *   caminho restrito à página e um vencimento único para todos.
 *
 * Envio em três passos, nenhum automático:
 * - `preparar` grava o pedido (identificador e validade) no estado, sem rede;
 * - `armar` grava no estado, ANTES de qualquer chamada, que um envio vai começar,
 *   com um token de uso único — sem rede;
 * - `enviar` só aceita esse token e manda exatamente o pedido preparado.
 * Assim o estado distingue "nunca enviado" (não armado) de "envio possivelmente
 * iniciado sem resultado" (armado e sem resultado registrado), seja qual for a
 * causa: resposta perdida, página recarregada, aba fechada, rede ou função
 * interrompida. No segundo caso, armar de novo exige confirmação explícita, e o
 * reenvio é sempre do mesmo pedido — nunca um identificador novo em silêncio.
 * Bytes idênticos NÃO garantem idempotência na InfinitePay: é o que o T2 mede.
 */

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";

import { SITE_URL } from "@/lib/site";

export const HOMOLOGATION_PATH = "/admin/homologacao-infinitepay";
export const ACTION_PATH = `${HOMOLOGATION_PATH}/acao`;
export const RETURN_PATH = `${HOMOLOGATION_PATH}/retorno`;
export const CHECKOUT_API = "https://api.checkout.infinitepay.io";
/** Um real por link. Não há parâmetro para mudar. */
export const PRICE_CENTS = 100;
/** Abaixo do `maxDuration` (30 s) das rotas, com folga para gravar o estado. */
export const GATEWAY_TIMEOUT_MS = 12_000;
/** Duração da sessão de homologação; todos os cookies vencem juntos. */
export const SESSION_MS = 24 * 60 * 60 * 1000;

export const LINK_TESTS = ["t1", "t3", "t4", "t5"] as const;
export type LinkTest = (typeof LINK_TESTS)[number];
const LINK_MINUTES: Readonly<Record<LinkTest, number>> = Object.freeze({ t1: 60, t3: 60, t4: 5, t5: 3 });
export const FINANCIAL_TESTS: readonly LinkTest[] = ["t3", "t4"];
export const SLOTS = ["t1", "t2", "t2b", "t3", "t4", "t5", "t6", "t7"] as const;
export type Slot = (typeof SLOTS)[number];
export const VERDICTS = ["PENDENTE", "APROVADO", "REPROVADO", "INCONCLUSIVO"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const CHECK_MODES = ["SEM_CHAVE", "COM_CHAVE", "CONTROLE"] as const;
export type CheckMode = (typeof CHECK_MODES)[number];
export type Outcome3 = "SUCESSO" | "DEFINITIVA" | "INCONCLUSIVA";
export const FINANCIAL_CONFIRMATION = "AUTORIZO";
export const RESET_CONFIRMATION = "REINICIAR";
export const DISCARD_CONFIRMATION = "DESCARTAR";

/** Limites desta ferramenta. Valem por navegador e por instância do servidor — não são globais. */
export const LIMITS = {
  minIntervalMs: 5_000,
  gatewayCallsPerSession: 40,
  sendsPerLink: 3,
  repeatsPerKind: 3,
  checksPerSlot: 3,
  noteChars: 160,
  /** Margem mínima de validade para (re)enviar um pedido preparado. */
  minRemainingMs: 2 * 60_000,
  /** Um envio armado precisa sair logo; depois disso, arma-se de novo (com confirmação). */
  armedTtlMs: 2 * 60_000,
  armsPerLink: 6,
} as const;
/** Teto de todos os cookies da homologação juntos (nomes + valores). */
export const COOKIE_BUDGET = 7_000;

const COOKIE_PREFIX = "aa_h4b_";
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const NONCE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FIELD_NAME = /^[A-Za-z0-9_.-]{1,24}$/;

export const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T => typeof value === "string" && (list as readonly string[]).includes(value);

// --- Estado ------------------------------------------------------------------------

export type Check = { at: number; mode: CheckMode; target: "t3" | "t4"; http: number; paid: boolean | null; amount: number | null; paidAmount: number | null; extra: string[]; error?: string };
export type Attempt = { at: number; http: number; outcome: Outcome3; url?: string; fields?: string[]; error?: string; resend: boolean; token: string };
/** Pedido de link preparado: tudo o que define os bytes enviados. */
export type Prepared = {
  orderNsu: string; validUntil: string; minutes: number; preparedAt: number; bodyHash: string; attempts: Attempt[]; returnSeen?: boolean;
  /** Gravado antes do envio. Armado sem resultado = o envio pode ter começado. */
  armed?: { token: string; at: number; resend: boolean };
  arms?: number;
};
export type SendStatus = "NUNCA_ENVIADO" | "ENVIO_SEM_RESULTADO" | "COM_LINK" | "RECUSADO" | "INCONCLUSIVO";

/** Situação do envio de um pedido, só a partir do estado gravado. */
export function sendStatus(link: Prepared | undefined): SendStatus | null {
  if (!link) return null;
  if (link.attempts.some((item) => item.outcome === "SUCESSO")) return "COM_LINK";
  if (link.armed && !link.attempts.some((item) => item.token === link.armed?.token)) return "ENVIO_SEM_RESULTADO";
  const last = link.attempts.at(-1);
  if (!last) return "NUNCA_ENVIADO";
  return last.outcome === "DEFINITIVA" ? "RECUSADO" : "INCONCLUSIVO";
}
export type SlotState = {
  sid: string;
  verdict: Verdict;
  note: string;
  noteAt?: number;
  link?: Prepared;
  discarded?: string[];
  authorizedAt?: number;
  repeats?: Array<{ at: number; http: number; outcome: Outcome3; sameLinkAsT1: boolean; identicalBody: boolean; validUntil: string; error?: string }>;
  payment?: { transactionNsu: string; slug: string; captureMethod: string; returnedAt: number };
  checks?: Check[];
};
export type Meta = { v: 2; sid: string; start: number; exp: number; seq: number; used: Slot[]; calls: number; last: number; nonces: string[] };
export type Health = "INICIAL" | "VALIDO" | "INCONSISTENTE";
export type HomologationState = { health: Health; problems: string[]; meta: Meta | null; slots: Record<Slot, SlotState | null> };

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
};
export type CookieWrite = { name: string; value: string; expires: number };
export type Outcome = { status: number; body: Record<string, unknown>; cookies: CookieWrite[]; redirect?: string };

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
  if (!deps.actor) return fail(401, "Sessão administrativa inválida ou expirada.");
  if (deps.actor.role !== "ADMIN") return fail(403, "Somente o administrador principal usa a homologação.");
  if (options.sameOrigin === false) return fail(403, "Origem da solicitação inválida.");
  if (!configured(deps)) return fail(503, "Homologação sem configuração no servidor.");
  return null;
}

function fail(status: number, message: string, cookies: CookieWrite[] = [], extra: Record<string, unknown> = {}): Outcome {
  return { status, body: { message, ...extra }, cookies };
}

export function cookieName(slot: Slot | "meta") {
  return `${COOKIE_PREFIX}${slot}`;
}
export const COOKIE_NAMES = [cookieName("meta"), ...SLOTS.map((slot) => cookieName(slot))];

function cipherKey(apiKey: string) {
  return Buffer.from(hkdfSync("sha256", apiKey, "alma-azul-homologacao-4b", "estado-v2", 32));
}

export function seal(value: unknown, apiKey: string, name: string, userId: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cipherKey(apiKey), iv);
  cipher.setAAD(Buffer.from(`${name}|${userId}`));
  const data = Buffer.concat([cipher.update(deflateRawSync(Buffer.from(JSON.stringify(value), "utf8"))), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

export function unseal<T>(sealed: string | undefined, apiKey: string, name: string, userId: string): T | null {
  if (!sealed || sealed.length > 4_096) return null;
  try {
    const raw = Buffer.from(sealed, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", cipherKey(apiKey), raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(`${name}|${userId}`));
    decipher.setAuthTag(raw.subarray(12, 28));
    const plain = inflateRawSync(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]), { maxOutputLength: 32_768 });
    return JSON.parse(plain.toString("utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * Lê e classifica o estado. INICIAL: nenhum cookie. VALIDO: tudo decifra e
 * pertence à mesma sessão. INCONSISTENTE: algo não decifra, é de outra sessão,
 * venceu, ou falta um teste que a sessão diz ter. Exclusão completa dos cookies
 * é indistinguível de INICIAL: não há estado no servidor (limitação documentada).
 */
export function readState(deps: Deps): HomologationState {
  const slots = Object.fromEntries(SLOTS.map((slot) => [slot, null])) as Record<Slot, SlotState | null>;
  const config = configured(deps);
  const userId = deps.actor?.userId ?? "";
  const problems: string[] = [];
  const present = COOKIE_NAMES.filter((name) => Boolean(deps.cookies(name)));
  if (!config || !userId || !present.length) return { health: "INICIAL", problems, meta: null, slots };
  const meta = normalizeMeta(unseal<unknown>(deps.cookies(cookieName("meta")), config.key, cookieName("meta"), userId));
  if (!meta) problems.push(present.includes(cookieName("meta")) ? "Registro principal ilegível ou adulterado." : "Registro principal ausente.");
  else if (deps.now().getTime() >= meta.exp) problems.push("A sessão de homologação venceu.");
  for (const slot of SLOTS) {
    const name = cookieName(slot);
    if (!present.includes(name)) {
      if (meta?.used.includes(slot)) problems.push(`Registro do ${slot.toUpperCase()} perdido.`);
      continue;
    }
    const value = normalizeSlot(unseal<unknown>(deps.cookies(name), config.key, name, userId));
    if (!value) { problems.push(`Registro do ${slot.toUpperCase()} ilegível ou adulterado.`); continue; }
    if (meta && value.sid !== meta.sid) { problems.push(`Registro do ${slot.toUpperCase()} é de outra sessão.`); continue; }
    slots[slot] = value;
  }
  return { health: problems.length ? "INCONSISTENTE" : "VALIDO", problems, meta, slots };
}

function num(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function str(value: unknown, pattern: RegExp) {
  return typeof value === "string" && pattern.test(value) ? value : null;
}

/** Só os campos conhecidos, com os tipos certos: nenhuma chave dinâmica vinda do cookie. */
function normalizeMeta(raw: unknown): Meta | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const sid = str(value.sid, /^[0-9a-f]{12}$/), start = num(value.start), exp = num(value.exp);
  if (value.v !== 2 || !sid || start === null || exp === null) return null;
  return {
    v: 2, sid, start, exp,
    seq: num(value.seq) ?? 0,
    used: Array.isArray(value.used) ? value.used.filter((item): item is Slot => isOneOf(SLOTS, item)) : [],
    calls: num(value.calls) ?? 0,
    last: num(value.last) ?? 0,
    nonces: Array.isArray(value.nonces) ? value.nonces.filter((item): item is string => typeof item === "string" && /^[0-9a-f]{8}$/.test(item)).slice(-20) : [],
  };
}

function normalizeSlot(raw: unknown): SlotState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const sid = str(value.sid, /^[0-9a-f]{12}$/);
  if (!sid || !isOneOf(VERDICTS, value.verdict) || typeof value.note !== "string") return null;
  // Gravado por nós e autenticado pela cifra; a normalização só garante a forma.
  return { ...(value as unknown as SlotState), sid, verdict: value.verdict, note: value.note.slice(0, LIMITS.noteChars) };
}

function newMeta(deps: Deps): Meta {
  const start = deps.now().getTime();
  return { v: 2, sid: randomBytes(6).toString("hex"), start, exp: start + SESSION_MS, seq: 0, used: [], calls: 0, last: 0, nonces: [] };
}

const emptySlot = (sid: string): SlotState => ({ sid, verdict: "PENDENTE", note: "" });

function sizeOf(name: string, value: string) {
  return name.length + value.length + 2;
}

/**
 * Grava meta e os testes alterados, todos com o mesmo vencimento. Antes de
 * gravar, confere o teto de todos os cookies juntos (os que já estão no
 * navegador mais os novos); se passar, encurta o histórico do teste alterado
 * (consultas, repetições, anotação) e, se ainda assim passar, recusa (null).
 */
function write(deps: Deps, meta: Meta, slots: Partial<Record<Slot, SlotState>>, replaceAll = false): CookieWrite[] | null {
  const config = configured(deps);
  const userId = deps.actor?.userId;
  if (!config || !userId) return null;
  const changed = SLOTS.filter((slot) => Object.hasOwn(slots, slot));
  meta.used = [...new Set([...meta.used, ...changed])];
  const sealedSlots = new Map<Slot, string>();
  const reseal = (slot: Slot) => sealedSlots.set(slot, seal(slots[slot], config.key, cookieName(slot), userId));
  for (const slot of changed) reseal(slot);
  let sealedMeta = seal(meta, config.key, cookieName("meta"), userId);
  const total = () => COOKIE_NAMES.reduce((sum, name) => {
    if (name === cookieName("meta")) return sum + sizeOf(name, sealedMeta);
    const slot = SLOTS.find((item) => cookieName(item) === name)!;
    const value = sealedSlots.get(slot) ?? (replaceAll ? undefined : deps.cookies(name));
    return value ? sum + sizeOf(name, value) : sum;
  }, 0);
  for (let round = 0; total() > COOKIE_BUDGET && round < 6; round += 1) {
    for (const slot of changed) {
      const value = slots[slot]!;
      if (value.checks && value.checks.length > 1) value.checks = value.checks.slice(-1);
      else if (value.repeats && value.repeats.length > 1) value.repeats = value.repeats.slice(-1);
      else if (value.note) value.note = value.note.slice(0, Math.floor(value.note.length / 2));
      reseal(slot);
    }
    sealedMeta = seal(meta, config.key, cookieName("meta"), userId);
  }
  if (total() > COOKIE_BUDGET) return null;
  if (changed.some((slot) => JSON.stringify(slots[slot]).includes(config.key))) return null;
  return [
    { name: cookieName("meta"), value: sealedMeta, expires: meta.exp },
    ...changed.map((slot) => ({ name: cookieName(slot), value: sealedSlots.get(slot)!, expires: meta.exp })),
  ];
}

/** Apaga todos os cookies da homologação (reinício explícito). */
function clearAll(): CookieWrite[] {
  return COOKIE_NAMES.map((name) => ({ name, value: "", expires: 0 }));
}

// --- Limites ----------------------------------------------------------------------

const memory = new Map<string, { last: number; calls: number; since: number }>();
/** Tokens de envio já usados nesta instância: barra a repetição do mesmo envio armado. */
const usedTokens = new Set<string>();

/** Só para testes. */
export function resetMemoryLimits() {
  memory.clear();
  usedTokens.clear();
}

function rateLimited(deps: Deps, meta: Meta) {
  const now = deps.now().getTime();
  const local = memory.get(deps.actor?.userId ?? "");
  const last = Math.max(meta.last, local?.last ?? 0);
  if (now - last < LIMITS.minIntervalMs) return "Aguarde alguns segundos entre uma chamada e outra.";
  const localCalls = local && now - local.since < SESSION_MS ? local.calls : 0;
  if (Math.max(meta.calls, localCalls) >= LIMITS.gatewayCallsPerSession) return "Limite de chamadas desta sessão de homologação atingido.";
  return null;
}

function registerCall(deps: Deps, meta: Meta) {
  const now = deps.now().getTime();
  meta.calls += 1;
  meta.last = now;
  const userId = deps.actor?.userId ?? "";
  const local = memory.get(userId);
  memory.set(userId, local && now - local.since < SESSION_MS ? { last: now, calls: local.calls + 1, since: local.since } : { last: now, calls: 1, since: now });
}

/** Mesma ação reenviada (duplo clique, recarga): processada uma vez só. */
function seenNonce(meta: Meta, nonce: string) {
  const short = createHash("sha256").update(nonce).digest("hex").slice(0, 8);
  if (meta.nonces.includes(short)) return true;
  meta.nonces = [...meta.nonces, short].slice(-20);
  return false;
}

// --- Pedido à InfinitePay -----------------------------------------------------------

export function formatValidUntil(at: Date) {
  const local = new Date(at.getTime() - 3 * 3_600_000);
  return `${local.toISOString().slice(0, 19)}-03:00`;
}

/**
 * Validade arredondada para o minuto seguinte: duas preparações quase simultâneas
 * (duas abas, duas instâncias) produzem o mesmo pedido, byte a byte.
 */
export function roundedValidUntil(now: number, minutes: number) {
  return formatValidUntil(new Date(Math.ceil((now + minutes * 60_000) / 60_000) * 60_000));
}

/** Determinístico na sessão: a mesma preparação dá sempre o mesmo identificador. */
export function orderNsuFor(test: LinkTest, sid: string, seq: number) {
  return `homolog-4b-${test}-${sid}-${seq}`;
}

export function returnUrl(test: LinkTest) {
  return `${SITE_URL}${RETURN_PATH}?teste=${test}`;
}

/** Os bytes do pedido saem só destes campos: identificador, validade, teste e handle. */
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

type Reply = { http: number; json: Record<string, unknown> | null; error?: "TIMEOUT" | "FALHA_DE_REDE" | "RESPOSTA_ILEGIVEL" };

async function call(deps: Deps, path: "/links" | "/payment_check", body: string, apiKey: string | null): Promise<Reply> {
  try {
    const response = await deps.fetch(`${CHECKOUT_API}${path}`, {
      method: "POST",
      headers: apiKey ? { "Content-Type": "application/json", "X-Api-Key": apiKey } : { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    });
    const text = await response.text().catch(() => "");
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { json = null; }
    const valid = Boolean(json) && typeof json === "object" && !Array.isArray(json);
    return { http: response.status, json: valid ? json as Record<string, unknown> : null, ...(valid || !text ? {} : { error: "RESPOSTA_ILEGIVEL" as const }) };
  } catch (error) {
    return { http: 0, json: null, error: error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "FALHA_DE_REDE" };
  }
}

/** URL de link utilizável: https, curta, sem espaço e sem a chave. */
function linkUrlOf(json: Record<string, unknown> | null, apiKey: string) {
  const value = json ? json.url ?? json.checkout_url ?? json.link : null;
  if (typeof value !== "string" || value.length > 300 || /\s/.test(value) || value.includes(apiKey)) return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

/** Só nomes de campo simples, para saber o formato da resposta sem guardar valores. */
function fieldNames(json: Record<string, unknown> | null) {
  return json ? Object.keys(json).filter((key) => FIELD_NAME.test(key)).slice(0, 10) : [];
}

/** Recusa certa = a InfinitePay disse que não criou. Todo o resto é desconhecido. */
export function classify(reply: { http: number }, url: string | null): Outcome3 {
  if (url && reply.http >= 200 && reply.http < 300) return "SUCESSO";
  if ([400, 401, 403, 404, 422].includes(reply.http)) return "DEFINITIVA";
  return "INCONCLUSIVA";
}

const CHECK_FIELDS = ["success", "paid", "amount", "paid_amount", "installments", "capture_method"];

function checkOf(reply: Reply, target: "t3" | "t4", mode: CheckMode, at: number): Check {
  const json = reply.json ?? {};
  const bool = (value: unknown) => (typeof value === "boolean" ? value : null);
  return {
    at, mode, target, http: reply.http,
    paid: bool(json.paid), amount: num(json.amount), paidAmount: num(json.paid_amount),
    extra: fieldNames(reply.json).filter((key) => !CHECK_FIELDS.includes(key)).slice(0, 6),
    ...(reply.error ? { error: reply.error } : {}),
  };
}

// --- Ações --------------------------------------------------------------------------

type Command =
  | { action: "preparar"; test: LinkTest; confirmation?: string }
  | { action: "armar"; test: LinkTest; resend: boolean }
  | { action: "enviar"; test: LinkTest; token: string }
  | { action: "descartar"; test: LinkTest; confirmation: string }
  | { action: "repetir" | "variar" }
  | { action: "consultar"; target: "t3" | "t4"; record: "t3" | "t4" | "t6" | "t7"; mode: CheckMode }
  | { action: "anotar"; slot: Slot; verdict: Verdict; note: string }
  | { action: "reiniciar"; confirmation: string; checked: boolean };

function hasExactly(value: Record<string, unknown>, keys: string[]) {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

const shortText = (value: unknown): value is string => typeof value === "string" && value.length <= 16;

/** Valida o corpo inteiro com listas fechadas; qualquer campo a mais recusa. */
export function parseAction(input: unknown): { nonce: string; command: Command } | null {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype) return null;
  const value = input as Record<string, unknown>;
  const nonce = Object.hasOwn(value, "nonce") && typeof value.nonce === "string" ? value.nonce : "";
  if (!NONCE.test(nonce) || !Object.hasOwn(value, "action")) return null;
  switch (value.action) {
    case "preparar":
      if (!isOneOf(LINK_TESTS, value.test)) return null;
      if (hasExactly(value, ["action", "nonce", "test"])) return { nonce, command: { action: "preparar", test: value.test } };
      if (hasExactly(value, ["action", "confirmation", "nonce", "test"]) && shortText(value.confirmation)) {
        return { nonce, command: { action: "preparar", test: value.test, confirmation: value.confirmation } };
      }
      return null;
    case "armar":
      return isOneOf(LINK_TESTS, value.test) && hasExactly(value, ["action", "nonce", "resend", "test"]) && typeof value.resend === "boolean"
        ? { nonce, command: { action: "armar", test: value.test, resend: value.resend } } : null;
    case "enviar":
      return isOneOf(LINK_TESTS, value.test) && hasExactly(value, ["action", "nonce", "test", "token"]) && typeof value.token === "string" && /^[0-9a-f]{16}$/.test(value.token)
        ? { nonce, command: { action: "enviar", test: value.test, token: value.token } } : null;
    case "descartar":
      return isOneOf(LINK_TESTS, value.test) && hasExactly(value, ["action", "confirmation", "nonce", "test"]) && shortText(value.confirmation)
        ? { nonce, command: { action: "descartar", test: value.test, confirmation: value.confirmation } } : null;
    case "repetir":
    case "variar":
      return hasExactly(value, ["action", "nonce"]) ? { nonce, command: { action: value.action } } : null;
    case "consultar": {
      if (!hasExactly(value, ["action", "mode", "nonce", "record", "target"])) return null;
      const { target, record, mode } = value;
      if (!isOneOf(["t3", "t4"] as const, target) || !isOneOf(CHECK_MODES, mode) || !isOneOf(["t3", "t4", "t6", "t7"] as const, record)) return null;
      const valid = (record === target && mode === "SEM_CHAVE") || (record === "t6" && target === "t3") || (record === "t7" && mode === "SEM_CHAVE");
      return valid ? { nonce, command: { action: "consultar", target, record, mode } } : null;
    }
    case "anotar": {
      if (!hasExactly(value, ["action", "nonce", "note", "slot", "verdict"]) || !isOneOf(SLOTS, value.slot) || !isOneOf(VERDICTS, value.verdict) || typeof value.note !== "string") return null;
      const note = value.note.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
      return note.length > LIMITS.noteChars ? null : { nonce, command: { action: "anotar", slot: value.slot, verdict: value.verdict, note } };
    }
    case "reiniciar":
      return hasExactly(value, ["action", "checked", "confirmation", "nonce"]) && shortText(value.confirmation) && typeof value.checked === "boolean"
        ? { nonce, command: { action: "reiniciar", confirmation: value.confirmation, checked: value.checked } } : null;
    default:
      return null;
  }
}

const NOT_SAVED = "O resultado não pôde ser registrado nesta página. Confira em Suas vendas antes de continuar.";
const SEND_MESSAGES: Record<Outcome3, string> = {
  SUCESSO: "Link criado.",
  DEFINITIVA: "A InfinitePay recusou o pedido; nenhum link foi criado.",
  INCONCLUSIVA: "Resultado desconhecido: um link pode ter sido criado. Não prepare outro; confira Suas vendas e, se for o caso, reenvie o mesmo pedido com confirmação.",
};

export async function handleAction(input: unknown, deps: Deps, sameOrigin: boolean): Promise<Outcome> {
  const blocked = gate(deps, { sameOrigin });
  if (blocked) return blocked;
  const parsed = parseAction(input);
  if (!parsed) return fail(400, "Solicitação inválida.");
  const command = parsed.command;
  const state = readState(deps);
  const config = configured(deps)!;
  const now = deps.now().getTime();

  if (command.action === "reiniciar") {
    if (command.confirmation !== RESET_CONFIRMATION || !command.checked) {
      return fail(400, `Para reiniciar, confirme que conferiu Suas vendas e digite ${RESET_CONFIRMATION}.`);
    }
    deps.log("[homologacao-4b] reiniciar");
    const cookies = write(deps, newMeta(deps), {}, true);
    return { status: 200, body: { message: "Homologação reiniciada. Links criados antes continuam existindo na InfinitePay até vencerem." }, cookies: [...clearAll(), ...(cookies ?? [])] };
  }
  if (state.health === "INCONSISTENTE") {
    return fail(409, "O registro da homologação está inconsistente. Confira Suas vendas e reinicie antes de continuar.", [], { problems: state.problems });
  }
  const meta = state.meta ?? newMeta(deps);
  if (seenNonce(meta, parsed.nonce)) return fail(409, "Esta ação já foi processada.");
  const slotOf = (slot: Slot) => state.slots[slot] ?? emptySlot(meta.sid);
  const save = (status: number, message: string, changed: Partial<Record<Slot, SlotState>>, extra: Record<string, unknown> = {}): Outcome => {
    const cookies = write(deps, meta, changed);
    return cookies ? { status, body: { message, ...extra }, cookies } : fail(507, NOT_SAVED);
  };

  if (command.action === "anotar") {
    const slot = slotOf(command.slot);
    slot.verdict = command.verdict;
    slot.note = command.note;
    slot.noteAt = now;
    deps.log(`[homologacao-4b] anotar ${command.slot} ${command.verdict}`);
    return save(200, "Anotação registrada.", { [command.slot]: slot });
  }

  if (command.action === "preparar") {
    const slot = slotOf(command.test);
    if (FINANCIAL_TESTS.includes(command.test) && command.confirmation !== FINANCIAL_CONFIRMATION) {
      return fail(400, `Teste com pagamento real: confirme digitando ${FINANCIAL_CONFIRMATION}.`);
    }
    if (slot.link) return fail(409, "Este teste já tem um pedido preparado. Envie, reenvie ou descarte o atual.");
    if ((slot.discarded?.length ?? 0) >= 2) return fail(429, "Limite de pedidos deste teste atingido.");
    meta.seq += 1;
    const minutes = LINK_MINUTES[command.test];
    const orderNsu = orderNsuFor(command.test, meta.sid, meta.seq);
    const validUntil = roundedValidUntil(now, minutes);
    slot.link = { orderNsu, validUntil, minutes, preparedAt: now, bodyHash: hash(buildLinkBody({ handle: config.handle, orderNsu, test: command.test, validUntil })), attempts: [] };
    if (FINANCIAL_TESTS.includes(command.test)) slot.authorizedAt = now;
    deps.log(`[homologacao-4b] preparar ${command.test}`);
    return save(200, "Pedido preparado.", { [command.test]: slot });
  }

  if (command.action === "descartar") {
    const slot = slotOf(command.test);
    if (!slot.link) return fail(409, "Não há pedido para descartar.");
    if (command.confirmation !== DISCARD_CONFIRMATION) return fail(400, `Para descartar, digite ${DISCARD_CONFIRMATION}.`);
    if (sendStatus(slot.link) === "COM_LINK" || slot.link.returnSeen || slot.payment) {
      return fail(409, "Este pedido já tem link ou pagamento; não pode ser descartado.");
    }
    slot.discarded = [...(slot.discarded ?? []), slot.link.orderNsu].slice(-2);
    slot.link = undefined;
    deps.log(`[homologacao-4b] descartar ${command.test}`);
    return save(200, "Pedido descartado. Se algum envio dele teve resultado desconhecido, um link pode existir na InfinitePay até vencer.", { [command.test]: slot });
  }

  if (command.action === "armar") {
    const slot = slotOf(command.test);
    const link = slot.link;
    if (!link) return fail(409, "Prepare o pedido antes de enviar.");
    const status = sendStatus(link);
    if (status === "COM_LINK") return fail(409, "Este pedido já tem link. Use o que está na tela.");
    if (link.attempts.length >= LIMITS.sendsPerLink || (link.arms ?? 0) >= LIMITS.armsPerLink) return fail(429, "Limite de envios deste pedido atingido. Confira Suas vendas e descarte.");
    // Conservador: armado sem resultado ou resultado desconhecido = o pedido pode já ter sido processado.
    if ((status === "ENVIO_SEM_RESULTADO" || status === "INCONCLUSIVO") && !command.resend) {
      return fail(409, "Um envio anterior deste pedido pode ter sido processado sem que o resultado chegasse. Reenviar manda o mesmo pedido; a InfinitePay pode devolver o mesmo link ou criar outro.", [], { needsResend: true });
    }
    if (Date.parse(link.validUntil) - now < LIMITS.minRemainingMs) return fail(409, "A validade deste pedido está acabando. Confira Suas vendas e descarte.");
    const body = buildLinkBody({ handle: config.handle, orderNsu: link.orderNsu, test: command.test, validUntil: link.validUntil });
    if (hash(body) !== link.bodyHash) return fail(409, "A configuração mudou desde a preparação; o pedido não seria idêntico. Descarte e prepare outro.");
    const token = randomBytes(8).toString("hex");
    link.armed = { token, at: now, resend: command.resend };
    link.arms = (link.arms ?? 0) + 1;
    deps.log(`[homologacao-4b] armar ${command.test}${command.resend ? " reenvio" : ""}`);
    return save(200, "Envio armado.", { [command.test]: slot }, { token });
  }

  /** Limite de frequência: conferido logo antes de cada chamada à InfinitePay, depois das validações. */
  const limitedOutcome = (): Outcome | null => {
    const limited = rateLimited(deps, meta);
    if (!limited) return null;
    return fail(429, limited, write(deps, meta, {}) ?? []);
  };

  if (command.action === "enviar") {
    const slot = slotOf(command.test);
    const link = slot.link;
    const armed = link?.armed;
    // Só o token do envio armado agora, uma vez: sem token, sem envio.
    if (!link || !armed || armed.token !== command.token) return fail(409, "Este envio não está armado. Recarregue a página.");
    if (link.attempts.some((item) => item.token === command.token) || usedTokens.has(command.token)) {
      return fail(409, "Este envio já foi feito. Recarregue a página: se não houver resultado, reenvie com confirmação.");
    }
    if (now - armed.at > LIMITS.armedTtlMs) return fail(409, "O envio armado expirou sem sair. Recarregue e confirme o reenvio.");
    if (Date.parse(link.validUntil) - now < LIMITS.minRemainingMs) return fail(409, "A validade deste pedido está acabando. Confira Suas vendas e descarte.");
    const body = buildLinkBody({ handle: config.handle, orderNsu: link.orderNsu, test: command.test, validUntil: link.validUntil });
    if (hash(body) !== link.bodyHash) return fail(409, "A configuração mudou desde a preparação; o pedido não seria idêntico. Descarte e prepare outro.");
    const limited = limitedOutcome();
    if (limited) return limited;
    usedTokens.add(command.token);
    if (usedTokens.size > 500) usedTokens.delete(usedTokens.values().next().value as string);
    registerCall(deps, meta);
    const reply = await call(deps, "/links", body, config.key);
    const url = linkUrlOf(reply.json, config.key);
    const outcome = classify(reply, url);
    link.attempts = [...link.attempts, { at: now, http: reply.http, outcome, resend: armed.resend, token: command.token, ...(url ? { url } : {}), fields: fieldNames(reply.json), ...(reply.error ? { error: reply.error } : {}) }];
    deps.log(`[homologacao-4b] enviar ${command.test} http=${reply.http} ${outcome}${reply.error ? ` ${reply.error}` : ""}`);
    return save(outcome === "SUCESSO" ? 201 : outcome === "DEFINITIVA" ? 502 : 504, SEND_MESSAGES[outcome], { [command.test]: slot });
  }

  if (command.action === "repetir" || command.action === "variar") {
    const original = state.slots.t1?.link;
    const created = original?.attempts.find((item) => item.outcome === "SUCESSO");
    if (!original || !created?.url) return fail(409, "O T1 ainda não tem link.");
    const slotName: Slot = command.action === "repetir" ? "t2" : "t2b";
    const slot = slotOf(slotName);
    if ((slot.repeats?.length ?? 0) >= LIMITS.repeatsPerKind) return fail(429, "Limite de repetições atingido.");
    const limited = limitedOutcome();
    if (limited) return limited;
    const validUntil = command.action === "repetir" ? original.validUntil : formatValidUntil(new Date(Date.parse(original.validUntil) + 60_000));
    const body = buildLinkBody({ handle: config.handle, orderNsu: original.orderNsu, test: "t1", validUntil });
    registerCall(deps, meta);
    const reply = await call(deps, "/links", body, config.key);
    const url = linkUrlOf(reply.json, config.key);
    const outcome = classify(reply, url);
    slot.repeats = [...(slot.repeats ?? []), { at: now, http: reply.http, outcome, sameLinkAsT1: Boolean(url) && url === created.url, identicalBody: hash(body) === original.bodyHash, validUntil, ...(reply.error ? { error: reply.error } : {}) }].slice(-LIMITS.repeatsPerKind);
    deps.log(`[homologacao-4b] ${command.action} http=${reply.http} ${outcome}`);
    return save(200, url ? (url === created.url ? "Mesmo link do T1." : "Link diferente do T1.") : "Sem link na resposta.", { [slotName]: slot });
  }

  if (command.action !== "consultar") return fail(400, "Solicitação inválida.");
  const owner = state.slots[command.target];
  if (!owner?.payment || !owner.link) return fail(409, "Ainda não há retorno de pagamento registrado para este teste.");
  const limited = limitedOutcome();
  if (limited) return limited;
  const slot = command.record === command.target ? owner : slotOf(command.record);
  const body = JSON.stringify({ handle: config.handle, order_nsu: owner.link.orderNsu, transaction_nsu: owner.payment.transactionNsu, slug: command.mode === "CONTROLE" ? `${owner.payment.slug}x` : owner.payment.slug });
  registerCall(deps, meta);
  const reply = await call(deps, "/payment_check", body, command.mode === "COM_CHAVE" ? config.key : null);
  slot.checks = [...(slot.checks ?? []), checkOf(reply, command.target, command.mode, now)].slice(-LIMITS.checksPerSlot);
  deps.log(`[homologacao-4b] consultar ${command.record}/${command.target} ${command.mode} http=${reply.http}`);
  return save(200, "Consulta registrada.", { [command.record]: slot });
}

/**
 * Volta da InfinitePay depois de um pagamento. O retorno NÃO prova pagamento:
 * guarda só os identificadores (nada do comprovante), consulta sem chave e
 * redireciona para a página sem nenhum parâmetro.
 */
export async function handleReturn(params: URLSearchParams, deps: Deps): Promise<Outcome> {
  const blocked = gate(deps, { sameOrigin: null });
  if (blocked) return blocked;
  const go = (code: string, cookies: CookieWrite[] = []): Outcome => ({ status: 303, body: {}, cookies, redirect: `${HOMOLOGATION_PATH}?retorno=${code}` });
  const test = params.get("teste");
  if (!isOneOf(LINK_TESTS, test)) return go("invalido");
  const state = readState(deps);
  if (state.health !== "VALIDO" || !state.meta) return go("inconsistente");
  const meta = state.meta;
  const slot = state.slots[test];
  const nsu = params.get("order_nsu") ?? "", transaction = params.get("transaction_nsu") ?? "", slug = params.get("slug") ?? "";
  const capture = params.get("capture_method") ?? "";
  if (!slot?.link || nsu !== slot.link.orderNsu || !ID.test(transaction) || !ID.test(slug) || !/^[a-z_]{0,32}$/.test(capture)) return go("invalido");
  const now = deps.now().getTime();
  // O retorno prova que o link existiu, mesmo que a resposta do envio tenha se perdido.
  slot.link.returnSeen = true;
  if (slot.payment && slot.payment.transactionNsu !== transaction) {
    const alarm: Check = { at: now, mode: "SEM_CHAVE", target: test === "t4" ? "t4" : "t3", http: 0, paid: null, amount: null, paidAmount: null, extra: [], error: "SEGUNDA_TRANSACAO_NO_MESMO_LINK" };
    slot.checks = [...(slot.checks ?? []), alarm].slice(-LIMITS.checksPerSlot);
    deps.log(`[homologacao-4b] retorno ${test} segunda transação`);
    return go("segunda-transacao", write(deps, meta, { [test]: slot }) ?? []);
  }
  slot.payment = { transactionNsu: transaction, slug, captureMethod: capture, returnedAt: now };
  deps.log(`[homologacao-4b] retorno ${test}`);
  if ((test === "t3" || test === "t4") && !rateLimited(deps, meta)) {
    const config = configured(deps)!;
    registerCall(deps, meta);
    const reply = await call(deps, "/payment_check", JSON.stringify({ handle: config.handle, order_nsu: nsu, transaction_nsu: transaction, slug }), null);
    slot.checks = [...(slot.checks ?? []), checkOf(reply, test, "SEM_CHAVE", now)].slice(-LIMITS.checksPerSlot);
    deps.log(`[homologacao-4b] consultar ${test} SEM_CHAVE http=${reply.http}`);
  }
  const cookies = write(deps, meta, { [test]: slot });
  return go(cookies ? test : "nao-registrado", cookies ?? []);
}

/** O que a página mostra. Nunca a chave. */
export function summarize(state: HomologationState) {
  return {
    health: state.health,
    problems: state.problems,
    slots: Object.fromEntries(SLOTS.map((slot) => [slot, state.slots[slot] ?? emptySlot(state.meta?.sid ?? "")])) as Record<Slot, SlotState>,
    sendStatus: Object.fromEntries(LINK_TESTS.map((test) => [test, sendStatus(state.slots[test]?.link)])) as Record<LinkTest, SendStatus | null>,
    calls: state.meta?.calls ?? 0,
    expiresAt: state.meta?.exp ?? null,
    limits: LIMITS,
  };
}
export type HomologationSummary = ReturnType<typeof summarize>;
