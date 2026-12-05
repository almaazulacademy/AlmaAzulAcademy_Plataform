/**
 * Estado do campo "Tem um cupom de desconto?" no formulário de reserva.
 *
 * Regras que a tela segue (e que os testes fixam):
 * - o desconto só aparece depois que o servidor confirma (`/api/coupons/preview`),
 *   e só vale para a quantidade que foi conferida. Mudou a quantidade, a prévia
 *   deixa de valer e é conferida de novo; enquanto isso, nada de reservar;
 * - uma prévia que não vale mais nunca é mostrada como desconto garantido;
 * - código digitado e não aplicado, recusado ou com falha na conferência
 *   bloqueia o envio: o cliente aplica, corrige ou remove — nunca paga o preço
 *   cheio achando que tinha desconto;
 * - muitas tentativas (429) ou limite indisponível: o cupom mostra a espera e o
 *   cliente pode remover o cupom e reservar sem desconto — exceto com uma
 *   tentativa incerta pendente, que só se resolve com a mesma chave;
 * - só o código vai para `POST /api/reservations`, com o total que a tela
 *   mostrou (`expectedTotalCents`) apenas para o banco conferir; valores são do
 *   banco. Divergiu, nada é cobrado: o cliente vê o novo total e confirma;
 * - depois de uma recusa definitiva ou de uma chave encerrada pelo servidor, o
 *   próximo envio usa outra chave; depois de um resultado incerto, a mesma chave
 *   e os mesmos dados, até uma resposta segura (`classifyAttempt`). A tentativa
 *   anterior nunca muda de cupom nem de valor.
 */

import type { CouponPreview } from "./public-preview.ts";
import { normalizeCouponCode } from "./rules.ts";

export type CouponFieldState =
  | { kind: "IDLE" }
  | { kind: "CHECKING"; code: string; quantity: number }
  | { kind: "APPLIED"; coupon: CouponPreview }
  | { kind: "REJECTED"; code: string; quantity: number; reason: string; message: string; minQuantity?: number }
  | { kind: "ERROR"; code: string; quantity: number; message: string };

export const COUPON_FORM_MESSAGES = {
  CHECKING: "Aguarde a conferência do cupom.",
  NOT_APPLIED: "Clique em Aplicar para validar o cupom, ou apague o código para reservar sem desconto.",
  REJECTED: "O cupom não foi aplicado. Corrija o código ou remova o cupom para reservar sem desconto.",
  STALE: "A quantidade mudou: confirme o novo total do cupom antes de reservar.",
  TEMPORARY: "Não foi possível validar o cupom agora. Confira sua conexão e tente de novo.",
  PRICE_CHANGED: "O valor mudou. Aplique o cupom de novo para conferir o novo total.",
  FORM_ALERT: "Revise o cupom de desconto antes de reservar.",
  RATE_LIMITED: "Muitas tentativas de cupom. Aguarde alguns minutos ou continue sua reserva sem desconto.",
} as const;

/** A prévia confirmada para esta quantidade, ou null. Só ela vira desconto na tela. */
export function freshPreview(state: CouponFieldState, quantity: number): CouponPreview | null {
  return state.kind === "APPLIED" && state.coupon.quantity === quantity ? state.coupon : null;
}

/** O que mandar no envio: o código (ou nada), ou o motivo para não enviar ainda. */
export function couponSubmission(state: CouponFieldState, draft: string, quantity: number): { ok: true; code: string | null } | { ok: false; message: string } {
  const typed = normalizeCouponCode(draft);
  if (state.kind === "CHECKING") return { ok: false, message: COUPON_FORM_MESSAGES.CHECKING };
  if (state.kind === "APPLIED") {
    if (state.coupon.quantity !== quantity) return { ok: false, message: COUPON_FORM_MESSAGES.STALE };
    if (typed && typed !== state.coupon.code) return { ok: false, message: COUPON_FORM_MESSAGES.NOT_APPLIED };
    return { ok: true, code: state.coupon.code };
  }
  if (state.kind === "REJECTED") return { ok: false, message: COUPON_FORM_MESSAGES.REJECTED };
  if (state.kind === "ERROR") return { ok: false, message: COUPON_FORM_MESSAGES.TEMPORARY };
  if (typed) return { ok: false, message: COUPON_FORM_MESSAGES.NOT_APPLIED };
  return { ok: true, code: null };
}

