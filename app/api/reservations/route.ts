import { NextResponse, after } from "next/server";

import { couponFromReservationRequest, expectedTotalFromRequest } from "@/lib/coupons/checkout-request";
import { isCouponsCheckoutEnabled } from "@/lib/coupons/flags";
import { couponClientIdentifier, guardCouponCheckout, rejectionCounts, settleCouponAttempt } from "@/lib/coupons/rate-limit";
import { publicCouponReason } from "@/lib/coupons/rules";
import { eventBookingRejection, loadSessionBookingRules, type RulesQueryClient } from "@/lib/events/booking";
import { isEventBookingOpen } from "@/lib/events/flags";
import { getPaymentProvider } from "@/lib/payments";
import { linkProtectionEnabled } from "@/lib/payments/link-protection";
import { startReservationCheckout } from "@/lib/reservations/checkout";
import { getBookingSession } from "@/lib/reservations/data";
import { drainReconciliationOpportunistically } from "@/lib/reservations/payment-reconciliation";
import { validateReservationInput } from "@/lib/reservations/validation";
import { SITE_URL } from "@/lib/site";
import { getSupabaseAdminClient } from "@/lib/supabase/server";

/**
 * Espera por outro envio (3,5 s) + gateway (até 20 s) + gravação com repetição.
 * Sem o limite explícito, a função poderia morrer com o link recém-criado.
 */
export const maxDuration = 60;

/**
 * Origem usada em redirect_url e webhook_url do checkout.
 *
 * A InfinitePay precisa alcançar o webhook de fora, então a origem tem que ser
 * pública e HTTPS. NEXT_PUBLIC_SITE_URL tem prioridade, mas se estiver ausente,
 * inválida, apontando para localhost ou para um preview, caímos no domínio
 * oficial — nunca na origem da requisição, que num preview geraria um
 * webhook_url de deployment temporário e o pagamento nunca seria confirmado
 * no banco de produção.
 */
function publicOrigin() {
  const configured = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      const usable = url.protocol === "https:"
        && !/^(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(url.hostname)
        && !/\.vercel\.app$/i.test(url.hostname);
      if (usable) return url.origin;
      console.warn("[payments] NEXT_PUBLIC_SITE_URL inadequada para webhook; usando o domínio oficial.");
    } catch {
      console.warn("[payments] NEXT_PUBLIC_SITE_URL inválida; usando o domínio oficial.");
    }
  }
  return SITE_URL;
}

function reservationError(message: string) {
  if (message.includes("INSUFFICIENT_SPOTS")) return { status: 409, code: "INSUFFICIENT_SPOTS", message: "Não há vagas suficientes para essa quantidade." };
  if (message.includes("SESSION_UNAVAILABLE")) return { status: 409, code: "SESSION_UNAVAILABLE", message: "Essa sessão não está mais disponível." };
  if (message.includes("EXPERIENCE_UNAVAILABLE")) return { status: 409, code: "EXPERIENCE_UNAVAILABLE", message: "Esta experiência ainda não está com reservas abertas." };
  if (message.includes("IDEMPOTENCY_CONFLICT")) return { status: 409, code: "IDEMPOTENCY_CONFLICT", message: "Atualize a página e tente novamente." };
  return { status: 500, code: null, message: "Não foi possível criar a pré-reserva." };
}

/**
 * Vagas da turma agora, depois de uma recusa por falta de vaga. A tela usa
 * isso para trocar o formulário pelo aviso de esgotado, ou reduzir a
 * quantidade, quando a disponibilidade mudou entre a página e o envio.
 * Só leitura (`get_booking_session`, que devolve nada para turma sem vaga).
 * Nunca derruba a resposta: sem leitura, a recusa segue sem o número.
 */
async function remainingSpotsNow(client: NonNullable<ReturnType<typeof getSupabaseAdminClient>>, sessionId: string) {
  try {
    const session = await getBookingSession(client, sessionId);
    return session ? Math.max(session.remainingSpots, 0) : 0;
  } catch {
    return null;
  }
}

/**
 * A chave já tem reserva? `true`/`false`, ou `null` quando não deu para ler —
 * aí nada é decidido às cegas e o cliente envia de novo.
 */
