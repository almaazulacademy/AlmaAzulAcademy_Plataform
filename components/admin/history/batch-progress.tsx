import type { ReactNode } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";

import { cn } from "@/lib/utils";

export type BatchStage = "checking" | "saving" | "verifying";
const STAGES: [BatchStage, string][] = [
  ["checking", "Conferindo os dados atuais"],
  ["saving", "Gravando o lote"],
  ["verifying", "Relendo o resultado"],
];

/** Etapas de um lote tudo ou nada: não há contagem por turma, porque não existe lote pela metade. */
export function BatchProgress({ title, stage, children }: { title: string; stage: BatchStage; children: ReactNode }) {
  const current = STAGES.findIndex(([item]) => item === stage);
  return (
    <section className="mt-6 rounded-3xl border border-ink/10 bg-white p-6 sm:p-8" data-batch-phase="running">
      {children}
      <h2 className="text-lg font-semibold text-ink">{title}</h2>
      <p className="mt-1 text-sm text-ink/55">Não feche esta página. O lote é gravado inteiro ou não é gravado.</p>
      <div className="mt-5 h-2 overflow-hidden rounded-full bg-mist" role="progressbar" aria-label="Progresso do lote" aria-valuemin={0} aria-valuemax={STAGES.length} aria-valuenow={current} aria-valuetext={STAGES[current][1]}>
        <div className="h-full rounded-full bg-lake transition-all duration-500" style={{ width: `${((current + 0.5) / STAGES.length) * 100}%` }} />
      </div>
      <ol className="mt-5 space-y-3 text-sm" aria-live="polite">
        {STAGES.map(([item, label], index) => (
          <li key={item} className={cn("flex items-center gap-2", index > current ? "text-ink/40" : "text-ink", index === current && "font-semibold")} aria-current={index === current ? "step" : undefined}>
            {index < current ? <CheckCircle2 className="size-4 text-emerald-700" aria-hidden /> : index === current ? <Loader2 className="size-4 animate-spin text-lake" aria-hidden /> : <span className="size-4 rounded-full border border-ink/20" aria-hidden />}
            {label}
          </li>
        ))}
      </ol>
    </section>
  );
}
