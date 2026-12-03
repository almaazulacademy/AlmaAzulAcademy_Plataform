import type { Metadata } from "next";
import Link from "next/link";
import { CheckCircle2, Clock3, MessageCircle } from "lucide-react";

import { Footer } from "@/components/layout/footer";
import { Navbar } from "@/components/layout/navbar";
import { WhatsappFloatButton } from "@/components/layout/whatsapp-float-button";
import { BaseLocationCard } from "@/components/bases/base-location";
import { SessionTurma } from "@/components/reservation/session-turma";
import { buttonVariants } from "@/components/ui/button";
import { isUuid } from "@/lib/admin/validation";
import { buildWhatsappReservationHelpLink } from "@/lib/contact";
import { normalizeCaptureMethod } from "@/lib/payments/webhook-payload";
import { getReservationConfirmationSummary, type ReservationConfirmationSummary } from "@/lib/reservations/data";
import { confirmPayment } from "@/lib/reservations/payment-confirmation";
import { getSupabaseAdminClient } from "@/lib/supabase/server";

/**
 * Depois do pagamento confirmado: tudo o que o cliente precisa já está no
 * e-mail de confirmação; a página não anuncia nenhum envio posterior de
 * orientações.
 */
const PAYMENT_CONFIRMED_EMAIL_NOTE =
  "Todas as informações sobre sua experiência, incluindo o ponto de encontro e as orientações de chegada, estão no e-mail de confirmação da sua reserva.";

