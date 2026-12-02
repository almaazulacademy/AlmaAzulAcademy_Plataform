/**
 * Fluxo anterior de `POST /api/reservations`, movido da rota sem mudar o
 * comportamento. Só roda enquanto `begin_reservation_checkout`
 * (`202612020001_reservation_checkout_idempotency.sql`) não existir no banco:
 * publicar o código antes da migration não pode derrubar as vendas.
 *
 * Os defeitos conhecidos deste caminho estão reproduzidos em
 * `tests/reservation-checkout-legacy.test.ts`. Não acrescente nada aqui.
 */

import type { CheckoutPorts, CheckoutOutcome, ReservationRequest } from "./checkout.ts";

type CreatedReservation = {
  reservationId: string;
  publicCode: string;
  expiresAt: string;
  quantity: number;
  totalCents: number;
  experienceTitle: string;
};

function isCreatedReservation(value: unknown): value is CreatedReservation {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return typeof item.reservationId === "string"
    && typeof item.publicCode === "string"
    && typeof item.expiresAt === "string"
    && Number.isInteger(Number(item.quantity))
    && Number.isInteger(Number(item.totalCents));
}

export async function startCheckoutLegacy(input: ReservationRequest, ports: CheckoutPorts): Promise<CheckoutOutcome> {
  const creation = await ports.rpc("create_pre_reservation", {
    p_session_id: input.sessionId,
    p_full_name: input.fullName,
    p_cpf: input.cpf,
    p_phone: input.phone,
    p_email: input.email,
    p_quantity: input.quantity,
    p_notes: input.notes ?? "",
    p_idempotency_key: input.idempotencyKey,
  });
  if (creation.error) return { kind: "CREATION_ERROR", message: creation.error.message };
  if (!isCreatedReservation(creation.data)) {
    return { kind: "REFUSED", status: 500, message: "Resposta inválida ao criar reserva." };
  }

  const created = creation.data;
  const stored = await ports.storedCheckoutUrl(created.reservationId);
  if (stored) return { kind: "READY", status: 200, body: { ...created, checkoutUrl: stored } };

  try {
    const checkout = await ports.createCheckout(created);
    const attachment = await ports.rpc("attach_payment_checkout", {
      p_reservation_id: created.reservationId,
      p_provider: ports.providerName(),
      p_provider_reference: checkout.providerReference ?? "",
      p_checkout_url: checkout.checkoutUrl,
    });
    if (attachment.error || attachment.data !== true) throw new Error("Não foi possível vincular o checkout.");
    return { kind: "READY", status: 201, body: { ...created, checkoutUrl: checkout.checkoutUrl } };
  } catch (error) {
    await ports.rpc("cancel_pre_reservation", { p_reservation_id: created.reservationId });
    console.error("Falha ao gerar checkout:", error instanceof Error ? error.message : "erro desconhecido");
    return { kind: "REFUSED", status: 502, message: "Não foi possível iniciar o pagamento. Nenhuma vaga ficou bloqueada." };
  }
}
