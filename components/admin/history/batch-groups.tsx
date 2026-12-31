import { batchHref, type BatchFilters, type BatchGroup } from "@/lib/admin/session-history-batch";
import { cn } from "@/lib/utils";

export const BATCH_GROUP_TEXT: Record<BatchGroup, { label: string; description: string }> = {
  WITH_PRESENCE: { label: "Com presença", description: "Há participantes com presença registrada. O lote sugere \"Realizada\"; quem não tem registro fica como \"sem informação\"." },
  WITHOUT_BOOKINGS: { label: "Sem reservas confirmadas", description: "O lote sugere \"Não realizada\". Quando alguma reserva saiu da turma, você escolhe o motivo." },
  WITHOUT_PRESENCE: { label: "Reservas sem presença", description: "Falta de check-in não significa que ninguém foi. Não há sugestão nem lote: cada experiência é validada na página dela." },
  VALIDATED: { label: "Já validadas", description: "Não entram em lote. Uma mudança é feita na página da experiência, com motivo." },
};

/** Filtro de situação: um grupo por vez, com a contagem de todo o recorte. */
export function BatchGroups({ filters, counts }: { filters: BatchFilters; counts: Record<BatchGroup, number> }) {
  return (
    <nav className="mt-6" aria-label="Situação das experiências">
      <ul className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {(Object.keys(BATCH_GROUP_TEXT) as BatchGroup[]).map((group) => {
          const active = group === filters.group;
          return (
            <li key={group}>
              <a
                href={batchHref(filters, { group })}
                aria-current={active ? "page" : undefined}
                className={cn("flex h-full flex-col justify-between gap-2 rounded-3xl border p-4 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lake", active ? "border-ink bg-ink text-white" : "border-ink/10 bg-white text-ink hover:border-ink/30")}
              >
                <span className={cn("text-sm font-medium", active ? "text-white/80" : "text-ink/60")}>{BATCH_GROUP_TEXT[group].label}</span>
                <span className="text-2xl font-semibold tracking-tight">{counts[group].toLocaleString("pt-BR")}</span>
              </a>
            </li>
          );
        })}
      </ul>
      <p className="mt-4 max-w-3xl text-sm leading-6 text-ink/60">{BATCH_GROUP_TEXT[filters.group].description}</p>
    </nav>
  );
}
