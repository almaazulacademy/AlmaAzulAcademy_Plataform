import Link from "next/link";

import { formatAdminDateTime, formatCurrency } from "@/lib/admin/format";
import { PAYMENT_ORIGIN_LABELS, type CashSummary } from "@/lib/admin/refunds";

const STATUS: Record<string, string> = { CANCELLED: "cancelada", EXPIRED: "expirada", PRE_RESERVED: "pré-reserva", CONFIRMED: "confirmada", AWAITING_RESCHEDULE: "aguardando reagendamento" };

/**
 * Caixa pelos pagamentos, não pelas reservas: o que entrou na InfinitePay (cada
 * transação uma vez), o que foi estornado e registrado, e o líquido. "Receita
 * confirmada", acima, continua sendo o valor das reservas confirmadas.
 *
 * "Sem destino" é dinheiro que não sustenta uma reserva confirmada e ainda não tem
 * estorno registrado: o lugar onde um estorno feito no app e não registrado aparece.
 */
export function CashSummaryPanel({ summary }: { summary: CashSummary | null | undefined }) {
  if (summary === undefined) return null;
  if (!summary) {
    return (
      <section className="mt-8 rounded-3xl border border-amber-300 bg-amber-50 p-5" role="alert" aria-label="Caixa e estornos">
        <h2 className="text-sm font-semibold text-amber-950">Não foi possível ler o caixa e os estornos</h2>
        <p className="mt-1 text-sm leading-6 text-amber-900/80">Isto não significa que não há estornos. Confira em Suas vendas no app da InfinitePay.</p>
      </section>
    );
  }
  const cards = [
    { label: "Recebido bruto", value: summary.grossCents, note: `${formatCurrency(summary.monthGrossCents)} neste mês` },
    { label: "Estornos registrados", value: summary.refundedCents, note: `${formatCurrency(summary.monthRefundedCents)} neste mês` },
    { label: "Recebido líquido", value: summary.netCents, note: "Bruto menos estornos registrados" },
    { label: "Sem destino e sem estorno", value: summary.looseCents, note: `${summary.looseCount} transação(ões) para conferir` },
  ];
  return (
    <section className="mt-8 rounded-3xl border border-ink/10 bg-white p-5 sm:p-6" aria-label="Caixa e estornos">
      <h2 className="text-lg font-semibold tracking-[-0.02em] text-ink">Caixa e estornos</h2>
      <p className="mt-1 text-sm text-ink/55">Pelos pagamentos recebidos. A InfinitePay não informa estornos ao site: só conta o que foi registrado na reserva.</p>
      {summary.manualOnlyCount ? <p className="mt-1 text-sm text-ink/55">{summary.manualOnlyCount} reserva(s) confirmada(s) pelo painel sem pagamento online registrado ficam fora destes valores.</p> : null}
      <div className="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {cards.map((card) => (
          <article key={card.label} className="rounded-2xl bg-paper p-4">
            <p className="text-xs font-semibold uppercase tracking-[0.12em] text-ink/50">{card.label}</p>
            <p className="mt-2 text-2xl font-semibold tracking-[-0.03em]">{formatCurrency(card.value)}</p>
            <p className="mt-1 text-xs text-ink/50">{card.note}</p>
          </article>
        ))}
      </div>
      {summary.confirmedFullyRefunded.length ? (
        <div className="mt-5 rounded-2xl border border-red-200 bg-red-50/50 p-4" role="alert">
          <p className="text-sm font-semibold text-red-800">Reserva confirmada com tudo estornado ({summary.confirmedFullyRefunded.length})</p>
          <p className="mt-1 text-sm text-ink/60">A vaga continua ocupada. Cancele a reserva se o cliente não vai participar.</p>
          <p className="mt-2 flex flex-wrap gap-3 text-sm">
            {summary.confirmedFullyRefunded.map((item) => <Link key={item.reservationId} href={`/admin/reservas/${item.reservationId}`} className="font-mono font-semibold underline-offset-4 hover:underline">{item.publicCode}</Link>)}
          </p>
        </div>
      ) : null}
      {summary.loose.length ? (
        <details className="mt-5">
          <summary className="cursor-pointer text-sm font-semibold text-ink">Pagamentos sem destino e sem estorno registrado (mais recentes)</summary>
          <p className="mt-2 text-sm text-ink/55">Confira cada um em Suas vendas. Se já foi estornado, registre o estorno na reserva; se não, realoque ou estorne.</p>
          <ul className="mt-3 space-y-2">
            {summary.loose.map((item) => (
              <li key={`${item.reservationId}-${item.transactionId}`} className="rounded-2xl bg-paper p-3 text-sm">
                <Link href={`/admin/reservas/${item.reservationId}`} className="font-mono font-semibold underline-offset-4 hover:underline">{item.publicCode}</Link>
                {" · "}{formatCurrency(item.amountCents - item.refundedCents)} · {PAYMENT_ORIGIN_LABELS[item.origin] ?? item.origin} · reserva {STATUS[item.status] ?? item.status} · {formatAdminDateTime(item.firstSeenAt)}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
