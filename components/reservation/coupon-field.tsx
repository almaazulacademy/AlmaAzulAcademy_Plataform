"use client";

import { CheckCircle2, ChevronDown, LoaderCircle, TicketPercent } from "lucide-react";
import type { KeyboardEvent, RefObject } from "react";

import { Button } from "@/components/ui/button";
import { couponBreakdownLines, type CouponFieldState } from "@/lib/coupons/form-state";
import { COUPON_CODE_MAX_LENGTH } from "@/lib/coupons/rules";

type CouponFieldProps = {
  open: boolean;
  onToggle: () => void;
  draft: string;
  onDraftChange: (value: string) => void;
  state: CouponFieldState;
  quantity: number;
  onApply: () => void;
  onRemove: () => void;
  /** Mensagem do envio (código não aplicado, recusado ou em conferência). */
  submitError?: string;
  disabled?: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
};

/**
 * "Tem um cupom de desconto?" — só aparece com `COUPONS_CHECKOUT_ENABLED`
 * (decidido no servidor). O desconto mostrado é sempre o que o servidor
 * conferiu para a quantidade atual; o checkout confere de novo antes do link.
 */
export function CouponField({ open, onToggle, draft, onDraftChange, state, quantity, onApply, onRemove, submitError, disabled, inputRef }: CouponFieldProps) {
  const checking = state.kind === "CHECKING";
  const applied = state.kind === "APPLIED" && state.coupon.quantity === quantity ? state.coupon : null;
  const problem = state.kind === "REJECTED" || state.kind === "ERROR" ? state.message : null;
  const message = problem ?? (submitError && !applied ? submitError : null);
  const lines = applied ? couponBreakdownLines(applied) : null;

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // Enter no campo aplica o cupom; nunca envia a reserva.
    if (event.key === "Enter") { event.preventDefault(); if (!checking && draft.trim()) onApply(); }
  }

  return (
    <section aria-labelledby="cupom-titulo" className="mt-8 rounded-3xl border border-ink/10 bg-paper p-5 sm:p-6">
      <h2 id="cupom-titulo" className="m-0">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          aria-controls="cupom-conteudo"
          className="flex w-full items-center justify-between gap-3 rounded-xl text-left text-sm font-semibold text-forest outline-none focus-visible:ring-2 focus-visible:ring-lake"
        >
          <span className="flex items-center gap-2.5"><TicketPercent aria-hidden="true" className="size-4 shrink-0" />Tem um cupom de desconto?</span>
          <ChevronDown aria-hidden="true" className={`size-4 shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
      </h2>

      <div id="cupom-conteudo" hidden={!open}>
        {applied && lines ? (
          <div className="mt-4 rounded-2xl border border-forest/20 bg-white p-4 sm:p-5">
            <p className="flex items-center gap-2 text-sm font-semibold text-forest">
              <CheckCircle2 aria-hidden="true" className="size-4 shrink-0" />
              Desconto aplicado · cupom {applied.code}
            </p>
            <dl className="mt-4 space-y-2 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-ink/60"><dt>Valor original</dt><dd>{lines.subtotal}</dd></div>
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-forest"><dt>{lines.discountLabel}</dt><dd>{lines.discount}</dd></div>
              <div className="flex items-baseline justify-between gap-4 border-t border-ink/10 pt-3 text-ink"><dt className="font-semibold">Total</dt><dd className="text-xl font-semibold">{lines.total}</dd></div>
            </dl>
            <p className="mt-3 text-xs leading-5 text-ink/45">O valor é conferido de novo ao reservar. O link de pagamento sai com o total confirmado.</p>
            <button type="button" onClick={onRemove} disabled={disabled} className="mt-3 text-sm font-semibold text-forest underline-offset-4 hover:underline disabled:opacity-50">Remover cupom</button>
          </div>
        ) : (
          <div className="mt-4">
            <label htmlFor="cupom-codigo" className="text-sm font-semibold">Código do cupom</label>
            <div className="mt-2 flex flex-col gap-3 sm:flex-row">
              <input
                id="cupom-codigo"
                ref={inputRef}
                name="couponCode"
                value={draft}
                onChange={(event) => onDraftChange(event.target.value)}
                onKeyDown={onKeyDown}
                disabled={disabled}
                maxLength={COUPON_CODE_MAX_LENGTH}
                autoComplete="off"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="done"
                aria-invalid={Boolean(message)}
                aria-describedby={message ? "cupom-mensagem" : undefined}
                className="h-12 w-full rounded-2xl border border-ink/15 bg-white px-4 uppercase outline-none transition placeholder:normal-case focus:border-lake focus:ring-2 focus:ring-lake/15 aria-[invalid=true]:border-red-700"
                placeholder="Ex.: ALMA10"
              />
              <Button type="button" variant="outline" onClick={onApply} disabled={disabled || checking || !draft.trim()} className="h-12 shrink-0 sm:w-32" aria-busy={checking}>
                {checking ? <><LoaderCircle aria-hidden="true" className="size-4 animate-spin" />Conferindo</> : "Aplicar"}
              </Button>
            </div>
            {message ? <p id="cupom-mensagem" role="alert" className="mt-3 text-sm text-red-700">{message}</p> : null}
            {state.kind === "REJECTED" || state.kind === "ERROR" ? (
              <button type="button" onClick={onRemove} disabled={disabled} className="mt-3 block text-left text-sm font-semibold text-forest underline-offset-4 hover:underline disabled:opacity-50">Remover cupom e reservar sem desconto</button>
            ) : null}
          </div>
        )}
        {/* Sempre no DOM: leitores de tela anunciam conferência, desconto e recusa. */}
        <div aria-live="polite" role="status" className="sr-only">
          {checking ? "Conferindo o cupom." : applied && lines ? `Desconto aplicado. Cupom de ${applied.percentOff}%. Total: ${lines.total}.` : ""}
        </div>
      </div>
    </section>
  );
}
