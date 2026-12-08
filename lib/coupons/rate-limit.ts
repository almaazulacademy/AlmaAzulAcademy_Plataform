/**
 * Limite de tentativas de cupom (prévia e checkout com cupom).
 *
 * Quem conta e decide é o banco (`202612100001_coupon_attempt_throttle.sql`):
 * um balde por origem — o IP gravado pela Vercel, IPv6 agrupado em /64 —,
 * guardado como HMAC; nenhum IP bruto é gravado. O mesmo balde vale para as duas
 * rotas. Janela fixa de 15 minutos: mais de 60 pedidos ou 10 códigos recusados
 * → 429 com `Retry-After`.
 *
 * Fica de fora: reserva sem cupom, retomada de uma chave que já tem reserva
 * (a retomada nunca avalia código novo: outro código dá `MISMATCH`), pagamento,
 * webhook e reconciliação.
 *
 * Falhou o limite (banco, rede, sem endereço confiável na Vercel): a tentativa
 * com cupom é recusada como indisponível — nunca segue sem a proteção — e o
 * cliente pode reservar sem desconto.
 */

import { isBehindVercelEdge, trustedClientAddress } from "../http/client-address.ts";

export const COUPON_RATE_LIMIT = { windowMinutes: 15, requests: 60, rejections: 10 } as const;

/** Recusas que contam como código errado: as que revelam algo sobre o código. */
export const COUNTED_REJECTIONS = new Set(["COUPON_NOT_FOUND", "COUPON_INACTIVE", "COUPON_EXPIRED", "COUPON_NOT_STARTED", "COUPON_EXHAUSTED", "COUPON_NOT_ELIGIBLE"]);

export const RATE_LIMIT_MESSAGES = {
  LIMITED: "Muitas tentativas de cupom. Aguarde alguns minutos ou continue sua reserva sem desconto.",
  UNAVAILABLE: "Não foi possível conferir o cupom agora. Tente de novo em instantes ou continue sua reserva sem desconto.",
} as const;

/** "Muitas tentativas… Tente de novo em cerca de N minutos." */
export function rateLimitedMessage(retryAfterSeconds: number) {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return `${RATE_LIMIT_MESSAGES.LIMITED} Tente de novo em cerca de ${minutes} ${minutes === 1 ? "minuto" : "minutos"}.`;
}

type Env = Record<string, string | undefined>;

/**
 * Identificador da origem para o balde. Na Vercel, só o endereço que a borda
 * grava; sem ele, `null` (o limite fica indisponível — nunca um balde comum).
 *
 * Fora da Vercel os cabeçalhos são do cliente e nem são lidos. Só em
 * desenvolvimento (`NODE_ENV` diferente de production) ou na homologação local,
 * que liga `COUPON_RATE_LIMIT_LOCAL_BUCKET=1` no próprio processo, vale um
 * balde local fixo. Qualquer outro servidor de produção fora da Vercel fica com
 * o limite indisponível (cupom recusado com 503), nunca com um balde comum a todos.
 */
export function couponClientIdentifier(headers: Pick<Headers, "get">, env: Env = typeof process !== "undefined" && process.env ? process.env : {}): string | null {
  const address = trustedClientAddress(headers, env);
  if (address) return address;
  if (isBehindVercelEdge(env)) return null;
  return env.NODE_ENV !== "production" || env.COUPON_RATE_LIMIT_LOCAL_BUCKET === "1" ? "local" : null;
}

type Rpc = (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string; code?: string } | null }>;

export type CouponTicket = { bucket: string; windowStartedAt: string };
export type CouponGate =
  | { kind: "ALLOWED"; ticket: CouponTicket }
  | { kind: "LIMITED"; retryAfterSeconds: number; limit: "REQUESTS" | "REJECTIONS" }
  | { kind: "UNAVAILABLE"; cause: string };

const BUCKET = /^client:[0-9a-f]{64}$/;

function causeOf(error: { code?: string }) {
  return typeof error.code === "string" && /^[A-Z0-9]{1,12}$/.test(error.code) ? `DATABASE_${error.code}` : "DATABASE_ERROR";
}

/**
 * Folga aceita acima da janela no `retryAfterSeconds` do banco: 1 segundo.
 *
 * `coupon_attempt_take` calcula a espera com o início da própria transação
 * (`now()`), mas o início da janela pode ter sido gravado por uma transação
 * concorrente da mesma origem que começou depois e chegou antes à linha do
 * balde. A conta dá 900 s mais a diferença entre os dois inícios, arredondada
 * para cima: 901 enquanto a diferença for de até 1 s — o caso comprovado (30
 * pedidos simultâneos). 902 ou mais exigiria um pedido parado mais de 1 s antes
 * de chegar ao balde; continua inválido e cai na falha segura (503).
 */
export const RETRY_AFTER_TOLERANCE_SECONDS = 1;

/**
 * Retry-After válido em segundos, ou null (resposta malformada → 503).
 * Inteiro de 1 até a janela (900); 901, pela corrida acima, vale como 900.
 * Zero, negativo, fração, NaN, Infinity, outro tipo ou mais de 901: null.
 */
export function retryAfterFrom(value: unknown): number | null {
  const window = COUPON_RATE_LIMIT.windowMinutes * 60;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > window + RETRY_AFTER_TOLERANCE_SECONDS) return null;
  return Math.min(value, window);
}

