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
 */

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
};

type RpcResult = { data: unknown; error: { message: string; code?: string } | null };

export type CheckoutOrder = { reservationId: string; quantity: number; totalCents: number; experienceTitle: string };

export type CheckoutPorts = {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<RpcResult>;
  /** Só o fluxo anterior lê a tabela. */
  storedCheckoutUrl(reservationId: string): Promise<string | null>;
  createCheckout(order: CheckoutOrder): Promise<{ checkoutUrl: string; providerReference: string | null }>;
  providerName(): string;
  wait?(ms: number): Promise<void>;
};

/** `NEW_KEY`: esta chave acabou; o próximo envio é um pedido novo. `SAME_KEY`: reenviar retoma o mesmo pedido. */
export type CheckoutRetry = "SAME_KEY" | "NEW_KEY";

export type CheckoutOutcome =
  | { kind: "READY"; status: 200 | 201; body: { reservationId: string; publicCode: string; expiresAt: string; quantity: number; totalCents: number; experienceTitle: string; checkoutUrl: string } }
  | { kind: "CREATION_ERROR"; message: string }
  | { kind: "REFUSED"; status: number; message: string; code?: string; retry?: CheckoutRetry };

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

/** Falha de que se tem certeza: nada chegou a ser pedido à InfinitePay. */
function isDefinite(error: unknown) {
  return (error as { causeCode?: unknown } | null)?.causeCode === "MISSING_CONFIGURATION"
    || (error as { causeCode?: unknown } | null)?.causeCode === "INCONSISTENT_AMOUNT";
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

export async function startReservationCheckout(input: ReservationRequest, ports: CheckoutPorts): Promise<CheckoutOutcome> {
  const wait = ports.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const beginArgs = {
    p_session_id: input.sessionId,
    p_full_name: input.fullName,
    p_cpf: input.cpf,
    p_phone: input.phone,
    p_email: input.email,
    p_quantity: input.quantity,
    p_notes: input.notes ?? "",
    p_idempotency_key: input.idempotencyKey,
  };

  let begun: Begun | null = null;
  for (let waits = 0; ; waits += 1) {
    const result = await ports.rpc("begin_reservation_checkout", beginArgs);
    if (result.error) {
      // Só antes da migration. Nada foi criado ainda: o fluxo anterior assume.
      if (isBeforeMigration(result.error)) return startCheckoutLegacy(input, ports);
      return { kind: "CREATION_ERROR", message: result.error.message };
    }
    begun = parseBegun(result.data);
    if (!begun) return { kind: "REFUSED", status: 500, message: "Resposta inválida ao criar reserva." };
    if (begun.state !== "IN_PROGRESS" || waits >= IN_PROGRESS_MAX_WAITS) break;
    await wait(IN_PROGRESS_WAIT_MS);
  }

  if (begun.state === "READY") {
    return { kind: "READY", status: 200, body: { ...orderFields(begun), checkoutUrl: String(begun.checkoutUrl) } };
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
    checkout = await ports.createCheckout(order);
  } catch (error) {
    const definite = isDefinite(error);
    const code = failureCode(error);
    console.error("Falha ao gerar checkout:", code);
    // Sem conseguir registrar, a concessão vence sozinha e a chave segue utilizável.
    const failed = await attempt(() => ports.rpc("fail_reservation_checkout", {
      p_reservation_id: order.reservationId, p_token: token, p_definite: definite, p_code: code,
    }));
    if (failed.data === "CANCELLED") {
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
    return { kind: "READY", status: 201, body: { ...order, expiresAt: String(answer.expiresAt ?? order.expiresAt), checkoutUrl: String(answer.checkoutUrl) } };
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
