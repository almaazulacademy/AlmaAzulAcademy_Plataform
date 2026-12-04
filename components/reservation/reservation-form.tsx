"use client";

import Link from "next/link";
import type { FormEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { CouponField } from "@/components/reservation/coupon-field";
import { ReservationHold } from "@/components/reservation/reservation-hold";
import { ReservationSummary } from "@/components/reservation/reservation-summary";
import { Button } from "@/components/ui/button";
import { WaitlistJoinLink } from "@/components/waitlist/join-link";
import { SoldOutNotice } from "@/components/waitlist/sold-out-notice";
import { attemptKey, codeToRecheck, COUPON_FORM_MESSAGES, couponSubmission, freshPreview, stateAfterCheckoutRefusal, stateFromPreview, type CouponFieldState } from "@/lib/coupons/form-state";
import { normalizeCouponCode } from "@/lib/coupons/rules";
import { eventQuantityLimit, type EventBookingContext } from "@/lib/events/booking";
import type { BookingSession } from "@/lib/reservations/types";
import { formatCpf, formatPhone, validateReservationInput } from "@/lib/reservations/validation";
import { fewerSpotsMessage, reservationQuantityOptions, resolveReservationConflict, SOLD_OUT_WHILE_FILLING } from "@/lib/waitlist/public";

type CreatedReservation = { publicCode: string; expiresAt: string; checkoutUrl: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function withoutCouponError(errors: Record<string, string>) {
  const rest = { ...errors };
  delete rest.couponCode;
  return rest;
}

const inputClass = "mt-2 h-12 w-full rounded-2xl border border-ink/15 bg-white px-4 outline-none transition focus:border-lake focus:ring-2 focus:ring-lake/15";

/**
 * `waitlistEnabled` vem do servidor (`WAITLIST_PUBLIC_ENABLED`). Desligado, uma
 * recusa por falta de vaga mostra só a mensagem da API, como sempre foi.
 * Ligado, a tela acompanha a disponibilidade real devolvida na recusa: esgotou,
 * o formulário dá lugar ao aviso; sobrou menos, a quantidade é reduzida.
 *
 * `event` (evento especial) troca os textos de turma por ingresso, limita a
 * quantidade ao máximo por pedido do evento e mostra a política de
 * cancelamento antes do pagamento. Sem ele, o formulário é o de sempre.
 *
 * `couponField` vem do servidor (`COUPONS_CHECKOUT_ENABLED` e
 * `coupon_field_visible`). Desligado, nada de cupom: nem campo, nem prévia,
 * nem `couponCode` no envio — o formulário é exatamente o de antes.
 */
export function ReservationForm({ session, waitlistEnabled = false, waitlistSignup = false, event, couponField = false }: { session: BookingSession; waitlistEnabled?: boolean; waitlistSignup?: boolean; event?: EventBookingContext; couponField?: boolean }) {
  const [spots, setSpots] = useState(session.remainingSpots);
  const [soldOut, setSoldOut] = useState(false);
  const [quantity, setQuantity] = useState(1);
  const [pending, setPending] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const [created, setCreated] = useState<CreatedReservation | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [couponOpen, setCouponOpen] = useState(false);
  const [couponDraft, setCouponDraft] = useState("");
  const [coupon, setCoupon] = useState<CouponFieldState>({ kind: "IDLE" });
  // Cupom do último envio (undefined: nada enviado ainda). Outro cupom → outra tentativa.
  const [sentCoupon, setSentCoupon] = useState<string | null | undefined>(undefined);
  const couponRequest = useRef(0);
  const couponInput = useRef<HTMLInputElement>(null);

  /** Confere o código no servidor para esta quantidade. Só a resposta mais recente vale. */
  const checkCoupon = useCallback(async (rawCode: string, forQuantity: number) => {
    const code = normalizeCouponCode(rawCode);
    if (!code) return;
    const ticket = ++couponRequest.current;
    setCoupon({ kind: "CHECKING", code, quantity: forQuantity });
    let status: number | null = null;
    let payload: unknown = null;
    try {
      const response = await fetch("/api/coupons/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: session.id, quantity: forQuantity, couponCode: code }) });
      status = response.status;
      payload = await response.json().catch(() => null);
    } catch {
      status = null;
    }
    if (ticket !== couponRequest.current) return;
    setCoupon(stateFromPreview(status, payload, code, forQuantity));
  }, [session.id]);

  // Quantidade mudou: a prévia anterior deixa de valer e é conferida de novo.
  useEffect(() => {
    if (!couponField) return;
    const code = codeToRecheck(coupon, quantity);
    if (code) void checkCoupon(code, quantity);
  }, [couponField, coupon, quantity, checkCoupon]);

  function removeCoupon() {
    couponRequest.current += 1;
    setCoupon({ kind: "IDLE" });
    setCouponDraft("");
    setErrors(withoutCouponError);
    setMessage("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const input = {
      sessionId: session.id,
      fullName: form.get("fullName"),
      cpf: form.get("cpf"),
      phone: form.get("phone"),
      email: form.get("email"),
      quantity,
      notes: form.get("notes"),
      idempotencyKey,
    };
    const validation = validateReservationInput(input);
    // Sem o campo de cupom, nada de cupom no envio: o pedido é o de sempre.
    const couponChoice = couponField ? couponSubmission(coupon, couponDraft, quantity) : { ok: true as const, code: null };
    if (!validation.success || !couponChoice.ok) {
      setErrors({ ...(validation.success ? {} : validation.errors), ...(couponChoice.ok ? {} : { couponCode: couponChoice.message }) });
      if (!couponChoice.ok) {
        setCouponOpen(true);
        setMessage(validation.success ? COUPON_FORM_MESSAGES.FORM_ALERT : "");
        if (validation.success) couponInput.current?.focus();
      }
      return;
    }
    const couponCode = couponChoice.code;
    const key = couponField ? attemptKey(idempotencyKey, sentCoupon, couponCode, () => crypto.randomUUID()) : idempotencyKey;
    if (key !== idempotencyKey) setIdempotencyKey(key);
    if (couponField) setSentCoupon(couponCode);

    setPending(true);
    setErrors({});
    setMessage("");
    try {
      const response = await fetch("/api/reservations", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...validation.data, idempotencyKey: key, ...(couponCode ? { couponCode } : {}) }) });
      const payload: unknown = await response.json();
      if (!response.ok || !isRecord(payload)) {
        const apiErrors = isRecord(payload) && isRecord(payload.errors) ? payload.errors as Record<string, string> : {};
        setErrors(apiErrors);
        // Só o servidor encerra uma chave. Em erro de rede ela continua: reenviar retoma o mesmo pedido.
        if (isRecord(payload) && payload.retry === "NEW_KEY") setIdempotencyKey(crypto.randomUUID());
        // Recusa do cupom (esgotou desde a prévia, venceu...): nada foi reservado; o preço volta ao cheio na tela.
        if (couponField && isRecord(payload) && (typeof payload.couponReason === "string" || payload.code === "COUPONS_DISABLED")) {
          setCoupon((current) => stateAfterCheckoutRefusal(current, payload, quantity));
          setCouponOpen(true);
          setMessage(`${typeof payload.message === "string" ? payload.message : COUPON_FORM_MESSAGES.REJECTED} Nenhuma vaga foi bloqueada. Remova o cupom para reservar sem desconto.`);
          return;
        }
        const conflict = response.status === 409 ? resolveReservationConflict(payload, waitlistEnabled) : { kind: "MESSAGE" as const };
        if (conflict.kind === "SOLD_OUT") {
          setSoldOut(true);
          return;
        }
        if (conflict.kind === "FEWER") {
          setSpots(conflict.remainingSpots);
          setQuantity((current) => Math.min(current, conflict.remainingSpots));
          setMessage(fewerSpotsMessage(conflict.remainingSpots));
          return;
        }
        setMessage(isRecord(payload) && typeof payload.message === "string" ? payload.message : "Não foi possível reservar agora.");
        return;
      }
      if (typeof payload.publicCode !== "string" || typeof payload.expiresAt !== "string" || typeof payload.checkoutUrl !== "string") throw new Error("Resposta inválida.");
      setCreated({ publicCode: payload.publicCode, expiresAt: payload.expiresAt, checkoutUrl: payload.checkoutUrl });
    } catch {
      setMessage("Não foi possível conectar ao sistema de reservas. Tente novamente.");
    } finally {
      setPending(false);
    }
  }

  if (created) return <ReservationHold {...created} event={event ? { slug: event.slug, title: event.title } : undefined} />;

  // Nunca um formulário sem vaga: nem quando a página chegou assim, nem quando
  // a turma esgotou entre a página e o envio.
  const quantityOptions = reservationQuantityOptions(spots);
  // Evento: até as vagas restantes e até o máximo por pedido do evento.
  const eventOptions = event ? reservationQuantityOptions(eventQuantityLimit(spots, event.maxPerOrder)) : null;
  const options = eventOptions ?? quantityOptions;
  if (event && (soldOut || options.length === 0)) {
    return (
      <div className="rounded-4xl bg-white p-10 text-center sm:p-16" role="status">
        <h1 className="text-4xl font-medium tracking-[-0.05em]">Evento esgotado</h1>
        <p className="mx-auto mt-4 max-w-lg leading-7 text-ink/55">Todas as vagas desta edição foram preenchidas.</p>
        <Link href={`/eventos/${event.slug}`} className="mt-7 inline-flex font-semibold text-forest">Voltar ao evento</Link>
      </div>
    );
  }
  if (soldOut || quantityOptions.length === 0) {
    return (
      <div className="rounded-4xl bg-white p-10 text-center sm:p-16">
        <h1 className="text-4xl font-medium tracking-[-0.05em]">{waitlistEnabled ? "Esgotado" : "Sessão indisponível"}</h1>
        {waitlistEnabled
          ? <SoldOutNotice className="mx-auto mt-5 max-w-lg items-center text-center" note={SOLD_OUT_WHILE_FILLING} action={waitlistSignup ? <WaitlistJoinLink sessionId={session.id} className="mt-2" /> : undefined} />
          : <p className="mx-auto mt-4 max-w-lg leading-7 text-ink/55">A data pode ter esgotado ou não estar mais aberta. Confira as próximas sessões disponíveis.</p>}
        <Link href="/agenda" className="mt-7 inline-flex font-semibold text-forest">Ver próximas datas</Link>
      </div>
    );
  }

  return (
    <div className="grid gap-8 lg:grid-cols-[1fr_0.72fr] lg:items-start lg:gap-12">
      <form onSubmit={submit} noValidate className="rounded-4xl border border-ink/10 bg-white p-6 sm:p-10">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-lake">Seus dados</p>
        <h1 className="mt-5 text-4xl font-medium tracking-[-0.05em] sm:text-5xl">{event ? "Garantir meu ingresso" : "Reservar vaga"}</h1>
        <p className="mt-4 leading-7 text-ink/55">
          {event
            ? "Ingresso único com toda a programação. Ao continuar, os ingressos ficam bloqueados por exatamente 2 horas enquanto você realiza o pagamento."
            : "Ao continuar, suas vagas ficam bloqueadas por exatamente 2 horas enquanto você realiza o pagamento."}
        </p>
        <div className="mt-9 grid gap-5 sm:grid-cols-2">
          <label className="sm:col-span-2"><span className="text-sm font-semibold">Nome completo</span><input name="fullName" autoComplete="name" className={inputClass} aria-invalid={Boolean(errors.fullName)} />{errors.fullName && <span className="mt-1 block text-sm text-red-700">{errors.fullName}</span>}</label>
          <label><span className="text-sm font-semibold">CPF</span><input name="cpf" inputMode="numeric" autoComplete="off" className={inputClass} onChange={(event) => { event.currentTarget.value = formatCpf(event.currentTarget.value); }} aria-invalid={Boolean(errors.cpf)} />{errors.cpf && <span className="mt-1 block text-sm text-red-700">{errors.cpf}</span>}</label>
          <label><span className="text-sm font-semibold">Telefone (WhatsApp)</span><input name="phone" inputMode="tel" autoComplete="tel" className={inputClass} onChange={(event) => { event.currentTarget.value = formatPhone(event.currentTarget.value); }} aria-invalid={Boolean(errors.phone)} />{errors.phone && <span className="mt-1 block text-sm text-red-700">{errors.phone}</span>}</label>
          <label className="sm:col-span-2"><span className="text-sm font-semibold">Email</span><input name="email" type="email" autoComplete="email" className={inputClass} aria-invalid={Boolean(errors.email)} />{errors.email && <span className="mt-1 block text-sm text-red-700">{errors.email}</span>}</label>
          <label><span className="text-sm font-semibold">{event ? "Participantes" : "Quantidade de pessoas"}</span><select name="quantity" value={quantity} onChange={(event) => setQuantity(Number(event.target.value))} className={inputClass}>{options.map((value) => <option key={value} value={value}>{value}</option>)}</select>{event ? <span className="mt-1 block text-xs text-ink/45">Até {event.maxPerOrder} por pedido.</span> : null}{errors.quantity && <span className="mt-1 block text-sm text-red-700">{errors.quantity}</span>}</label>
          <label className="sm:col-span-2"><span className="text-sm font-semibold">Observações <span className="font-normal text-ink/40">(opcional)</span></span><textarea name="notes" rows={4} maxLength={500} className="mt-2 w-full resize-none rounded-2xl border border-ink/15 bg-white p-4 outline-none transition focus:border-lake focus:ring-2 focus:ring-lake/15" />{errors.notes && <span className="mt-1 block text-sm text-red-700">{errors.notes}</span>}</label>
        </div>
        {event && event.cancellationParagraphs.length ? (
          <section aria-labelledby="politica-cancelamento" className="mt-8 rounded-3xl border border-ink/10 bg-paper p-5 sm:p-6">
            <h2 id="politica-cancelamento" className="text-sm font-semibold uppercase tracking-[0.14em] text-forest">Política de cancelamento</h2>
            <div className="mt-3 space-y-3 text-sm leading-6 text-ink/70">
              {event.cancellationParagraphs.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
            </div>
          </section>
        ) : null}
        {couponField ? (
          <CouponField
            open={couponOpen}
            onToggle={() => setCouponOpen((value) => !value)}
            draft={couponDraft}
            onDraftChange={(value) => {
              setCouponDraft(value);
              setErrors(withoutCouponError);
              // Código editado depois de aplicado/recusado: a conferência anterior não vale mais.
              if (coupon.kind !== "IDLE" && normalizeCouponCode(value) !== (coupon.kind === "APPLIED" ? coupon.coupon.code : coupon.code)) { couponRequest.current += 1; setCoupon({ kind: "IDLE" }); }
            }}
            state={coupon}
            quantity={quantity}
            onApply={() => { setErrors(withoutCouponError); setMessage(""); void checkCoupon(couponDraft, quantity); }}
            onRemove={removeCoupon}
            submitError={errors.couponCode}
            disabled={pending}
            inputRef={couponInput}
          />
        ) : null}
        {(message || errors.form) && <p role="alert" className="mt-5 rounded-2xl bg-red-50 p-4 text-sm text-red-800">{message || errors.form}</p>}
        <Button type="submit" size="lg" className="mt-7 w-full" disabled={pending}>{pending ? (event ? "Bloqueando seus ingressos..." : "Bloqueando suas vagas...") : (event ? "Garantir meu ingresso" : "Reservar vaga")}</Button>
        <p className="mt-4 text-center text-xs leading-5 text-ink/40">A reserva só será confirmada após a aprovação do pagamento.</p>
      </form>
      <ReservationSummary session={{ ...session, remainingSpots: spots }} quantity={quantity} event={event} coupon={couponField ? freshPreview(coupon, quantity) : null} />
    </div>
  );
}
