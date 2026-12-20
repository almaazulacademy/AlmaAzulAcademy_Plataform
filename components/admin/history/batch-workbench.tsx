"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, CheckCircle2, ChevronRight, CircleAlert, ClipboardCheck, Clock3, Loader2, MapPin, X } from "lucide-react";

import { fieldErrorClass } from "@/components/admin/form-styles";
import { Button, buttonVariants } from "@/components/ui/button";
import { NOT_HELD_REASON_LABELS, formatHistoryDuration, type HistoryRow } from "@/lib/admin/session-history";
import {
  BATCH_BLOCK_TEXT,
  batchSavedState,
  type BatchApplyItem,
  type BatchGroup,
  type BatchPreviewItem,
  type BatchProblem,
} from "@/lib/admin/session-history-batch";
import { NOT_HELD_REASONS, historyDetailHref, sendHistoryMutation, type NotHeldReason } from "@/lib/admin/session-history-detail";
import { formatSessionDate, formatSessionTime } from "@/lib/sessions/date-time";
import { cn } from "@/lib/utils";

const PREVIEW_URL = "/api/admin/session-history/batch/preview";
const APPLY_URL = "/api/admin/session-history/batch/apply";

type Stage = "checking" | "saving" | "verifying";
const STAGES: [Stage, string][] = [
  ["checking", "Conferindo os dados atuais"],
  ["saving", "Gravando o lote"],
  ["verifying", "Relendo o resultado"],
];

type Phase =
  | { kind: "select" }
  | { kind: "review" }
  | { kind: "running"; stage: Stage }
  | { kind: "done"; items: BatchApplyItem[]; batchId: string | null; verified: boolean };

const people = (n: number) => `${n.toLocaleString("pt-BR")} ${n === 1 ? "participante" : "participantes"}`;
const experiences = (n: number) => `${n.toLocaleString("pt-BR")} ${n === 1 ? "experiência" : "experiências"}`;
const outcomeLabel = (outcome: "HELD" | "NOT_HELD" | null) => (outcome === "HELD" ? "Realizada" : "Não realizada");

async function fetchPreview(sessionIds: string[]): Promise<{ ok: true; items: BatchPreviewItem[] } | { ok: false; message: string }> {
  const result = await sendHistoryMutation(PREVIEW_URL, "POST", { sessionIds }, "items");
  if (result.kind === "ok" && Array.isArray(result.body.items)) return { ok: true, items: result.body.items as BatchPreviewItem[] };
  const message = result.kind === "refused" && typeof result.body.message === "string" ? result.body.message : "Não foi possível conferir as experiências agora. Tente novamente em instantes.";
  return { ok: false, message };
}

/**
 * Escolha → conferência → gravação → resumo. Nada começa marcado e nada é
 * gravado sem a confirmação. O lote é tudo ou nada: o progresso mostra as etapas
 * da operação, não uma contagem por turma, porque não existe lote pela metade.
 */
