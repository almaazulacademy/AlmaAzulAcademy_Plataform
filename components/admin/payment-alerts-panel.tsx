"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { ConfirmationDialog } from "@/components/admin/confirmation-dialog";
import { useToast } from "@/components/admin/toast-provider";
import { Button } from "@/components/ui/button";
import { formatAdminDateTime, formatCurrency } from "@/lib/admin/format";
import type { PaymentAlert } from "@/lib/admin/types";

const ALERTS: Record<string, { label: string; detail: string }> = {
  DUPLICATE_PAYMENT: { label: "Possível pagamento duplicado", detail: "Uma segunda transação foi aprovada para a mesma reserva. Confira em Suas vendas e estorne se for o caso." },
  PAID_CANCELLED: { label: "Pagamento em reserva cancelada", detail: "Há uma transação aprovada que não confirmou esta reserva. Realoque ou estorne." },
  PAID_NOT_CONFIRMED: { label: "Pago e não confirmado", detail: "A transação foi aprovada, mas a reserva não está confirmada. Verifique a vaga antes de responder ao cliente." },
  PAID_AND_MANUAL: { label: "Pago no link e confirmado à mão", detail: "A reserva foi confirmada manualmente e há uma transação aprovada. Confira se o cliente pagou duas vezes." },
  AMOUNT_MISMATCH: { label: "Valor menor que o da reserva", detail: "A transação não cobre o total. Nada foi confirmado." },
  UNRESOLVED: { label: "Sem resposta após 12 consultas", detail: "Recebemos a transação, mas a InfinitePay não a reconheceu. Confira em Suas vendas." },
};

/** Pagamentos que só uma pessoa pode decidir. Resolver registra a conferência; não mexe em reserva nem pagamento. */
export function PaymentAlertsPanel({ alerts, unavailable, canResolve }: { alerts: PaymentAlert[]; unavailable: boolean; canResolve: boolean }) {
  const router = useRouter();
  const { notify } = useToast();
  const [target, setTarget] = useState<PaymentAlert | null>(null);
  if (unavailable) {
    return (
      <section className="mt-8 rounded-3xl border border-amber-300 bg-amber-50 p-5" role="alert" aria-label="Alertas de pagamento">
        <h2 className="text-sm font-semibold text-amber-950">Não foi possível ler os alertas de pagamento</h2>
        <p className="mt-1 text-sm leading-6 text-amber-900/80">Isto não significa que não há alertas. Recarregue a página; se continuar, confira em Suas vendas no app da InfinitePay.</p>
      </section>
    );
  }
  if (!alerts.length) return null;

  const resolve = async (note: string) => {
    const response = await fetch(`/api/admin/payments/alerts/${target?.id}/resolve`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ note }) });
    const payload = (await response.json().catch(() => ({}))) as { message?: string };
    if (!response.ok) throw new Error(payload.message ?? "Não foi possível registrar.");
    setTarget(null);
    notify({ title: "Conferência registrada", description: payload.message });
    router.refresh();
  };

  return (
    <section className="mt-8 rounded-3xl border border-red-200 bg-red-50/50 p-5 sm:p-6" aria-label="Alertas de pagamento">
      <h2 className="text-lg font-semibold tracking-[-0.02em] text-ink">Alertas de pagamento ({alerts.length})</h2>
      <p className="mt-1 text-sm text-ink/55">Conferência manual no app da InfinitePay. Nenhum some sozinho.</p>
      <ul className="mt-5 space-y-3">
        {alerts.map((item) => (
          <li key={item.id} className="rounded-2xl border border-red-200 bg-white p-5">
            <div className="flex flex-col items-start gap-4 sm:flex-row sm:justify-between">
              <div className="min-w-0 sm:flex-1">
                <Link href={`/admin/reservas/${item.reservationId}`} className="font-mono text-sm font-semibold text-ink underline-offset-4 hover:underline">{item.publicCode}</Link>
                <p className="mt-1 text-sm font-semibold text-red-800">{ALERTS[item.alert]?.label ?? item.alert}</p>
                <p className="mt-1 text-sm leading-6 text-ink/60">{ALERTS[item.alert]?.detail}</p>
                <p className="mt-2 break-words text-xs text-ink/50">{item.experienceTitle} · {formatAdminDateTime(item.startsAt)} · reserva {formatCurrency(item.totalCents)}{item.chargedCents !== null ? ` · cobrado ${formatCurrency(item.chargedCents)}` : ""}</p>
                <p className="mt-1 break-all font-mono text-[11px] text-ink/45">Transação {item.transactionId}</p>
              </div>
              {canResolve ? <Button type="button" size="sm" variant="outline" onClick={() => setTarget(item)}>Registrar conferência</Button> : null}
            </div>
          </li>
        ))}
      </ul>
      <ConfirmationDialog open={Boolean(target)} title="Registrar conferência?" description={`O alerta da reserva ${target?.publicCode ?? ""} sai da lista e a anotação fica na auditoria. A reserva e o pagamento não mudam.`} confirmLabel="Registrar" tone="neutral" requireReason onClose={() => setTarget(null)} onConfirm={resolve} />
    </section>
  );
}
