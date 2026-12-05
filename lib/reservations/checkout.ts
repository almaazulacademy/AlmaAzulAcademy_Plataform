/**
 * Da pré-reserva ao link de pagamento, sem duplicar link nem cancelar a
 * tentativa de outro envio.
 *
 * O banco decide quem pode chamar a InfinitePay. `begin_reservation_checkout`
 * encontra ou cria a reserva da chave e entrega a **um** envio por vez uma
 * concessão (`token`). Só quem tem a concessão em vigor grava o link
 * (`complete_…`) ou registra a falha (`fail_…`). Nada de rede acontece com
 * transação aberta: a chamada ao gateway fica entre duas transações curtas.
 *
 * Depois de uma falha **incerta** (timeout, resposta ilegível), o link pode ter
 * nascido na InfinitePay. A reserva não é cancelada: pagamento em reserva
 * cancelada não se confirma nem se reconcilia. Ela fica por pouco tempo, e o
 * próximo envio da mesma chave retoma o mesmo pedido (`order_nsu`).
 *
 * Contrato com a InfinitePay, webhook, confirmação e reconciliação: iguais.
 * Módulo sem Next e sem Supabase, executado de verdade pelos testes.
 *
 * ## Link protegido (fase 4B, `linkProtection`)
 *
 * Antes de chamar a InfinitePay, `protect_reservation_checkout` grava na
 * tentativa o pagamento único e a validade (criação da reserva + 120 min) e
 * devolve o horário a enviar. Qualquer falha da proteção é certa e nunca vira um
 * link sem proteção: sem o banco, sem a chave, chave recusada (401/403) ou
 * opção recusada, o cliente recebe um erro controlado e não paga nada.
 *
 * ## Cupom (Etapa 2, `couponCode`)
 *
 * Com código, a reserva nasce por `begin_reservation_checkout_with_coupon`, na
 * mesma trava da chave. O banco valida o cupom e grava o unitário com desconto;
 * o link sai com `reservations.total_cents`, como sempre. Nenhum valor vem do
 * navegador. Recusa do cupom → `COUPON_REJECTED` (422), sem reserva, vaga nem
 * uso. Sem a função no banco, o pedido com cupom é recusado: nunca cai no fluxo
 * anterior, que cobraria o preço cheio.
 *
 * ## Valor que o cliente viu (Etapa 3.1, `expectedTotalCents`)
 *
 * Com cupom, o servidor manda ao banco o total que o formulário mostrou
 * (`begin_reservation_checkout_with_coupon_v2`). O banco só o compara com o
 * total que gravou, na mesma transação da reserva: diferente, desfaz tudo
 * (chave nova) ou devolve o valor gravado sem mudar nada (chave existente).
 * A resposta é `CHECKOUT_PRICE_CHANGED` com a prévia atual, e o cliente
 * confere o novo total antes de reservar de novo. O valor esperado nunca
 * calcula desconto nem valor de cobrança.
 */

import { previewFromDatabase, type CouponPreview } from "../coupons/public-preview.ts";
import { couponRejection, couponRejectionMessage, type CouponRejection } from "../coupons/rules.ts";
import { startCheckoutLegacy } from "./checkout-legacy.ts";

export type ReservationRequest = {
  sessionId: string;
  fullName: string;
  cpf: string;
  phone: string;
  email: string;
  quantity: number;
  notes?: string;
  idempotencyKey: string;
  /** Só o servidor preenche, e só com `COUPONS_CHECKOUT_ENABLED=true`. Ausente: checkout sem cupom, igual ao de antes. */
  couponCode?: string | null;
  /**
   * Total (centavos) que o formulário mostrou com o cupom. Só condição de
   * consistência: nunca define desconto nem cobrança. Ignorado sem cupom.
   */
  expectedTotalCents?: number | null;
};

/** O desconto gravado na reserva (o que o banco devolve; nunca calculado aqui). */
export type CheckoutCoupon = {
  code: string;
  percentOff: number;
  quantity: number;
  originalUnitPriceCents: number;
  unitPriceCents: number;
  originalTotalCents: number;
  discountCents: number;
  totalCents: number;
};

type RpcResult = { data: unknown; error: { message: string; code?: string; details?: unknown } | null };

export type CheckoutOrder = { reservationId: string; quantity: number; totalCents: number; experienceTitle: string };

/** Igual a `CheckoutLinkOptions` do provedor; repetido para o módulo não depender dele. */
export type CheckoutLinkOptions = { singlePayment: true; validUntil: string };