export function BatchWorkbench({ rows, group, limit, returnPath }: { rows: HistoryRow[]; group: BatchGroup; limit: number; returnPath: string }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<BatchPreviewItem[]>([]);
  const [reasons, setReasons] = useState<Record<string, NotHeldReason | "">>({});
  const [problems, setProblems] = useState<BatchProblem[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "select" });
  const top = useRef<HTMLDivElement>(null);
  const byId = new Map(rows.map((row) => [row.sessionId, row]));
  const selectable = group === "WITH_PRESENCE" || group === "WITHOUT_BOOKINGS";
  const running = phase.kind === "running";

  // Voltar do detalhe pode devolver esta página congelada: relê tudo, para não mostrar como pendente o que já foi validado.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) window.location.reload(); };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  useEffect(() => {
    if (!running) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [running]);

  const goTo = (next: Phase) => {
    setPhase(next);
    requestAnimationFrame(() => {
      top.current?.focus({ preventScroll: true });
      top.current?.scrollIntoView({ block: "start" });
    });
  };

  const showPreview = (items: BatchPreviewItem[]) => {
    setPreview(items);
    // Mantém o motivo já escolhido; senão, o sugerido (vazio quando o ADMIN precisa decidir).
    setReasons((current) => Object.fromEntries(items.map((item) => [item.sessionId, current[item.sessionId] || item.suggestedReason || ""])));
    setConfirmed(false);
  };

  const review = async () => {
    setLoading(true);
    setError("");
    setProblems([]);
    const result = await fetchPreview(selected);
    setLoading(false);
    if (!result.ok) return setError(result.message);
    showPreview(result.items);
    goTo({ kind: "review" });
  };

  const toggle = (id: string) => setSelected((current) => (current.includes(id) ? current.filter((item) => item !== id) : current.length < limit ? [...current, id] : current));

  const removeFromBatch = (id: string) => {
    setSelected((current) => current.filter((item) => item !== id));
    setPreview((current) => current.filter((item) => item.sessionId !== id));
    setProblems((current) => current.filter((item) => item.sessionId !== id));
    setConfirmed(false);
    if (preview.length <= 1) goTo({ kind: "select" });
  };

  const ready = preview.filter((item) => item.block === null && item.outcome !== null);
  const missingReason = ready.filter((item) => item.outcome === "NOT_HELD" && !reasons[item.sessionId]);
  const withWarnings = ready.filter((item) => item.warnings.length > 0).length;

  const submit = async () => {
    if (!confirmed || ready.length === 0 || missingReason.length > 0) return;
    const items: BatchApplyItem[] = ready.map((item) => ({
      sessionId: item.sessionId,
      outcome: item.outcome!,
      notHeldReason: item.outcome === "NOT_HELD" ? reasons[item.sessionId] as NotHeldReason : null,
      expectedFingerprint: item.fingerprint!,
    }));
    const ids = items.map((item) => item.sessionId);
    setError("");
    setProblems([]);
    goTo({ kind: "running", stage: "checking" });
    const before = await fetchPreview(ids);
    if (!before.ok) {
      setError(`${before.message} Nada foi gravado.`);
      return goTo({ kind: "review" });
    }
    const changed = before.items.filter((item, index) => item.block !== null || item.fingerprint !== items[index].expectedFingerprint);
    if (changed.length > 0) {
      setError("Nada foi gravado: os dados mudaram desde a conferência. Veja os números atualizados e confirme de novo.");
      setProblems(changed.map((item) => ({ sessionId: item.sessionId, message: item.block ? BATCH_BLOCK_TEXT[item.block] : "Os dados mudaram desde a conferência." })));
      showPreview(before.items);
      return goTo({ kind: "review" });
    }

    setPhase({ kind: "running", stage: "saving" });
    const result = await sendHistoryMutation(APPLY_URL, "POST", { confirmed: true, items }, "batchId");
    setPhase({ kind: "running", stage: "verifying" });
    const after = await fetchPreview(ids);

    if (result.kind === "refused") {
      setError(typeof result.body.message === "string" ? result.body.message : "Nada foi gravado.");
      setProblems(Array.isArray(result.body.problems) ? result.body.problems as BatchProblem[] : []);
      if (after.ok) showPreview(after.items);
      setConfirmed(false);
      return goTo({ kind: "review" });
    }
    const state = after.ok ? batchSavedState(items, after.items) : null;
    if (result.kind === "ok") return goTo({ kind: "done", items, batchId: String(result.body.batchId), verified: state === "ALL" });
    // Resposta perdida: só a releitura diz o que aconteceu. Nunca repete sozinho.
    if (state === "ALL") return goTo({ kind: "done", items, batchId: null, verified: true });
    if (after.ok) showPreview(after.items);
    setConfirmed(false);
    setError(state === "NONE"
      ? "A resposta se perdeu, mas a releitura mostra que nada foi gravado. Confira e confirme de novo, se quiser."
      : "Não foi possível confirmar o resultado. Recarregue a página e confira as experiências antes de tentar de novo.");
    goTo({ kind: "review" });
  };

  const heading = <div ref={top} tabIndex={-1} className="scroll-mt-24 outline-none" />;

  if (phase.kind === "running") {
    const current = STAGES.findIndex(([stage]) => stage === phase.stage);
    return (
      <section className="mt-6 rounded-3xl border border-ink/10 bg-white p-6 sm:p-8" data-batch-phase="running">
        {heading}
        <h2 className="text-lg font-semibold text-ink">Validando {experiences(ready.length)}</h2>
        <p className="mt-1 text-sm text-ink/55">Não feche esta página. O lote é gravado inteiro ou não é gravado.</p>
        <div className="mt-5 h-2 overflow-hidden rounded-full bg-mist" role="progressbar" aria-label="Progresso do lote" aria-valuemin={0} aria-valuemax={STAGES.length} aria-valuenow={current} aria-valuetext={STAGES[current][1]}>
          <div className="h-full rounded-full bg-lake transition-all duration-500" style={{ width: `${((current + 0.5) / STAGES.length) * 100}%` }} />
        </div>
        <ol className="mt-5 space-y-3 text-sm" aria-live="polite">
          {STAGES.map(([stage, label], index) => (
            <li key={stage} className={cn("flex items-center gap-2", index > current ? "text-ink/40" : "text-ink", index === current && "font-semibold")} aria-current={index === current ? "step" : undefined}>
              {index < current ? <CheckCircle2 className="size-4 text-emerald-700" aria-hidden /> : index === current ? <Loader2 className="size-4 animate-spin text-lake" aria-hidden /> : <span className="size-4 rounded-full border border-ink/20" aria-hidden />}
              {label}
            </li>
          ))}
        </ol>
      </section>
    );
  }

  if (phase.kind === "done") {
    const held = phase.items.filter((item) => item.outcome === "HELD").length;
    const numbers = new Map(preview.map((item) => [item.sessionId, item.live]));
    const present = phase.items.reduce((sum, item) => sum + (numbers.get(item.sessionId)?.presentParticipants ?? 0), 0);
    return (
      <section className="mt-6 rounded-3xl border border-emerald-200 bg-white p-5 sm:p-8" data-batch-phase="done">
        {heading}
        <h2 className="flex items-center gap-2 text-lg font-semibold text-ink" role="status"><CheckCircle2 className="size-5 shrink-0 text-emerald-700" aria-hidden />{phase.items.length === 1 ? "1 experiência validada" : `${phase.items.length.toLocaleString("pt-BR")} experiências validadas`}</h2>
        <p className="mt-1 text-sm text-ink/55">
          {phase.verified ? "Resultado conferido no banco depois da gravação." : "O lote foi gravado, mas a releitura não pôde ser concluída. Recarregue a página para conferir."}
        </p>
        <dl className="mt-5 grid grid-cols-3 gap-4 border-y border-ink/10 py-4 text-sm">
          <div><dt className="text-xs text-ink/50">Realizadas</dt><dd className="mt-1 text-lg font-semibold">{held}</dd></div>
          <div><dt className="text-xs text-ink/50">Não realizadas</dt><dd className="mt-1 text-lg font-semibold">{phase.items.length - held}</dd></div>
          <div><dt className="text-xs text-ink/50">Presentes</dt><dd className="mt-1 text-lg font-semibold">{present.toLocaleString("pt-BR")}</dd></div>
        </dl>
        <ul className="mt-4 divide-y divide-ink/10 text-sm">
          {phase.items.map((item) => {
            const row = byId.get(item.sessionId)!;
            return (
              <li key={item.sessionId} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3">
                <span className="min-w-0"><span className="font-semibold">{row.experienceTitle}</span> <span className="text-ink/55">· {formatSessionDate(row.startsAt)}, {formatSessionTime(row.startsAt)}</span></span>
                <span className="flex items-center gap-3 text-ink/70">
                  {outcomeLabel(item.outcome)}{item.notHeldReason ? ` (${NOT_HELD_REASON_LABELS[item.notHeldReason]})` : ""}
                  <a href={historyDetailHref(item.sessionId, returnPath)} className="font-semibold text-lake hover:underline" aria-label={`Ver ${row.experienceTitle}, ${formatSessionDate(row.startsAt)}`}>Ver</a>
                </span>
              </li>
            );
          })}
        </ul>
        {phase.batchId ? <p className="mt-3 break-all text-xs text-ink/45">Identificação do lote na auditoria: {phase.batchId}</p> : null}
        <div className="mt-6 flex justify-end"><Button type="button" size="sm" onClick={() => window.location.reload()}>Continuar validando</Button></div>
      </section>
    );
  }

  if (phase.kind === "review") {
    const problemOf = new Map(problems.map((item) => [item.sessionId, item.message]));
    const ordered = [...preview].sort((a, b) => Number(a.block !== null) - Number(b.block !== null));
    return (
      <section className="mt-6" data-batch-phase="review" aria-labelledby="conferencia-do-lote">
        {heading}
        <h2 id="conferencia-do-lote" className="text-lg font-semibold text-ink">Confira antes de gravar</h2>
        <p className="mt-1 max-w-2xl text-sm leading-6 text-ink/60">As situações abaixo são sugestões. A fotografia guarda os números de agora, não os do dia da experiência. Depois de gravada, a validação pode ser revisada com motivo, mas não apagada.</p>
        {error ? <p className="mt-4 flex items-start gap-2 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-900" role="alert"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{error}</p> : null}
        <ol className="mt-4 space-y-3">
          {ordered.map((item) => {
            const row = byId.get(item.sessionId)!;
            return (
              <li key={item.sessionId} className={cn("rounded-3xl border bg-white p-5", problemOf.has(item.sessionId) ? "border-red-300" : "border-ink/10")} data-batch-item={item.block ?? "ready"}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm text-ink/55 first-letter:uppercase">{formatSessionDate(row.startsAt)} · {formatSessionTime(row.startsAt)}</p>
                    <h3 className="mt-0.5 font-semibold text-ink">{row.experienceTitle}</h3>
                    <p className="text-sm text-ink/55">{row.baseName ?? "Sem base"}</p>
                  </div>
                  <button type="button" onClick={() => removeFromBatch(item.sessionId)} className="grid size-11 shrink-0 place-items-center rounded-full text-ink/50 hover:bg-ink/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lake" aria-label={`Tirar do lote: ${row.experienceTitle}, ${formatSessionDate(row.startsAt)}`}><X className="size-4" aria-hidden /></button>
                </div>
                {problemOf.has(item.sessionId) ? <p className={fieldErrorClass}>{problemOf.get(item.sessionId)}</p> : null}
                {item.block ? (
                  <p className="mt-3 rounded-xl bg-slate-100 p-3 text-sm text-slate-700">
                    <span className="font-semibold">Fora do lote.</span> {BATCH_BLOCK_TEXT[item.block]}{" "}
                    {item.block === "NOT_FOUND" ? null : <a href={historyDetailHref(item.sessionId, returnPath)} className="font-semibold text-lake underline underline-offset-2">Abrir</a>}
                  </p>
                ) : (
                  <>
                    <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                      <span className={cn("rounded-full px-3 py-1 text-xs font-semibold ring-1 ring-inset", item.outcome === "HELD" ? "bg-emerald-50 text-emerald-800 ring-emerald-600/15" : "bg-slate-100 text-slate-700 ring-slate-500/15")}>Sugestão: {outcomeLabel(item.outcome)}</span>
                      <span className="text-ink/60">{item.live!.confirmedReservations === 0 ? "Nenhuma reserva confirmada" : `${item.live!.presentParticipants} de ${people(item.live!.confirmedParticipants)} com presença · ${item.live!.registeredAbsences} ${item.live!.registeredAbsences === 1 ? "ausência registrada" : "ausências registradas"}`}</span>
                    </div>
                    {item.warnings.length > 0 ? (
                      <ul className="mt-3 space-y-1 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900" aria-label="Avisos" data-batch-warnings>
                        {item.warnings.map((warning) => <li key={warning} className="flex gap-1.5"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />{warning}</li>)}
                      </ul>
                    ) : null}
                    {item.outcome === "NOT_HELD" ? (
                      <label className="mt-3 block max-w-xs">
                        <span className="mb-1 block text-xs font-medium text-ink/60">Motivo</span>
                        <select value={reasons[item.sessionId] ?? ""} onChange={(event) => { setReasons((current) => ({ ...current, [item.sessionId]: event.target.value as NotHeldReason | "" })); setConfirmed(false); }} className="h-11 w-full rounded-2xl border border-ink/15 bg-white px-4 text-sm focus:border-lake focus:outline-none focus:ring-2 focus:ring-lake/15">
                          <option value="">Escolha…</option>
                          {NOT_HELD_REASONS.map((value) => <option key={value} value={value}>{NOT_HELD_REASON_LABELS[value]}</option>)}
                        </select>
                      </label>
                    ) : null}
                  </>
                )}
              </li>
            );
          })}
        </ol>
        <div className="mt-5 rounded-3xl border border-ink/10 bg-white p-5">
          {missingReason.length > 0 ? <p className="mb-3 text-sm text-amber-800" role="status">Falta escolher o motivo de {experiences(missingReason.length)}.</p> : null}
          {ready.length === 0 ? <p className="text-sm text-ink/60">Nenhuma das experiências escolhidas pode ser gravada em lote.</p> : (
            <label className="flex items-start gap-3 text-sm text-ink">
              <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-lake" checked={confirmed} disabled={missingReason.length > 0} onChange={(event) => setConfirmed(event.target.checked)} data-batch-confirm />
              <span>Conferi e confirmo a situação de {experiences(ready.length)}{withWarnings > 0 ? `, inclusive os avisos de ${withWarnings}` : ""}.</span>
            </label>
          )}
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => { setError(""); setProblems([]); goTo({ kind: "select" }); }}><ArrowLeft className="size-4" aria-hidden />Voltar à seleção</Button>
            <Button type="button" size="sm" onClick={submit} disabled={!confirmed || ready.length === 0 || missingReason.length > 0}><CheckCircle2 className="size-4" aria-hidden />Validar {experiences(ready.length)}</Button>
          </div>
        </div>
      </section>
    );
  }

  const full = selected.length >= limit;
  return (
    <div data-batch-phase="select">
      {heading}
      {selectable ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm text-ink/60">
          <p>Escolha até {experiences(limit)} por lote.</p>
          <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(rows.slice(0, limit).map((row) => row.sessionId))}>Selecionar {rows.length <= limit ? "todas desta página" : `as ${limit} primeiras`}</Button>
        </div>
      ) : null}
      <ul className="mt-3 space-y-3" aria-label="Experiências do grupo">
        {rows.map((row) => {
          const checked = selected.includes(row.sessionId);
          const blocked = !checked && full;
          const content = (
            <span className="min-w-0 flex-1">
              <span className="block text-sm text-ink/55 first-letter:uppercase"><time dateTime={row.startsAt}>{formatSessionDate(row.startsAt)}</time> · {formatSessionTime(row.startsAt)}–{formatSessionTime(row.endsAt)}</span>
              <span className="mt-0.5 block font-semibold text-ink">{row.experienceTitle}</span>
              <span className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-ink/55">
                <span className="inline-flex items-center gap-1.5"><MapPin className="size-4 text-lake" aria-hidden />{row.baseName ?? "Sem base"}</span>
                <span className="inline-flex items-center gap-1.5"><Clock3 className="size-4 text-lake" aria-hidden />{formatHistoryDuration(row.durationMinutes)}</span>
              </span>
              <span className="mt-2 block text-sm text-ink/75">
                {row.live.confirmedReservations === 0 ? "Nenhuma reserva confirmada" : `${people(row.live.confirmedParticipants)} · ${row.live.presentParticipants} com presença · ${row.live.registeredAbsences} ausências · ${row.live.participantsWithoutInfo} sem informação`}
              </span>
            </span>
          );
          return (
            <li key={row.sessionId} className={cn("rounded-3xl border bg-white transition", checked ? "border-lake ring-1 ring-lake" : "border-ink/10", blocked && "opacity-60")}>
              {selectable ? (
                <label className={cn("flex items-start gap-4 p-5", blocked ? "cursor-not-allowed" : "cursor-pointer")}>
                  <input type="checkbox" className="mt-1 size-5 shrink-0 accent-lake" checked={checked} disabled={blocked || loading} onChange={() => toggle(row.sessionId)} data-batch-select={row.sessionId} />
                  {content}
                </label>
              ) : (
                <div className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center">
                  {content}
                  <div className="flex shrink-0 flex-wrap items-center gap-3">
                    {group === "VALIDATED" ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800 ring-1 ring-inset ring-emerald-600/15" data-batch-validated>
                        <CheckCircle2 className="size-3.5" aria-hidden />Já validada: {outcomeLabel(row.outcome)}
                      </span>
                    ) : null}
                    <a href={historyDetailHref(row.sessionId, returnPath)} className={buttonVariants({ variant: group === "VALIDATED" ? "ghost" : "outline", size: "sm" })} aria-label={`${group === "VALIDATED" ? "Ver" : "Validar"} ${row.experienceTitle}, ${formatSessionDate(row.startsAt)}`}>
                      {group === "VALIDATED" ? "Ver detalhes" : "Validar individualmente"}<ChevronRight className="size-4" aria-hidden />
                    </a>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {selectable ? (
        <div className="sticky bottom-3 z-20 mt-5 rounded-3xl border border-ink/10 bg-white p-4 shadow-soft" data-batch-bar>
          {error ? <p className="mb-3 text-sm text-red-700" role="alert">{error}</p> : null}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm font-semibold text-ink" aria-live="polite">{selected.length} de {limit} {selected.length === 1 ? "selecionada" : "selecionadas"}</p>
            <div className="ml-auto flex gap-2">
              {selected.length > 0 ? <Button type="button" size="sm" variant="ghost" onClick={() => setSelected([])} disabled={loading}>Limpar</Button> : null}
              <Button type="button" size="sm" onClick={review} disabled={selected.length === 0 || loading}>
                {loading ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <ClipboardCheck className="size-4" aria-hidden />}Conferir
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
