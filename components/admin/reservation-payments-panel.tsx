"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { ConfirmationDialog } from "@/components/admin/confirmation-dialog";
import { useToast } from "@/components/admin/toast-provider";
import { Button } from "@/components/ui/button";
import { formatAdminDateTime, formatCurrency } from "@/lib/admin/format";
import { PAYMENT_ORIGIN_LABELS, parseReaisToCents, type RefundEntry, type ReservationPayments } from "@/lib/admin/refunds";

const inputClass = "mt-1 w-full rounded-2xl border border-ink/15 bg-white px-4 py-2.5 text-sm outline-none focus:border-lake";
const labelClass = "text-xs font-semibold uppercase tracking-[0.12em] text-ink/50";

/** "2026-12-03T14:22" digitado no horário de Brasília → ISO com o fuso explícito (sem horário de verão desde 2019). */
function brasiliaToIso(local: string) {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local) ? `${local}:00-03:00` : "";
}

const STATE_LABEL = { NONE: "Sem estorno registrado", PARTIAL: "Estorno parcial registrado", FULL: "Tudo o que entrou foi estornado" } as const;

/**
 * Pagamentos e estornos da reserva. Mostra cada transação que trouxe dinheiro, uma
 * vez só, e o histórico completo de estornos (inclusive anulados). Registrar não
 * estorna nada: o estorno é feito no app da InfinitePay e conferido no extrato.
 */