export type CheckoutPorts = {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<RpcResult>;
  /** Só o fluxo anterior lê a tabela. */
  storedCheckoutUrl(reservationId: string): Promise<string | null>;
  createCheckout(order: CheckoutOrder, linkOptions?: CheckoutLinkOptions): Promise<{ checkoutUrl: string; providerReference: string | null }>;
  providerName(): string;
  /** `INFINITEPAY_LINK_OPTIONS=true`. Ausente ou falso: fluxo idêntico ao anterior. */
  linkProtection?: boolean;
  wait?(ms: number): Promise<void>;
};

/** `NEW_KEY`: esta chave acabou; o próximo envio é um pedido novo. `SAME_KEY`: reenviar retoma o mesmo pedido. */
export type CheckoutRetry = "SAME_KEY" | "NEW_KEY";

export type CheckoutOutcome =
  | { kind: "READY"; status: 200 | 201; body: { reservationId: string; publicCode: string; expiresAt: string; quantity: number; totalCents: number; experienceTitle: string; checkoutUrl: string; coupon?: CheckoutCoupon } }
  | { kind: "CREATION_ERROR"; message: string }
  | { kind: "REFUSED"; status: number; message: string; code?: string; retry?: CheckoutRetry; couponReason?: CouponRejection; minQuantity?: number; reservationExists?: boolean; preview?: CouponPreview | null };

export const PRICE_CHANGED_MESSAGE = "O valor da sua reserva foi atualizado. Confira o novo total antes de continuar.";

/** Quanto um segundo envio espera o primeiro terminar, sem segurar conexão do banco. */
export const IN_PROGRESS_WAIT_MS = 700;
export const IN_PROGRESS_MAX_WAITS = 5;

const REFUSALS: Record<string, { status: number; message: string; retry?: CheckoutRetry }> = {
  PAID: { status: 409, message: "Esta reserva já foi paga. Consulte em Minha reserva; não pague de novo." },
  PAYMENT_CHECK: { status: 409, message: "Estamos conferindo o pagamento desta reserva. Se você já pagou, não pague de novo: aguarde e consulte em Minha reserva. Se não pagou e o prazo terminou, recarregue a página para fazer uma nova reserva." },
  CLOSED: { status: 409, retry: "NEW_KEY", message: "O prazo desta tentativa terminou e o link dela não vale mais. Se você já pagou, consulte Minha reserva e não pague de novo. Se não pagou, envie outra vez para começar uma nova reserva." },
  MISMATCH: { status: 409, retry: "NEW_KEY", message: "Os dados mudaram depois que uma reserva já tinha sido iniciada. A anterior vence sozinha se não for paga. Se você já pagou, não envie de novo. Para reservar com os dados atuais, envie outra vez." },
  IN_PROGRESS: { status: 409, retry: "SAME_KEY", message: "O link de pagamento desta reserva está sendo gerado. Aguarde alguns segundos e envie de novo: nada será duplicado." },
};

/** Falhas da proteção do link. Todas certas: nenhum link foi criado. */
const PROTECTION_FAILURES = new Set([
  "MISSING_API_KEY", "PROVIDER_AUTH_REJECTED", "LINK_OPTIONS_REJECTED", "LINK_PROTECTION_UNAVAILABLE", "INVALID_LINK_OPTIONS", "LINK_WINDOW_TOO_SHORT",
]);

const PROTECTION_FAILED_MESSAGE = "Não foi possível iniciar o pagamento agora. Nenhuma cobrança foi feita e nenhuma vaga ficou bloqueada. Tente novamente em alguns minutos.";

function protectionFailure(code: string) {
  return Object.assign(new Error("proteção do link"), { causeCode: code });
}

type Begun = Record<string, unknown> & { state: string };

function parseBegun(value: unknown): Begun | null {
  return value && typeof value === "object" && typeof (value as Begun).state === "string" ? value as Begun : null;
}

function orderFields(begun: Begun) {
  return {
    reservationId: String(begun.reservationId),
    publicCode: String(begun.publicCode),
    expiresAt: String(begun.expiresAt),
    quantity: Number(begun.quantity),
    totalCents: Number(begun.totalCents),
    experienceTitle: String(begun.experienceTitle ?? ""),
  };
}

