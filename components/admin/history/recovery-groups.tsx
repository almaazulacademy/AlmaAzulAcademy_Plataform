import { recoveryHref, type RecoveryFilters, type RecoveryGroup } from "@/lib/admin/session-history-recovery";
import { cn } from "@/lib/utils";

export const RECOVERY_GROUP_TEXT: Record<RecoveryGroup, { label: string; description: string }> = {
  ONE: { label: "Um instrutor", description: "Um único instrutor registrou check-ins. Ele aparece como sugestão, mas pode não ter sido o único: confira e acrescente outros se precisar." },
  MANY: { label: "Vários instrutores", description: "Mais de um instrutor registrou check-ins. Não há sugestão marcada: escolha quem participou." },
  ADMIN_ONLY: { label: "Só administrador", description: "O check-in foi feito só por administrador. O nome aparece como informação auxiliar, não como sugestão: escolha quem foi o instrutor." },
  NO_EVIDENCE: { label: "Sem evidência", description: "Nenhum check-in indica o instrutor. Ficam para a próxima etapa, com a planilha de controle de aulas." },
  LINKED: { label: "Já com instrutor", description: "Não entram em lote: os vínculos existentes nunca são alterados aqui. Uma mudança é feita na página da experiência." },
};

/** Um grupo por vez, com a contagem de todo o recorte. */
export function RecoveryGroups({ filters, counts }: { filters: RecoveryFilters; counts: Record<RecoveryGroup, number> }) {
  return (
    <nav className="mt-6" aria-label="Evidência de instrutor">
      <ul className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        {(Object.keys(RECOVERY_GROUP_TEXT) as RecoveryGroup[]).map((group) => {
          const active = group === filters.group;
          return (
            <li key={group}>
              <a
                href={recoveryHref(filters, { group })}
                aria-current={active ? "page" : undefined}
                className={cn("flex h-full flex-col justify-between gap-2 rounded-3xl border p-4 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lake", active ? "border-ink bg-ink text-white" : "border-ink/10 bg-white text-ink hover:border-ink/30")}
              >
                <span className={cn("text-sm font-medium", active ? "text-white/80" : "text-ink/60")}>{RECOVERY_GROUP_TEXT[group].label}</span>
                <span className="text-2xl font-semibold tracking-tight">{counts[group].toLocaleString("pt-BR")}</span>
              </a>
            </li>
          );
        })}
      </ul>
      <p className="mt-4 max-w-3xl text-sm leading-6 text-ink/60">{RECOVERY_GROUP_TEXT[filters.group].description}</p>
    </nav>
  );
}