export function ReservationPaymentsPanel({ reservationId, data, canRecord }: { reservationId: string; data: ReservationPayments | null | undefined; canRecord: boolean }) {
  const router = useRouter();
  const { notify } = useToast();
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [voidTarget, setVoidTarget] = useState<RefundEntry | null>(null);
  const [voidKey, setVoidKey] = useState("");
  const [form, setForm] = useState({ transactionId: "", amount: "", confirmAmount: "", refundedAt: "", evidence: "", reason: "", checked: false });

  if (data === undefined) return null;
  if (!data) {
    return (
      <section className="mt-6 rounded-3xl border border-amber-300 bg-amber-50 p-5" role="alert">
        <h2 className="text-sm font-semibold text-amber-950">Não foi possível ler pagamentos e estornos</h2>
        <p className="mt-1 text-sm leading-6 text-amber-900/80">Isto não significa que não há estornos. Confira em Suas vendas no app da InfinitePay.</p>
      </section>
    );
  }

  const refundable = data.payments.filter((item) => item.refundedCents < item.amountCents);
  const set = (field: keyof typeof form) => (event: { target: { value: string; checked?: boolean; type?: string } }) =>
    setForm((current) => ({ ...current, [field]: event.target.type === "checkbox" ? Boolean(event.target.checked) : event.target.value }));

  const start = () => {
    setForm({ transactionId: refundable[0]?.transactionId ?? "", amount: "", confirmAmount: "", refundedAt: "", evidence: "", reason: "", checked: false });
    setKey(crypto.randomUUID());
    setError("");
    setOpen(true);
  };

  const submit = async () => {
    setError("");
    const amountCents = parseReaisToCents(form.amount);
    const confirmAmountCents = parseReaisToCents(form.confirmAmount);
    if (!amountCents) return setError("Informe o valor estornado, por exemplo 70,00.");
    if (amountCents !== confirmAmountCents) return setError("Digite o mesmo valor nos dois campos.");
    if (!form.checked) return setError("Confirme que conferiu o estorno no extrato ou no comprovante da InfinitePay.");
    setBusy(true);
    try {
      const response = await fetch(`/api/admin/reservations/${reservationId}/refunds`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          transactionId: form.transactionId, amountCents, confirmAmountCents, refundedAt: brasiliaToIso(form.refundedAt),
          evidence: form.evidence, reason: form.reason, idempotencyKey: key,
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as { message?: string };
      // A mesma chave é reaproveitada se a resposta se perder: o banco não duplica.
      if (!response.ok) return setError(payload.message ?? "Não foi possível registrar.");
      setOpen(false);
      notify({ title: "Estorno registrado", description: payload.message });
      router.refresh();
    } catch {
      setError("A conexão falhou. Tente de novo: o mesmo envio não é duplicado.");
    } finally {
      setBusy(false);
    }
  };

  const voidRefund = async (reason: string) => {
    const response = await fetch(`/api/admin/reservations/${reservationId}/refunds/${voidTarget?.id}/void`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason, idempotencyKey: voidKey }),
    });
    const payload = (await response.json().catch(() => ({}))) as { message?: string };
    if (!response.ok) throw new Error(payload.message ?? "Não foi possível anular.");
    setVoidTarget(null);
    notify({ title: "Registro anulado", description: payload.message });
    router.refresh();
  };

  return (
    <section className="mt-6 rounded-3xl border border-ink/10 bg-white p-6" aria-label="Pagamentos e estornos">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-sm font-semibold">Pagamentos e estornos</h2>
          <p className="mt-1 text-sm text-ink/50">{STATE_LABEL[data.refundState]}. A InfinitePay não informa estornos ao site: só aparece aqui o que foi registrado.</p>
        </div>
        {canRecord && refundable.length && !open ? <Button type="button" size="sm" variant="outline" onClick={start}>Registrar estorno</Button> : null}
      </div>

      {data.payments.length ? (
        <ul className="mt-5 space-y-2">
          {data.payments.map((item) => (
            <li key={item.transactionId} className="rounded-2xl bg-paper p-4 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-semibold">{formatCurrency(item.amountCents)} · {PAYMENT_ORIGIN_LABELS[item.origin] ?? item.origin}</span>
                <span className={item.refundedCents >= item.amountCents ? "text-red-700" : item.refundedCents ? "text-amber-800" : "text-ink/50"}>
                  {item.refundedCents ? `Estornado ${formatCurrency(item.refundedCents)}` : "Sem estorno registrado"}
                </span>
              </div>
              <p className="mt-1 break-all font-mono text-[11px] text-ink/45">Transação {item.transactionId} · {formatAdminDateTime(item.firstSeenAt)}</p>
            </li>
          ))}
        </ul>
      ) : <p className="mt-5 text-sm text-ink/50">Nenhum pagamento registrado nesta reserva.</p>}

      {data.refunds.length ? (
        <div className="mt-6">
          <h3 className={labelClass}>Histórico de estornos</h3>
          <ul className="mt-2 space-y-2">
            {data.refunds.map((entry) => (
              <li key={entry.id} className={`rounded-2xl border p-4 text-sm ${entry.kind === "VOID" ? "border-ink/10 bg-paper/60" : entry.voided ? "border-ink/10 opacity-60" : "border-red-200 bg-red-50/40"}`}>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="font-semibold">
                    {entry.kind === "VOID" ? `Anulação de registro (${formatCurrency(entry.amountCents)})` : `Estorno de ${formatCurrency(entry.amountCents)}${entry.voided ? " — anulado" : ""}`}
                  </span>
                  {canRecord && entry.kind === "REFUND" && !entry.voided ? (
                    <Button type="button" size="sm" variant="ghost" onClick={() => { setVoidKey(crypto.randomUUID()); setVoidTarget(entry); }}>Anular registro</Button>
                  ) : null}
                </div>
                {entry.refundedAt ? <p className="mt-1 text-ink/60">Estornado em {formatAdminDateTime(entry.refundedAt)} · comprovante: {entry.evidence}</p> : null}
                <p className="mt-1 text-ink/60">Motivo: {entry.reason}</p>
                <p className="mt-1 break-all font-mono text-[11px] text-ink/45">Transação {entry.transactionId} · registrado em {formatAdminDateTime(entry.recordedAt)}</p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {open ? (
        <form className="mt-6 grid gap-4 rounded-2xl border border-ink/10 p-5 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <p className="text-sm leading-6 text-ink/60 sm:col-span-2">Faça o estorno no app da InfinitePay antes. Aqui você só registra o que conferiu no extrato ou no comprovante.</p>
          <label className="sm:col-span-2"><span className={labelClass}>Transação</span>
            <select className={inputClass} value={form.transactionId} onChange={set("transactionId")} required>
              {refundable.map((item) => <option key={item.transactionId} value={item.transactionId}>{formatCurrency(item.amountCents - item.refundedCents)} disponível · {item.transactionId}</option>)}
            </select>
          </label>
          <label><span className={labelClass}>Valor estornado (R$)</span><input className={inputClass} inputMode="decimal" value={form.amount} onChange={set("amount")} placeholder="70,00" required /></label>
          <label><span className={labelClass}>Digite o valor de novo</span><input className={inputClass} inputMode="decimal" value={form.confirmAmount} onChange={set("confirmAmount")} placeholder="70,00" required /></label>
          <label><span className={labelClass}>Data e hora do estorno (Brasília)</span><input className={inputClass} type="datetime-local" value={form.refundedAt} onChange={set("refundedAt")} required /></label>
          <label><span className={labelClass}>Comprovante ou linha do extrato</span><input className={inputClass} value={form.evidence} onChange={set("evidence")} maxLength={300} placeholder="Suas vendas: estorno R$ 70,00 em 03/12 14:22" required /></label>
          <label className="sm:col-span-2"><span className={labelClass}>Motivo</span><input className={inputClass} value={form.reason} onChange={set("reason")} maxLength={500} placeholder="Pago depois do início; cliente preferiu o reembolso" required /></label>
          <label className="flex items-start gap-3 text-sm leading-6 text-ink/70 sm:col-span-2">
            <input type="checkbox" className="mt-1.5" checked={form.checked} onChange={set("checked")} />
            Conferi este estorno no extrato ou no comprovante da InfinitePay. Não incluí e-mail, CPF ou telefone do cliente.
          </label>
          {error ? <p role="alert" className="text-sm font-medium text-red-700 sm:col-span-2">{error}</p> : null}
          <div className="flex gap-3 sm:col-span-2">
            <Button type="submit" size="sm" disabled={busy}>{busy ? "Registrando…" : "Registrar estorno"}</Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>Cancelar</Button>
          </div>
        </form>
      ) : null}

      <ConfirmationDialog
        open={Boolean(voidTarget)}
        title="Anular este registro de estorno?"
        description={`O registro de ${voidTarget ? formatCurrency(voidTarget.amountCents) : ""} continua no histórico, marcado como anulado. Use só se ele foi registrado por engano; não desfaz nada na InfinitePay.`}
        confirmLabel="Anular registro"
        tone="danger"
        requireReason
        onClose={() => setVoidTarget(null)}
        onConfirm={voidRefund}
      />
    </section>
  );
}