export const metadata: Metadata = { title: "Retorno do pagamento", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function single(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}

export default async function PaymentReturnPage({ searchParams }: { searchParams: SearchParams }) {
  const query = await searchParams;
  const orderId = single(query.order_nsu);
  const transactionId = single(query.transaction_nsu);
  const invoiceSlug = single(query.slug) || single(query.invoice_slug);
  let confirmed = false;
  // Reserva em Stand-by: o pagamento já está confirmado, mas não há turma para
  // anunciar. A página não pode dizer "estamos validando" nem mostrar a data
  // antiga como se a vaga continuasse garantida.
  let awaitingReschedule = false;
  // Pagamento identificado com a turma já iniciada: não há confirmação nem vaga a
  // anunciar, e "estamos validando" faria o cliente esperar por algo que não vem.
  let sessionStarted = false;
  // Transação com estorno registrado: o dinheiro já voltou ao cliente.
  let refunded = false;

  // Camada 2: redundância, nunca dependência. Os parâmetros da URL só apontam
  // qual pedido consultar — quem decide se está pago é o payment_check
  // server-to-server dentro de confirmPayment.
  //
  // Se o cliente fechar o navegador e nunca voltar, o webhook (camada 1) e a
  // reconciliação automática (camada 3) confirmam sem ele. Esta página não é
  // condição para nada; ela só encurta a espera de quem voltou.
  if (orderId) {
    try {
      const confirmation = await confirmPayment({
        orderId,
        transactionId,
        invoiceSlug,
        captureMethod: normalizeCaptureMethod(single(query.capture_method)),
        receiptUrl: single(query.receipt_url),
        payload: Object.fromEntries(Object.entries(query).map(([key, value]) => [key, single(value)])),
        stage: "return_page",
        source: "RETURN_PAGE",
      });
      confirmed = confirmation.confirmed;
      awaitingReschedule = confirmation.outcome === "AWAITING_RESCHEDULE";
      sessionStarted = confirmation.outcome === "SESSION_STARTED";
      refunded = confirmation.outcome === "REFUNDED";
    } catch (error) {
      console.error("Falha no retorno do pagamento:", error instanceof Error ? error.message : "erro desconhecido");
    }
  }

  // Só busca experiência e horário depois de confirmar, e só com um UUID válido:
  // evita consulta desnecessária e enumeração por parâmetro arbitrário na URL.
  let summary: ReservationConfirmationSummary = { experienceTitle: "", startsAt: "", location: null };
  if (confirmed && isUuid(orderId)) {
    const admin = getSupabaseAdminClient();
    if (admin) {
      try {
        summary = await getReservationConfirmationSummary(admin, orderId);
      } catch {
        summary = { experienceTitle: "", startsAt: "", location: null };
      }
    }
  }
  const whatsappLink = buildWhatsappReservationHelpLink(summary.experienceTitle);

  return (
    <main className="min-h-screen bg-paper pt-24">
      <Navbar />
      <div className="container py-16 sm:py-24">
        <div className="mx-auto max-w-2xl rounded-4xl bg-white p-8 text-center sm:p-14">
          {confirmed ? <CheckCircle2 className="mx-auto size-11 text-lake" aria-hidden="true" /> : <Clock3 className="mx-auto size-11 text-sand" aria-hidden="true" />}
          <h1 className="mt-7 text-4xl font-medium tracking-[-0.05em] sm:text-5xl">{confirmed ? "Pagamento confirmado." : awaitingReschedule ? "Aguardando reagendamento." : sessionStarted ? "Pagamento recebido." : refunded ? "Pagamento estornado." : "Estamos validando o pagamento."}</h1>

          {confirmed ? (
            <>
              <p className="mx-auto mt-6 max-w-lg text-lg font-medium leading-8 text-ink">
                Sua reserva foi confirmada com sucesso!
              </p>

              {/* A turma reservada é repetida aqui, saindo da session_id da própria
                  reserva: a confirmação precisa dizer o horário que ficou valendo,
                  não deixar o cliente lembrar de qual turma escolheu. */}
              {summary.startsAt ? (
                <SessionTurma
                  startsAt={summary.startsAt}
                  experienceTitle={summary.experienceTitle || "Experiência Alma Azul Academy"}
                  label={summary.eventSlug ? "Ingresso confirmado" : "Turma confirmada"}
                  className="mx-auto mt-8 max-w-lg text-left"
                />
              ) : null}

              {/* O local vem da base da experiência reservada: uma Remada Sunset
                  do Cápsula Bar nunca mostra o endereço do Lago Norte. */}
              {summary.location ? <BaseLocationCard location={summary.location} className="mx-auto mt-4 max-w-lg bg-paper" /> : null}

              <p className="mx-auto mt-6 max-w-lg leading-7 text-ink/65">
                Obrigado por escolher viver essa experiência com a Alma Azul Academy.
              </p>
              <p className="mx-auto mt-4 max-w-lg rounded-3xl bg-paper p-6 leading-7 text-ink/75 sm:p-7">
                {PAYMENT_CONFIRMED_EMAIL_NOTE}
              </p>
              <p className="mx-auto mt-6 max-w-lg leading-7 text-ink/65">
                Caso tenha qualquer dúvida, estamos à disposição para ajudar.
              </p>
              {summary.eventSlug ? (
                <p className="mx-auto mt-4 max-w-lg leading-7 text-ink/65">
                  A programação completa, o que levar e a política de cancelamento estão na{" "}
                  <Link href={`/eventos/${summary.eventSlug}`} className="font-semibold text-forest underline-offset-4 hover:underline">página do evento</Link>.
                </p>
              ) : null}
            </>
          ) : awaitingReschedule ? (
            <p className="mx-auto mt-5 max-w-lg leading-7 text-ink/60">
              Seu pagamento está confirmado e sua reserva aguarda uma nova data. Fale com a nossa equipe para reagendar.
            </p>
          ) : refunded ? (
            <p className="mx-auto mt-5 max-w-lg leading-7 text-ink/60">
              Este pagamento foi estornado e a reserva não está confirmada. Se precisar de ajuda, fale com a nossa equipe.
            </p>
          ) : sessionStarted ? (
            <p className="mx-auto mt-5 max-w-lg leading-7 text-ink/60">
              Recebemos o seu pagamento, mas a experiência já tinha começado e a reserva não pôde ser confirmada. Nossa equipe vai falar com você para remarcar ou devolver o valor.
            </p>
          ) : (
            <p className="mx-auto mt-5 max-w-lg leading-7 text-ink/60">
              A confirmação pode levar alguns instantes. Consulte novamente usando seu CPF e o código da reserva.
            </p>
          )}

          <div className="mt-9 flex flex-col items-center gap-3">
            <Link href="/acompanhar-reserva" className={buttonVariants({ size: "lg", className: "w-full sm:w-auto" })}>
              Acompanhar reserva
            </Link>
            <a
              href={whatsappLink}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Falar com a equipe da Alma Azul pelo WhatsApp sobre a reserva"
              className={buttonVariants({ variant: "outline", size: "sm", className: "w-full sm:w-auto" })}
            >
              <MessageCircle className="size-4" aria-hidden="true" />
              Falar com a equipe
            </a>
          </div>
        </div>
      </div>
      <Footer />
      <WhatsappFloatButton />
    </main>
  );
}