/** O resumo do desconto, só quando a reserva tem cupom: sem cupom, a resposta é a de antes. */
function couponFields(begun: Begun): { coupon?: CheckoutCoupon } {
  const value = begun.coupon;
  if (!value || typeof value !== "object") return {};
  const row = value as Record<string, unknown>;
  return {
    coupon: {
      code: String(row.code ?? ""),
      percentOff: Number(row.percentOff),
      quantity: Number(row.quantity),
      originalUnitPriceCents: Number(row.originalUnitPriceCents),
      unitPriceCents: Number(row.unitPriceCents),
      originalTotalCents: Number(row.originalTotalCents),
      discountCents: Number(row.discountCents),
      totalCents: Number(row.totalCents),
    },
  };
}

/** `detail` da recusa por mínimo de participantes: `{"minQuantity": N}`. */
function minQuantityFrom(error: { details?: unknown }) {
  try {
    const value = typeof error.details === "string" ? JSON.parse(error.details).minQuantity : undefined;
    return Number.isInteger(value) ? value as number : undefined;
  } catch {
    return undefined;
  }
}

/** Recusa do cupom pelo banco: nada foi criado, e a mesma chave segue utilizável sem cupom. */
function couponRefusal(reason: CouponRejection, minQuantity?: number): CheckoutOutcome {
  return {
    kind: "REFUSED", status: 422, code: "COUPON_REJECTED", couponReason: reason,
    message: couponRejectionMessage(reason, minQuantity),
    ...(minQuantity !== undefined ? { minQuantity } : {}),
  };
}

const COUPON_CHECKOUT_UNAVAILABLE: CheckoutOutcome = {
  kind: "REFUSED", status: 503, code: "COUPON_CHECKOUT_UNAVAILABLE", retry: "SAME_KEY",
  message: "Não foi possível aplicar o cupom agora. Nenhuma cobrança foi feita e nenhuma vaga ficou bloqueada. Tente novamente em alguns minutos.",
};

function uncertain(): CheckoutOutcome {
  return {
    kind: "REFUSED", status: 503, code: "CHECKOUT_UNCERTAIN", retry: "SAME_KEY",
    message: "Não foi possível iniciar o pagamento agora. Sua vaga fica guardada por alguns minutos: envie de novo para continuar a mesma reserva.",
  };
}

/**
 * Só a ausência da própria função. Um erro "function ... does not exist" vindo de
 * dentro dela não pode cair, em silêncio, no fluxo sem proteção.
 */
function isBeforeMigration(error: { message: string; code?: string }) {
  return error.code === "PGRST202" && error.message.includes("begin_reservation_checkout");
}

/** Só espaços conta como sem cupom; o resto vai ao banco, que decide. */
function requestedCoupon(input: ReservationRequest) {
  const code = typeof input.couponCode === "string" ? input.couponCode.trim() : "";
  return code || null;
}

/** Falha de que se tem certeza: nada chegou a ser pedido à InfinitePay. */
function isDefinite(error: unknown) {
  const code = (error as { causeCode?: unknown } | null)?.causeCode;
  return code === "MISSING_CONFIGURATION" || code === "INCONSISTENT_AMOUNT" || PROTECTION_FAILURES.has(code as string);
}