async function existingReservationForKey(client: NonNullable<ReturnType<typeof getSupabaseAdminClient>>, idempotencyKey: string) {
  try {
    const found = await client.from("reservations").select("id").eq("idempotency_key", idempotencyKey).maybeSingle();
    return found.error ? null : Boolean(found.data);
  } catch {
    return null;
  }
}

export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null);
  const validation = validateReservationInput(body);
  if (!validation.success) return NextResponse.json({ errors: validation.errors }, { status: 400 });

  const admin = getSupabaseAdminClient();
  // `RESERVATIONS_UNAVAILABLE`: recusa antes do checkout — este envio não criou nada.
  if (!admin) return NextResponse.json({ message: "Sistema de reservas ainda não configurado.", code: "RESERVATIONS_UNAVAILABLE" }, { status: 503 });

  // Só o código do cupom vem do navegador; desligado, um código enviado é recusado.
  let coupon = couponFromReservationRequest(body, isCouponsCheckoutEnabled());
  let keyHasReservation: boolean | null = null;
  if (!coupon.ok && coupon.code === "COUPONS_DISABLED") {
    // Cupons desligados no meio de uma tentativa: a chave que já tem reserva é
    // retomada como foi gravada (o checkout nunca reaplica cupom numa chave
    // existente nem muda o valor). Chave sem reserva continua recusada.
    const resumed = await existingReservationForKey(admin, validation.data.idempotencyKey);
    keyHasReservation = resumed;
    if (resumed === null) return NextResponse.json({ message: "Não foi possível conferir sua tentativa agora. Envie de novo em instantes.", retry: "SAME_KEY" }, { status: 503 });
    if (resumed) coupon = couponFromReservationRequest(body, true);
  }
  if (!coupon.ok) {
    return NextResponse.json({ message: coupon.message, code: coupon.code, errors: { [coupon.field]: coupon.message } }, { status: coupon.status });
  }
  // Com cupom, o total que a tela mostrou vai junto, só para o banco conferir. Sem cupom, nada muda.
  const expected = coupon.code ? expectedTotalFromRequest(body) : { ok: true as const, value: null };
  if (!expected.ok) return NextResponse.json({ message: expected.message, code: expected.code }, { status: expected.status });
  const input = { ...validation.data, ...(coupon.code ? { couponCode: coupon.code, expectedTotalCents: expected.value } : {}) };

  // Limite de tentativas de cupom (o mesmo balde da prévia). Só para chave nova
  // com cupom: retomar uma reserva já criada nunca é bloqueado — a retomada
  // devolve a reserva como foi gravada e não avalia código novo (outro código
  // dá MISMATCH). Sem cupom, nada disto roda.
  const guard = await guardCouponCheckout({
    couponCode: coupon.code,
    keyHasReservation: async () => keyHasReservation ?? existingReservationForKey(admin, input.idempotencyKey),
    rpc: (name, args) => admin.rpc(name, args),
    client: couponClientIdentifier(request.headers),
  });
  if (guard.kind === "RESPOND") {
    console[guard.log.level](guard.log.event, guard.log.detail);
    return NextResponse.json(guard.body, { status: guard.status, headers: guard.headers });
  }
  const ticket = guard.ticket;
  // Código recusado conta no limite; qualquer outro fim devolve a recusa presumida.
  let couponRejected = false;
  const reserve = async () => {
    // Evento especial: a venda só existe com EVENT_BOOKING_OPEN, e o pedido
    // respeita o máximo de participantes do evento. Decidido aqui, no servidor,
    // antes de qualquer vaga ser bloqueada — o botão da página não é a barreira.
    // Experiência regular segue exatamente como antes.
    let rules;
    try {
      rules = await loadSessionBookingRules(admin as unknown as RulesQueryClient, input.sessionId);
    } catch (error) {
      console.error("Falha ao conferir as regras da sessão:", error instanceof Error ? error.message : "erro desconhecido");
      return NextResponse.json({ message: "Não foi possível iniciar a reserva agora. Tente novamente em instantes.", code: "RESERVATIONS_UNAVAILABLE" }, { status: 503 });
    }
    const rejection = eventBookingRejection(rules, input.quantity, isEventBookingOpen());
    if (rejection) {
      return NextResponse.json(
        { message: rejection.message, code: rejection.code, ...(rejection.field ? { errors: { [rejection.field]: rejection.message } } : {}) },
        { status: rejection.status },
      );
    }

    const origin = publicOrigin();
    let outcome;
    try {
      outcome = await startReservationCheckout(input, {
        rpc: (name, args) => admin.rpc(name, args),
        storedCheckoutUrl: async (reservationId) => {
          const existing = await admin.from("reservations").select("checkout_url").eq("id", reservationId).maybeSingle();
          return existing.data?.checkout_url ?? null;
        },
        providerName: () => getPaymentProvider().name,
        // Desligada: nada novo é chamado e o pedido à InfinitePay é o de antes.
        linkProtection: linkProtectionEnabled(),
        createCheckout: (created, linkOptions) => {
          const provider = getPaymentProvider();
          return provider.createCheckout({
            orderId: created.reservationId,
            description: created.experienceTitle || "Experiência Alma Azul Academy",
            quantity: created.quantity,
            unitPriceCents: Math.round(created.totalCents / created.quantity),
            customer: { name: input.fullName, email: input.email, phone: input.phone },
            returnUrl: `${origin}/pagamento/retorno`,
            webhookUrl: `${origin}/api/payments/infinitepay/webhook`,
            ...(linkOptions ? { linkOptions } : {}),
          });
        },
      });
    } catch (error) {
      // Nada é cancelado às cegas: reenviar a mesma chave retoma o mesmo pedido.
      console.error("Falha ao iniciar a reserva:", error instanceof Error ? error.name : "erro desconhecido");
      return NextResponse.json({ message: "Não foi possível iniciar a reserva agora. Envie de novo em instantes.", retry: "SAME_KEY" }, { status: 503 });
    }

    if (outcome.kind === "CREATION_ERROR") {
      const error = reservationError(outcome.message);
      // Campos aditivos: `message` continua o mesmo, e nenhuma vaga foi bloqueada.
      const remainingSpots = error.code === "INSUFFICIENT_SPOTS" ? await remainingSpotsNow(admin, input.sessionId) : undefined;
      return NextResponse.json(
        { message: error.message, ...(error.code ? { code: error.code } : {}), ...(typeof remainingSpots === "number" ? { remainingSpots } : {}) },
        { status: error.status },
      );
    }
    if (outcome.kind === "REFUSED") {
      const { status, message, code, retry, couponReason, minQuantity, reservationExists, preview } = outcome;
      couponRejected = rejectionCounts(couponReason);
      // Motivo exato só no log (inativo aparece ao cliente como inválido); nunca o código do cupom.
      if (couponReason) console.info("[coupons] checkout_rejected", couponReason);
      return NextResponse.json({
        message, ...(code ? { code } : {}), ...(retry ? { retry } : {}),
        // Recusa do cupom: nada foi criado; o motivo e o mínimo exigido ajudam a tela.
        ...(couponReason ? { couponReason: publicCouponReason(couponReason), errors: { couponCode: message } } : {}),
        ...(minQuantity !== undefined ? { minQuantity } : {}),
        // Valor atualizado: a prévia de agora (ou o valor já gravado) para o cliente conferir.
        ...(code === "CHECKOUT_PRICE_CHANGED" ? { existing: reservationExists === true, preview: preview ?? null } : {}),
      }, { status });
    }

    // Alguém acabou de começar a pagar: é quando existem reservas em risco para
    // conferir. Roda depois da resposta e nunca atrasa o cliente. O cron diário
    // do plano Hobby continua valendo como varredura de fundo.
    if (outcome.status === 201) after(() => drainReconciliationOpportunistically());
    return NextResponse.json(outcome.body, { status: outcome.status });
  };

  try {
    return await reserve();
  } finally {
    if (ticket) await settleCouponAttempt((name, args) => admin.rpc(name, args), ticket, couponRejected);
  }
}