/** Antes de um checkout novo com cupom: conta e reserva uma recusa presumida. */
export async function beginCouponAttempt(rpc: Rpc, client: string | null): Promise<CouponGate> {
  if (!client) return { kind: "UNAVAILABLE", cause: "NO_CLIENT_ADDRESS" };
  try {
    const { data, error } = await rpc("coupon_attempt_begin", { p_client: client });
    if (error) return { kind: "UNAVAILABLE", cause: causeOf(error) };
    const row = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
    if (row?.allowed === true && typeof row.bucket === "string" && BUCKET.test(row.bucket) && typeof row.windowStartedAt === "string") {
      return { kind: "ALLOWED", ticket: { bucket: row.bucket, windowStartedAt: row.windowStartedAt } };
    }
    const retryAfterSeconds = retryAfterFrom(row?.retryAfterSeconds);
    if (row?.allowed === false && retryAfterSeconds && (row.limit === "REQUESTS" || row.limit === "REJECTIONS")) {
      return { kind: "LIMITED", retryAfterSeconds, limit: row.limit };
    }
    return { kind: "UNAVAILABLE", cause: "MALFORMED_RESPONSE" };
  } catch {
    return { kind: "UNAVAILABLE", cause: "NETWORK" };
  }
}

/**
 * Depois do checkout: código não recusado devolve a recusa presumida. Nunca
 * derruba a resposta ao cliente — falhou, a recusa fica contada (a favor da
 * proteção) e o log registra só a causa técnica. O mesmo vale se a função da
 * Vercel for encerrada pelo tempo máximo antes do `finally`: a recusa
 * presumida fica até o fim da janela (no máximo 15 minutos).
 */
export async function settleCouponAttempt(rpc: Rpc, ticket: CouponTicket, rejected: boolean) {
  try {
    const { error } = await rpc("coupon_attempt_settle", { p_bucket: ticket.bucket, p_window_started_at: ticket.windowStartedAt, p_rejected: rejected });
    if (error) console.error("[coupons] rate_limit_settle_failed", causeOf(error));
  } catch {
    console.error("[coupons] rate_limit_settle_failed", "NETWORK");
  }
}

/** Corpo e cabeçalhos do 429. */
export function rateLimitedResponse(retryAfterSeconds: number) {
  return {
    status: 429,
    headers: { "Retry-After": String(retryAfterSeconds), "Cache-Control": "no-store" },
    body: { code: "COUPON_RATE_LIMITED", message: rateLimitedMessage(retryAfterSeconds), retryAfterSeconds, errors: { couponCode: rateLimitedMessage(retryAfterSeconds) } },
  };
}

/** Corpo do 503 quando o limite não pôde ser conferido. Nada foi criado. */
export function rateLimitUnavailableResponse() {
  return {
    status: 503,
    headers: { "Cache-Control": "no-store" },
    body: { code: "COUPON_RATE_LIMIT_UNAVAILABLE", message: RATE_LIMIT_MESSAGES.UNAVAILABLE, errors: { couponCode: RATE_LIMIT_MESSAGES.UNAVAILABLE } },
  };
}

/** O código recusado conta no limite? (motivo interno do checkout, antes de virar público). */
export function rejectionCounts(couponReason: string | null | undefined) {
  return Boolean(couponReason && COUNTED_REJECTIONS.has(couponReason));
}

export type CouponCheckoutGuard =
  | { kind: "PROCEED"; ticket: CouponTicket | null }
  | { kind: "RESPOND"; status: number; headers: Record<string, string>; body: Record<string, unknown>; log: { level: "warn" | "error"; event: string; detail: string } };

/**
 * A decisão do limite para `POST /api/reservations`, antes de qualquer consulta
 * custosa:
 *   - sem cupom: segue, sem tocar no limite;
 *   - chave que já tem reserva: segue sem contar (retomada nunca é bloqueada);
 *   - não deu para saber se a chave tem reserva: 503 `SAME_KEY`, nada decidido às cegas;
 *   - chave nova com cupom: conta no balde da origem (429 / 503 se indisponível).
 * Com `ticket`, o chamador precisa terminar com `settleCouponAttempt`.
 */
export async function guardCouponCheckout(deps: { couponCode: string | null; keyHasReservation: () => Promise<boolean | null>; rpc: Rpc; client: string | null }): Promise<CouponCheckoutGuard> {
  if (!deps.couponCode) return { kind: "PROCEED", ticket: null };
  const exists = await deps.keyHasReservation();
  if (exists === null) {
    return {
      kind: "RESPOND", status: 503, headers: { "Cache-Control": "no-store" },
      body: { message: "Não foi possível conferir sua tentativa agora. Envie de novo em instantes.", retry: "SAME_KEY" },
      log: { level: "error", event: "[coupons] rate_limit_key_lookup_failed", detail: "KEY_LOOKUP" },
    };
  }
  if (exists) return { kind: "PROCEED", ticket: null };
  const gate = await beginCouponAttempt(deps.rpc, deps.client);
  if (gate.kind === "ALLOWED") return { kind: "PROCEED", ticket: gate.ticket };
  if (gate.kind === "LIMITED") return { kind: "RESPOND", ...rateLimitedResponse(gate.retryAfterSeconds), log: { level: "warn", event: "[coupons] rate_limited", detail: `CHECKOUT ${gate.limit}` } };
  return { kind: "RESPOND", ...rateLimitUnavailableResponse(), log: { level: "error", event: "[coupons] rate_limit_unavailable", detail: gate.cause } };
}