function failureCode(error: unknown) {
  const code = (error as { causeCode?: unknown } | null)?.causeCode;
  if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
  const name = (error as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError" ? "PROVIDER_TIMEOUT" : "PROVIDER_UNAVAILABLE";
}

async function attempt(call: () => PromiseLike<RpcResult>): Promise<RpcResult> {
  try {
    return await call();
  } catch (error) {
    return { data: null, error: { message: error instanceof Error ? error.message : "falha de rede" } };
  }
}

/** Prévia com o valor gravado numa reserva existente: o que o cliente vai pagar se confirmar. */
function recordedPreview(begun: Begun): CouponPreview | null {
  const row = begun.coupon && typeof begun.coupon === "object" ? begun.coupon as Record<string, unknown> : null;
  if (!row) return null;
  const answer = previewFromDatabase(
    { ok: true, ...row, minQuantity: Number.isInteger(begun.minQuantity) ? begun.minQuantity : 1 },
    { sessionId: "", quantity: Number(row.quantity), code: String(row.code ?? "") },
  );
  return answer.body.ok ? answer.body.coupon : null;
}

/**
 * Chave nova, valor diferente: o banco desfez tudo. Mostra a prévia de agora;
 * se o cupom deixou de valer, a recusa explica o motivo.
 */
async function priceChangedNew(input: ReservationRequest, couponCode: string, ports: CheckoutPorts, cause: string): Promise<CheckoutOutcome> {
  console.info("[coupons] checkout_price_changed", cause);
  const fresh = await attempt(() => ports.rpc("preview_coupon", { p_session_id: input.sessionId, p_quantity: input.quantity, p_code: couponCode }));
  const answer = fresh.error ? null : previewFromDatabase(fresh.data, { sessionId: input.sessionId, quantity: input.quantity, code: couponCode });
  if (answer && !answer.body.ok && answer.log?.event === "PREVIEW_REJECTED" && answer.log.reason && answer.log.reason !== "SESSION_UNAVAILABLE") {
    const reason = couponRejection(answer.log.reason);
    if (reason) return reason === "COUPON_UNAVAILABLE" ? COUPON_CHECKOUT_UNAVAILABLE : couponRefusal(reason, answer.body.minQuantity);
  }
  return {
    kind: "REFUSED", status: 409, code: "CHECKOUT_PRICE_CHANGED", retry: "SAME_KEY", reservationExists: false,
    preview: answer?.body.ok ? answer.body.coupon : null, message: PRICE_CHANGED_MESSAGE,
  };
}

/** `detail` da recusa por divergência: `{"cause": "..."}`, só para o log. */
function priceCause(error: { details?: unknown }) {
  try {
    const value = typeof error.details === "string" ? JSON.parse(error.details).cause : undefined;
    return typeof value === "string" && /^[A-Z_]{1,40}$/.test(value) ? value : "TOTAL_CHANGED";
  } catch {
    return "TOTAL_CHANGED";
  }
}

export async function startReservationCheckout(input: ReservationRequest, ports: CheckoutPorts): Promise<CheckoutOutcome> {
  const wait = ports.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const couponCode = requestedCoupon(input);
  const beginArgs: Record<string, unknown> = {
    p_session_id: input.sessionId,
    p_full_name: input.fullName,
    p_cpf: input.cpf,
    p_phone: input.phone,
    p_email: input.email,
    p_quantity: input.quantity,
    p_notes: input.notes ?? "",
    p_idempotency_key: input.idempotencyKey,
  };
  // Sem cupom, a chamada é exatamente a de antes (mesma função, mesmos argumentos).
  const beginFunction = couponCode ? "begin_reservation_checkout_with_coupon_v2" : "begin_reservation_checkout";
  if (couponCode) {
    beginArgs.p_coupon_code = couponCode;
    // Ausente ou fora do formato: o banco não cria nada e o cliente confere o total atual.
    beginArgs.p_expected_total_cents = Number.isInteger(input.expectedTotalCents) ? input.expectedTotalCents : null;
  }

  let begun: Begun | null = null;
  for (let waits = 0; ; waits += 1) {
    const result = await ports.rpc(beginFunction, beginArgs);
    if (result.error) {
      if (couponCode) {
        // Antes da migration, ou qualquer falha: com cupom, nunca o fluxo anterior.
        if (isBeforeMigration(result.error)) return COUPON_CHECKOUT_UNAVAILABLE;
        if (result.error.message === "CHECKOUT_PRICE_CHANGED") return priceChangedNew(input, couponCode, ports, priceCause(result.error));
        const reason = couponRejection(result.error.message);
        if (reason) return reason === "COUPON_UNAVAILABLE" ? COUPON_CHECKOUT_UNAVAILABLE : couponRefusal(reason, minQuantityFrom(result.error));
      }
      // Só antes da migration. Nada foi criado ainda: o fluxo anterior assume,
      // a não ser com a proteção ligada — o fluxo anterior não sabe proteger.
      if (isBeforeMigration(result.error)) {
        if (!ports.linkProtection) return startCheckoutLegacy(input, ports);
        console.error("[payments] checkout_link_protection_failed", "LINK_PROTECTION_UNAVAILABLE");
        return { kind: "REFUSED", status: 503, code: "CHECKOUT_PROTECTION_FAILED", retry: "SAME_KEY", message: PROTECTION_FAILED_MESSAGE };
      }
      return { kind: "CREATION_ERROR", message: result.error.message };
    }
    begun = parseBegun(result.data);
    if (!begun) return { kind: "REFUSED", status: 500, message: "Resposta inválida ao criar reserva." };
    if (begun.state !== "IN_PROGRESS" || waits >= IN_PROGRESS_MAX_WAITS) break;
    await wait(IN_PROGRESS_WAIT_MS);
  }

  if (begun.state === "READY") {
    return { kind: "READY", status: 200, body: { ...orderFields(begun), checkoutUrl: String(begun.checkoutUrl), ...couponFields(begun) } };
  }
  if (begun.state === "PRICE_CHANGED") {
    console.info("[coupons] checkout_price_changed", "EXISTING_RESERVATION");
    return {
      kind: "REFUSED", status: 409, code: "CHECKOUT_PRICE_CHANGED", retry: "SAME_KEY", reservationExists: true,
      preview: recordedPreview(begun), message: PRICE_CHANGED_MESSAGE,
    };
  }
  if (begun.state !== "START") return refusal(begun.state);

  const order = orderFields(begun);
  const token = String(begun.token);

  let checkout;
  try {
    // A InfinitePay cobra quantidade × unitário: precisa dar exatamente o total gravado.
    if (!Number.isInteger(order.quantity) || order.quantity < 1 || order.totalCents <= 0 || order.totalCents % order.quantity !== 0) {
      throw Object.assign(new Error("valor inconsistente"), { causeCode: "INCONSISTENT_AMOUNT" });
    }
    let linkOptions: CheckoutLinkOptions | undefined;
    if (ports.linkProtection) {
      const protection = await attempt(() => ports.rpc("protect_reservation_checkout", { p_reservation_id: order.reservationId, p_token: token }));
      const answer = protection.error ? null : parseBegun(protection.data);
      if (!answer) throw protectionFailure("LINK_PROTECTION_UNAVAILABLE");
      if (answer.state === "WINDOW_TOO_SHORT") throw protectionFailure("LINK_WINDOW_TOO_SHORT");
      // A reserva mudou ou a concessão passou: a tentativa já foi descartada no banco.
      if (answer.state !== "OK") return refusal(answer.state === "READY" ? "IN_PROGRESS" : answer.state);
      if (answer.singlePayment !== true || typeof answer.validUntil !== "string") throw protectionFailure("LINK_PROTECTION_UNAVAILABLE");
      linkOptions = { singlePayment: true, validUntil: answer.validUntil };
    }
    checkout = linkOptions ? await ports.createCheckout(order, linkOptions) : await ports.createCheckout(order);
  } catch (error) {
    const definite = isDefinite(error);
    const code = failureCode(error);
    console.error("Falha ao gerar checkout:", code);
    const protectionFailed = PROTECTION_FAILURES.has(code);
    // Alerta técnico: só o código, nunca chave, corpo ou dado do cliente.
    if (protectionFailed) console.error("[payments] checkout_link_protection_failed", code);
    // Sem conseguir registrar, a concessão vence sozinha e a chave segue utilizável.
    const failed = await attempt(() => ports.rpc("fail_reservation_checkout", {
      p_reservation_id: order.reservationId, p_token: token, p_definite: definite, p_code: code,
    }));
    if (code === "LINK_WINDOW_TOO_SHORT") return refusal("CLOSED");
    if (failed.data === "CANCELLED") {
      if (protectionFailed) return { kind: "REFUSED", status: 502, code: "CHECKOUT_PROTECTION_FAILED", retry: "NEW_KEY", message: PROTECTION_FAILED_MESSAGE };
      return { kind: "REFUSED", status: 502, code: "CHECKOUT_FAILED", retry: "NEW_KEY", message: "Não foi possível iniciar o pagamento. Nenhuma vaga ficou bloqueada." };
    }
    return uncertain();
  }

  const completeArgs = {
    p_reservation_id: order.reservationId,
    p_token: token,
    p_provider: ports.providerName(),
    p_provider_reference: checkout.providerReference ?? "",
    p_checkout_url: checkout.checkoutUrl,
  };
  const complete = () => ports.rpc("complete_reservation_checkout", completeArgs);
  let saved = await attempt(complete);
  // A gravação pode ter acontecido e só a resposta ter se perdido: repetir com o mesmo token é idempotente.
  if (saved.error) saved = await attempt(complete);
  if (saved.error) return uncertain();

  const answer = parseBegun(saved.data);
  if (answer?.state === "READY") {
    return { kind: "READY", status: 201, body: { ...order, expiresAt: String(answer.expiresAt ?? order.expiresAt), checkoutUrl: String(answer.checkoutUrl), ...couponFields(begun) } };
  }
  // A concessão passou para outro envio ou a reserva mudou de estado: este link
  // não foi gravado e nunca é entregue ao cliente.
  return refusal(answer?.state ?? "IN_PROGRESS");
}

function refusal(state: string): CheckoutOutcome {
  const known = REFUSALS[state];
  return known
    ? { kind: "REFUSED", code: `CHECKOUT_${state}`, ...known }
    : { kind: "REFUSED", status: 500, message: "Resposta inválida ao criar reserva." };
}