/**
 * O total que a tela mostrou para o cupom enviado: vai junto no pedido só para
 * o banco conferir (Etapa 3.1). Nunca define desconto nem cobrança.
 */
export function expectedTotalFor(state: CouponFieldState, code: string | null): number | null {
  return code && state.kind === "APPLIED" && state.coupon.code === code ? state.coupon.totalCents : null;
}

/** O código que precisa ser conferido de novo depois que a quantidade mudou, ou null. */
export function codeToRecheck(state: CouponFieldState, quantity: number): string | null {
  if (state.kind === "APPLIED") return state.coupon.quantity === quantity ? null : state.coupon.code;
  if (state.kind === "ERROR" && state.quantity !== quantity) return state.code;
  // Só o mínimo de participantes depende da quantidade; as outras recusas não mudam.
  if (state.kind === "REJECTED" && state.reason === "COUPON_MIN_QUANTITY" && state.quantity !== quantity) return state.code;
  return null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isCount = (value: unknown, min = 0): value is number => typeof value === "number" && Number.isInteger(value) && value >= min;

function asPreview(value: unknown, code: string, quantity: number): CouponPreview | null {
  if (!isRecord(value)) return null;
  const keys = ["percentOff", "minQuantity", "quantity", "originalUnitPriceCents", "unitPriceCents", "originalTotalCents", "discountCents", "totalCents"] as const;
  if (value.code !== code || value.quantity !== quantity || !keys.every((key) => isCount(value[key]))) return null;
  if ((value.totalCents as number) + (value.discountCents as number) !== value.originalTotalCents) return null;
  return {
    code, percentOff: value.percentOff as number, minQuantity: value.minQuantity as number, quantity,
    originalUnitPriceCents: value.originalUnitPriceCents as number, unitPriceCents: value.unitPriceCents as number,
    originalTotalCents: value.originalTotalCents as number, discountCents: value.discountCents as number, totalCents: value.totalCents as number,
  };
}

/** Uma prévia completa e coerente (a da resposta de valor atualizado). */
function isPreview(value: unknown): value is CouponPreview {
  return isRecord(value) && typeof value.code === "string" && typeof value.quantity === "number" && asPreview(value, value.code, value.quantity) !== null;
}

/**
 * Resposta da prévia → novo estado. `payload` é null quando a rede falhou ou a
 * resposta não era JSON. Nada fora do formato vira desconto.
 */
export function stateFromPreview(status: number | null, payload: unknown, code: string, quantity: number): CouponFieldState {
  if (status === 200 && isRecord(payload) && payload.ok === true) {
    const coupon = asPreview(payload.coupon, code, quantity);
    return coupon ? { kind: "APPLIED", coupon } : { kind: "ERROR", code, quantity, message: COUPON_FORM_MESSAGES.TEMPORARY };
  }
  if (status === 422 && isRecord(payload) && payload.ok === false && typeof payload.reason === "string" && typeof payload.message === "string") {
    return { kind: "REJECTED", code, quantity, reason: payload.reason, message: payload.message, ...(isCount(payload.minQuantity, 1) ? { minQuantity: payload.minQuantity } : {}) };
  }
  if (status === 404) return { kind: "REJECTED", code, quantity, reason: "COUPON_UNAVAILABLE", message: "Cupons indisponíveis no momento." };
  // Limite de tentativas: nada é conferido de novo sozinho; o cliente espera ou remove o cupom.
  if (status === 429) return { kind: "REJECTED", code, quantity, reason: "COUPON_RATE_LIMITED", message: rateLimitMessage(payload) };
  const message = isRecord(payload) && typeof payload.message === "string" && status !== null && status < 500 ? payload.message : COUPON_FORM_MESSAGES.TEMPORARY;
  return { kind: "ERROR", code, quantity, message };
}

/**
 * Recusa do checkout por causa do cupom (esgotou entre a prévia e o envio,
 * venceu, mínimo, cupons desligados): o campo passa a mostrar a recusa e o
 * preço volta a ser o cheio até o cliente decidir. Outras recusas não mexem no cupom.
 */
export function stateAfterCheckoutRefusal(state: CouponFieldState, payload: unknown, quantity: number): CouponFieldState {
  if (!isRecord(payload) || state.kind !== "APPLIED") return state;
  const message = typeof payload.message === "string" ? payload.message : COUPON_FORM_MESSAGES.REJECTED;
  if (typeof payload.couponReason === "string") {
    return { kind: "REJECTED", code: state.coupon.code, quantity, reason: payload.couponReason, message, ...(isCount(payload.minQuantity, 1) ? { minQuantity: payload.minQuantity } : {}) };
  }
  if (payload.code === "COUPONS_DISABLED") return { kind: "REJECTED", code: state.coupon.code, quantity, reason: "COUPON_UNAVAILABLE", message };
  if (payload.code === "COUPON_RATE_LIMITED") return { kind: "REJECTED", code: state.coupon.code, quantity, reason: "COUPON_RATE_LIMITED", message: rateLimitMessage(payload) };
  if (payload.code === "COUPON_RATE_LIMIT_UNAVAILABLE") return { kind: "ERROR", code: state.coupon.code, quantity, message };
  // Serviço de cupons indisponível antes de criar a reserva: nada ficou preso,
  // então o cliente pode tentar de novo ou remover o cupom e seguir sem desconto.
  if (payload.code === "COUPON_CHECKOUT_UNAVAILABLE") return { kind: "ERROR", code: state.coupon.code, quantity, message };
  return state;
}

/** A mensagem do 429 (com o tempo de espera quando o servidor informa). */
function rateLimitMessage(payload: unknown) {
  return isRecord(payload) && typeof payload.message === "string" && payload.message ? payload.message : COUPON_FORM_MESSAGES.RATE_LIMITED;
}

export function formatBRL(cents: number) {
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(cents / 100);
}

/** As três linhas da prévia: subtotal, desconto e total. */
export function couponBreakdownLines(coupon: CouponPreview) {
  const people = `${coupon.quantity} ${coupon.quantity === 1 ? "participante" : "participantes"}`;
  return {
    subtotal: `${people} × ${formatBRL(coupon.originalUnitPriceCents)} = ${formatBRL(coupon.originalTotalCents)}`,
    discountLabel: `Cupom de ${coupon.percentOff}%`,
    discount: `− ${formatBRL(coupon.discountCents)}`,
    total: formatBRL(coupon.totalCents),
  };
}

// ===========================================================================
// Tentativas de reserva: o que um resultado diz sobre a chave de idempotência
// ===========================================================================

/**
 * - `READY`: reserva criada com link — a tela de pagamento assume.
 * - `PAID`: a chave já tem reserva paga ou em conferência — nunca outra tentativa automática.
 * - `CLOSED`: o servidor encerrou a chave (`retry: NEW_KEY`) — nova tentativa permitida.
 * - `NOT_CREATED`: recusa definitiva ou falha antes de criar — nada existe nesta chave.
 * - `UNCERTAIN`: rede, tempo esgotado, link sendo gerado ou falha sem garantia —
 *   a reserva pode existir. Mesma chave, mesmos dados, até uma resposta segura.
 */
export type AttemptOutcome = "READY" | "PAID" | "CLOSED" | "NOT_CREATED" | "UNCERTAIN" | "REPRICED";

/** Recusas que vêm de dentro do checkout, sob a trava da chave: provam que ela não tem reserva. */
const PROVEN_NOT_CREATED = new Set(["COUPON_REJECTED", "COUPON_CHECKOUT_UNAVAILABLE", "INSUFFICIENT_SPOTS", "SESSION_UNAVAILABLE", "EXPERIENCE_UNAVAILABLE", "IDEMPOTENCY_CONFLICT"]);

/**
 * `previousUncertain`: a tentativa anterior desta chave ficou sem resposta
 * segura. Aí uma recusa de antes do checkout (validação, cupons desligados,
 * venda do evento fechada, regras indisponíveis) não prova nada sobre a reserva
 * anterior — o estado continua incerto.
 */
export function classifyAttempt(status: number | null, payload: unknown, previousUncertain = false): AttemptOutcome {
  if (status === null || !isRecord(payload)) return "UNCERTAIN";
  if (status >= 200 && status < 300) {
    return typeof payload.checkoutUrl === "string" && typeof payload.publicCode === "string" ? "READY" : "UNCERTAIN";
  }
  const code = typeof payload.code === "string" ? payload.code : "";
  if (code === "CHECKOUT_PAID" || code === "CHECKOUT_PAYMENT_CHECK") return "PAID";
  if (payload.retry === "NEW_KEY") return "CLOSED";
  if (code === "CHECKOUT_PRICE_CHANGED") {
    // Decidido sob a trava da chave. Sem reserva: nada foi criado. Com reserva:
    // ela fica com o valor gravado, e só a mesma chave pode confirmá-lo.
    if (payload.existing === false) return "NOT_CREATED";
    return isPreview(payload.preview) ? "REPRICED" : "UNCERTAIN";
  }
  if (PROVEN_NOT_CREATED.has(code)) return "NOT_CREATED";
  // Limite de cupom (429) ou limite indisponível (503): recusa antes do checkout. Prova
  // que este envio não criou nada, mas não diz nada sobre uma tentativa anterior incerta.
  if (code === "COUPON_RATE_LIMITED" || code === "COUPON_RATE_LIMIT_UNAVAILABLE") return previousUncertain ? "UNCERTAIN" : "NOT_CREATED";
  if (payload.retry === "SAME_KEY") return "UNCERTAIN";
  if (status >= 500 && code !== "RESERVATIONS_UNAVAILABLE") return "UNCERTAIN";
  // Recusa antes do checkout (validação, cupons desligados, evento, regras): este envio não criou nada.
  if (status >= 400) return previousUncertain ? "UNCERTAIN" : "NOT_CREATED";
  return "UNCERTAIN";
}

export const ATTEMPT_MESSAGES = {
  UNCERTAIN: "Não conseguimos confirmar se a sua reserva foi criada. Seus dados foram mantidos: toque em “Tentar novamente” para retomar exatamente o mesmo pedido, sem duplicar, ou consulte em Acompanhar reserva.",
  PAID: "Esta reserva já foi paga ou está com o pagamento em conferência. Não pague de novo: consulte em Acompanhar reserva.",
  RESUMABLE: "Há uma tentativa de reserva em andamento para esta turma neste navegador. Para retomá-la sem duplicar, envie os mesmos dados; ou consulte em Acompanhar reserva.",
} as const;

/**
 * A tentativa em andamento, guardada no navegador para recarregar a página e
 * outras abas: só a chave, o cupom e a quantidade — nunca nome, CPF, telefone
 * ou e-mail. Quem envia os mesmos dados com a mesma chave retoma a mesma
 * reserva; dados diferentes recebem `MISMATCH` do servidor, que só então libera
 * uma tentativa nova, com aviso. Vence com a pré-reserva (2 h) mais folga.
 */
export type StoredAttempt = { key: string; couponCode: string | null; quantity: number; expiresAt: number };
export const ATTEMPT_TTL_MS = (2 * 60 + 15) * 60_000;
export const attemptStorageKey = (sessionId: string) => `alma-azul:reserva:${sessionId}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseStoredAttempt(raw: string | null, now: number): StoredAttempt | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || typeof value.key !== "string" || !UUID.test(value.key)) return null;
    if (typeof value.expiresAt !== "number" || value.expiresAt <= now) return null;
    if (!isCount(value.quantity, 1)) return null;
    const couponCode = typeof value.couponCode === "string" && value.couponCode ? value.couponCode : null;
    return { key: value.key, couponCode, quantity: value.quantity, expiresAt: value.expiresAt };
  } catch {
    return null;
  }
}

/** O que guardar depois de um resultado: a mesma tentativa, nenhuma (apagar) ou sem mudança. */
/**
 * Valor atualizado no checkout: o cupom passa a mostrar o total de agora (ou o
 * já gravado na reserva). Sem prévia confiável, o cliente aplica o cupom de novo.
 */
export function stateAfterPriceChange(state: CouponFieldState, payload: unknown, quantity: number): CouponFieldState {
  const code = state.kind === "APPLIED" ? state.coupon.code : state.kind === "IDLE" ? "" : state.code;
  const preview = isRecord(payload) && code ? asPreview(payload.preview, code, quantity) : null;
  if (preview) return { kind: "APPLIED", coupon: preview };
  return code ? { kind: "ERROR", code, quantity, message: COUPON_FORM_MESSAGES.PRICE_CHANGED } : state;
}

export function storedAfterOutcome(outcome: AttemptOutcome, attempt: StoredAttempt, readyExpiresAt?: string): StoredAttempt | null {
  if (outcome === "NOT_CREATED" || outcome === "CLOSED") return null;
  if (outcome === "READY" && readyExpiresAt) {
    const until = Date.parse(readyExpiresAt);
    if (Number.isFinite(until)) return { ...attempt, expiresAt: Math.max(attempt.expiresAt, until + 15 * 60_000) };
  }
  return attempt;
}
