"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft, CheckCircle2, ChevronRight, CircleAlert, ClipboardCheck, Info, Loader2, MapPin, UserRoundCheck, Users, X } from "lucide-react";

import { BatchProgress, type BatchStage } from "@/components/admin/history/batch-progress";
import { fieldErrorClass } from "@/components/admin/form-styles";
import { Button, buttonVariants } from "@/components/ui/button";
import { MAX_INSTRUCTORS, historyDetailHref, sendHistoryMutation, type EligibleInstructor } from "@/lib/admin/session-history-detail";
import type { SheetEntry } from "@/lib/admin/session-history-sheet";
import {
  RECOVERY_BLOCK_TEXT,
  RECOVERY_CHANGED,
  plural,
  recoverySavedState,
  type CheckinPerson,
  type RecoveryApplyItem,
  type RecoveryPreviewItem,
  type RecoveryProblem,
} from "@/lib/admin/session-history-recovery";
import type { HistoryRow } from "@/lib/admin/session-history";
import { formatSessionDate, formatSessionTime } from "@/lib/sessions/date-time";
import { cn } from "@/lib/utils";

const CHECKIN_API = "/api/admin/session-history/instructor-recovery";
const SHEET_API = "/api/admin/session-history/instructor-sheet";

type Phase =
  | { kind: "select" }
  | { kind: "review" }
  | { kind: "running"; stage: BatchStage }
  | { kind: "done"; items: RecoveryApplyItem[]; batchId: string | null; verified: boolean };

const experiences = (n: number) => plural(n, "experiência", "experiências");
const origin = (person: CheckinPerson) => [
  person.sheet ? `planilha: ${plural(person.sheet.quantity, "turma", "turmas")} no dia (${person.sheet.rows.length === 1 ? "linha" : "linhas"} ${person.sheet.rows.join(", ")})` : "",
  person.checkins > 0 ? `check-in de ${plural(person.checkins, "reserva", "reservas")}` : "",
].filter(Boolean).join(" · ");
/** Administrador na planilha foi lançado como instrutor; só o check-in não prova isso. */
const onlyInformation = (person: CheckinPerson) => person.kind === "ADMIN" && !person.sheet;
const situationLabel = (outcome: "HELD" | "NOT_HELD" | null) => (outcome === "HELD" ? "Realizada" : outcome === "NOT_HELD" ? "Não realizada" : "Situação ainda não validada");

type PreviewItem = Omit<RecoveryPreviewItem, "group">;
type Preview = { items: PreviewItem[]; eligible: EligibleInstructor[] };

async function fetchPreview(sessionIds: string[], sheet?: SheetEntry[]): Promise<({ ok: true } & Preview) | { ok: false; message: string }> {
  const result = await sendHistoryMutation(`${sheet ? SHEET_API : CHECKIN_API}/preview`, "POST", { sessionIds, ...(sheet ? { entries: sheet } : {}) }, "items");
  if (result.kind === "ok" && Array.isArray(result.body.items) && Array.isArray(result.body.eligible)) {
    return { ok: true, items: result.body.items as PreviewItem[], eligible: result.body.eligible as EligibleInstructor[] };
  }
  const message = result.kind === "refused" && typeof result.body.message === "string" ? result.body.message : "Não foi possível conferir as experiências agora. Tente novamente em instantes.";
  return { ok: false, message };
}

/** Quem registrou os check-ins, com a origem à vista. */
function PeopleSummary({ people }: { people: CheckinPerson[] }) {
  if (people.length === 0) return null;
  return (
    <span className="mt-2 block space-y-0.5 text-sm text-ink/75">
      {people.map((person) => (
        <span key={person.userId} className="block">
          {person.kind === "INSTRUCTOR" || person.sheet ? <span className="font-semibold text-ink">{person.displayName}</span> : person.displayName}
          <span className="text-ink/55"> · {origin(person)}{onlyInformation(person) ? " (administrador, só informação)" : ""}</span>
        </span>
      ))}
    </span>
  );
}

function NotesList({ notes }: { notes?: string[] }) {
  if (!notes?.length) return null;
  return <span className="mt-2 block space-y-1 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">{notes.map((note) => <span key={note} className="block">{note}</span>)}</span>;
}

/**
 * Escolha → conferência → gravação → resumo, como na validação em lote (F4-A).
 * Nenhuma experiência começa marcada. Só o instrutor único vem sugerido, e
 * nada é gravado sem a confirmação.
 */
export type WorkbenchRow = { row: HistoryRow; people: CheckinPerson[]; notes?: string[] };

export function RecoveryWorkbench({ rows, selectable, limit, returnPath, sheet, onContinue }: {
  rows: WorkbenchRow[];
  /** O grupo pode entrar em um lote. */
  selectable: boolean;
  limit: number;
  returnPath: string;
  /** Linhas da planilha (F4-C). Ausente = recuperação por check-in (F4-B). */
  sheet?: SheetEntry[];
  onContinue?: () => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<PreviewItem[]>([]);
  const [eligible, setEligible] = useState<EligibleInstructor[]>([]);
  const [choices, setChoices] = useState<Record<string, string[]>>({});
  const [added, setAdded] = useState<Record<string, string[]>>({});
  const [problems, setProblems] = useState<RecoveryProblem[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "select" });
  const top = useRef<HTMLDivElement>(null);
  const byId = new Map(rows.map((item) => [item.row.sessionId, item.row]));
  const running = phase.kind === "running";
  // Sair da página perde a planilha lida: o detalhe abre em outra aba.
  const newTab = sheet ? { target: "_blank", rel: "noopener" } : {};

  // Voltar do detalhe pode devolver esta página congelada: relê tudo.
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

  const showPreview = (next: Preview) => {
    setPreview(next.items);
    setEligible(next.eligible);
    // Mantém o que já foi escolhido; senão, só a sugestão do instrutor único.
    setChoices((current) => Object.fromEntries(next.items.map((item) => [item.sessionId, current[item.sessionId] ?? item.suggested])));
    setConfirmed(false);
  };

  const review = async () => {
    setLoading(true);
    setError("");
    setProblems([]);
    const result = await fetchPreview(selected, sheet);
    setLoading(false);
    if (!result.ok) return setError(result.message);
    showPreview(result);
    goTo({ kind: "review" });
  };

  const toggle = (id: string) => setSelected((current) => (current.includes(id) ? current.filter((item) => item !== id) : current.length < limit ? [...current, id] : current));

  const choose = (sessionId: string, userId: string, on: boolean) => {
    setChoices((current) => {
      const now = current[sessionId] ?? [];
      return { ...current, [sessionId]: on ? [...now.filter((id) => id !== userId), userId] : now.filter((id) => id !== userId) };
    });
    setConfirmed(false);
  };

  const removeFromBatch = (id: string) => {
    setSelected((current) => current.filter((item) => item !== id));
    setPreview((current) => current.filter((item) => item.sessionId !== id));
    setProblems((current) => current.filter((item) => item.sessionId !== id));
    setConfirmed(false);
    if (preview.length <= 1) goTo({ kind: "select" });
  };

  const names = new Map([
    ...rows.flatMap((item) => item.people.map((person) => [person.userId, person.displayName] as const)),
    ...preview.flatMap((item) => item.people.map((person) => [person.userId, person.displayName] as const)),
    ...eligible.map((person) => [person.userId, person.displayName] as const),
  ]);
  const ready = preview.filter((item) => item.block === null);
  const missing = ready.filter((item) => (choices[item.sessionId] ?? []).length === 0);
  const links = ready.reduce((sum, item) => sum + (choices[item.sessionId] ?? []).length, 0);

  const submit = async () => {
    if (!confirmed || ready.length === 0 || missing.length > 0) return;
    const items: RecoveryApplyItem[] = ready.map((item) => ({ sessionId: item.sessionId, expectedRevision: item.revision, instructorIds: choices[item.sessionId] }));
    const ids = items.map((item) => item.sessionId);
    setError("");
    setProblems([]);
    goTo({ kind: "running", stage: "checking" });
    const before = await fetchPreview(ids, sheet);
    if (!before.ok) {
      setError(`${before.message} Nada foi gravado.`);
      return goTo({ kind: "review" });
    }
    const changed = before.items.filter((item, index) => item.block !== null || item.revision !== items[index].expectedRevision);
    if (changed.length > 0) {
      setError("Nada foi gravado: os dados mudaram desde a conferência. Veja a lista atualizada e confirme de novo.");
      setProblems(changed.map((item) => ({ sessionId: item.sessionId, message: item.block ? RECOVERY_BLOCK_TEXT[item.block] : RECOVERY_CHANGED })));
      showPreview(before);
      return goTo({ kind: "review" });
    }

    setPhase({ kind: "running", stage: "saving" });
    const result = await sendHistoryMutation(`${sheet ? SHEET_API : CHECKIN_API}/apply`, "POST", { confirmed: true, items, ...(sheet ? { entries: sheet } : {}) }, "batchId");
    setPhase({ kind: "running", stage: "verifying" });
    const after = await fetchPreview(ids, sheet);

    if (result.kind === "refused") {
      setError(typeof result.body.message === "string" ? result.body.message : "Nada foi gravado.");
      setProblems(Array.isArray(result.body.problems) ? result.body.problems as RecoveryProblem[] : []);
      if (after.ok) showPreview(after);
      setConfirmed(false);
      return goTo({ kind: "review" });
    }
    const state = after.ok ? recoverySavedState(items, after.items) : null;
    if (result.kind === "ok") return goTo({ kind: "done", items, batchId: String(result.body.batchId), verified: state === "ALL" });
    // Resposta perdida: só a releitura diz o que aconteceu. Nunca repete sozinho.
    if (state === "ALL") return goTo({ kind: "done", items, batchId: null, verified: true });
    if (after.ok) showPreview(after);
    setConfirmed(false);
    setError(state === "NONE"
      ? "A resposta se perdeu, mas a releitura mostra que nada foi gravado. Confira e confirme de novo, se quiser."
      : "Não foi possível confirmar o resultado. Recarregue a página e confira as experiências antes de tentar de novo.");
    goTo({ kind: "review" });
  };

  const heading = <div ref={top} tabIndex={-1} className="scroll-mt-24 outline-none" />;

  if (phase.kind === "running") return <BatchProgress title={`Gravando instrutores de ${experiences(ready.length)}`} stage={phase.stage}>{heading}</BatchProgress>;

  if (phase.kind === "done") {
    const totals = new Map<string, number>();
    for (const item of phase.items) for (const id of item.instructorIds) totals.set(id, (totals.get(id) ?? 0) + 1);
    return (
      <section className="mt-6 rounded-3xl border border-emerald-200 bg-white p-5 sm:p-8" data-batch-phase="done">
        {heading}
        <h2 className="flex items-center gap-2 text-lg font-semibold text-ink" role="status"><CheckCircle2 className="size-5 shrink-0 text-emerald-700" aria-hidden />Instrutores registrados em {experiences(phase.items.length)}</h2>
        <p className="mt-1 text-sm text-ink/55">{phase.verified ? "Resultado conferido no banco depois da gravação." : "O lote foi gravado, mas a releitura não pôde ser concluída. Recarregue a página para conferir."}</p>
        <dl className="mt-5 flex flex-wrap gap-x-8 gap-y-4 border-y border-ink/10 py-4 text-sm">
          <div><dt className="text-xs text-ink/50">Vínculos criados</dt><dd className="mt-1 text-lg font-semibold">{[...totals.values()].reduce((a, b) => a + b, 0)}</dd></div>
          {[...totals].map(([id, count]) => <div key={id}><dt className="text-xs text-ink/50">{names.get(id) ?? "Instrutor"}</dt><dd className="mt-1 text-lg font-semibold">{experiences(count)}</dd></div>)}
        </dl>
        <ul className="mt-4 divide-y divide-ink/10 text-sm">
          {phase.items.map((item) => {
            const row = byId.get(item.sessionId)!;
            return (
              <li key={item.sessionId} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3">
                <span className="min-w-0"><span className="font-semibold">{row.experienceTitle}</span> <span className="text-ink/55">· {formatSessionDate(row.startsAt)}, {formatSessionTime(row.startsAt)}</span></span>
                <span className="flex items-center gap-3 text-ink/70">
                  {item.instructorIds.map((id) => names.get(id) ?? "Instrutor").join(", ")}
                  <a href={historyDetailHref(item.sessionId, returnPath)} {...newTab} className="font-semibold text-lake hover:underline" aria-label={`Ver ${row.experienceTitle}, ${formatSessionDate(row.startsAt)}`}>Ver</a>
                </span>
              </li>
            );
          })}
        </ul>
        {phase.batchId ? <p className="mt-3 break-all text-xs text-ink/45">Identificação do lote na auditoria: {phase.batchId}</p> : null}
        <div className="mt-6 flex justify-end"><Button type="button" size="sm" onClick={() => (onContinue ? onContinue() : window.location.reload())}>Continuar</Button></div>
      </section>
    );
  }

  if (phase.kind === "review") {
    const problemOf = new Map(problems.map((item) => [item.sessionId, item.message]));
    const ordered = [...preview].sort((a, b) => Number(a.block !== null) - Number(b.block !== null));
    return (
      <section className="mt-6" data-batch-phase="review" aria-labelledby="conferencia-dos-instrutores">
        {heading}
        <h2 id="conferencia-dos-instrutores" className="text-lg font-semibold text-ink">Confira antes de gravar</h2>
        <p className="mt-1 flex max-w-2xl items-start gap-2 text-sm leading-6 text-ink/60"><Info className="mt-1 size-4 shrink-0 text-lake" aria-hidden />{sheet ? "A planilha não tem horário nem base. Confira se cada pessoa esteve nesta turma e marque todos os que participaram." : "Quem fez o check-in pode não ter sido o único instrutor, nem necessariamente o instrutor. Marque todos os que participaram."}</p>
        {error ? <p className="mt-4 flex items-start gap-2 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-900" role="alert"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{error}</p> : null}
        <ol className="mt-4 space-y-3">
          {ordered.map((item) => {
            const row = byId.get(item.sessionId)!;
            const chosen = choices[item.sessionId] ?? [];
            const extra = (added[item.sessionId] ?? []).filter((id) => !item.people.some((person) => person.userId === id));
            const options = eligible.filter((person) => !item.people.some((known) => known.userId === person.userId) && !extra.includes(person.userId));
            const full = chosen.length >= MAX_INSTRUCTORS;
            const line = (userId: string, name: string, detail: string, enabled: boolean) => (
              <label key={userId} className={cn("flex min-h-11 items-center gap-3 rounded-2xl border px-4 py-2 text-sm", chosen.includes(userId) ? "border-lake bg-lake/5" : "border-ink/10", enabled ? "cursor-pointer" : "opacity-60")}>
                <input type="checkbox" className="size-5 shrink-0 accent-lake" checked={chosen.includes(userId)} disabled={!enabled || (full && !chosen.includes(userId))} onChange={(event) => choose(item.sessionId, userId, event.target.checked)} data-recovery-person={userId} />
                <span className="min-w-0"><span className="font-semibold text-ink">{name}</span><span className="block text-xs text-ink/55">{detail}</span></span>
              </label>
            );
            return (
              <li key={item.sessionId} className={cn("rounded-3xl border bg-white p-5", problemOf.has(item.sessionId) ? "border-red-300" : "border-ink/10")} data-batch-item={item.block ?? "ready"}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm text-ink/55 first-letter:uppercase">{formatSessionDate(row.startsAt)} · {formatSessionTime(row.startsAt)}</p>
                    <h3 className="mt-0.5 font-semibold text-ink">{row.experienceTitle}</h3>
                    <p className="text-sm text-ink/55">{row.baseName ?? "Sem base"} · {plural(row.live.confirmedParticipants, "participante", "participantes")} · {situationLabel(row.outcome)}</p>
                  </div>
                  <button type="button" onClick={() => removeFromBatch(item.sessionId)} className="grid size-11 shrink-0 place-items-center rounded-full text-ink/50 hover:bg-ink/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lake" aria-label={`Tirar do lote: ${row.experienceTitle}, ${formatSessionDate(row.startsAt)}`}><X className="size-4" aria-hidden /></button>
                </div>
                {problemOf.has(item.sessionId) ? <p className={fieldErrorClass}>{problemOf.get(item.sessionId)}</p> : null}
                {item.block ? (
                  <p className="mt-3 rounded-xl bg-slate-100 p-3 text-sm text-slate-700">
                    <span className="font-semibold">Fora do lote.</span> {RECOVERY_BLOCK_TEXT[item.block]}{" "}
                    {item.block === "NOT_FOUND" ? null : <a href={historyDetailHref(item.sessionId, returnPath)} {...newTab} className="font-semibold text-lake underline underline-offset-2">Abrir</a>}
                  </p>
                ) : (
                  <fieldset className="mt-4">
                    <legend className="text-xs font-medium text-ink/60">Instrutores desta experiência</legend>
                    {item.previouslyRemoved ? <p className="mt-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">Um administrador já removeu um instrutor desta experiência. Confira antes de vincular de novo.</p> : null}
                    <NotesList notes={item.notes} />
                    <div className="mt-2 grid gap-2 sm:grid-cols-2">
                      {item.people.map((person) => line(
                        person.userId,
                        person.displayName,
                        `${item.suggested.includes(person.userId) ? "Sugestão: " : ""}${origin(person)}${onlyInformation(person) ? " (administrador, só informação)" : person.selectable ? "" : " (conta desativada, não pode ser vinculada)"}`,
                        person.selectable,
                      ))}
                      {extra.map((id) => line(id, names.get(id) ?? "Instrutor", "Escolhido por você", true))}
                    </div>
                    {options.length > 0 && !full ? (
                      <label className="mt-3 block max-w-xs">
                        <span className="mb-1 block text-xs font-medium text-ink/60">Acrescentar outro instrutor</span>
                        <select
                          value=""
                          onChange={(event) => {
                            const id = event.target.value;
                            if (!id) return;
                            setAdded((current) => ({ ...current, [item.sessionId]: [...(current[item.sessionId] ?? []), id] }));
                            choose(item.sessionId, id, true);
                          }}
                          className="h-11 w-full rounded-2xl border border-ink/15 bg-white px-4 text-sm focus:border-lake focus:outline-none focus:ring-2 focus:ring-lake/15"
                          data-recovery-add
                        >
                          <option value="">Escolha…</option>
                          {options.map((person) => <option key={person.userId} value={person.userId}>{person.displayName}{person.staffRole === "ADMIN" ? " (administrador)" : ""}</option>)}
                        </select>
                      </label>
                    ) : null}
                  </fieldset>
                )}
              </li>
            );
          })}
        </ol>
        <div className="mt-5 rounded-3xl border border-ink/10 bg-white p-5">
          {missing.length > 0 ? <p className="mb-3 text-sm text-amber-800" role="status">Falta escolher o instrutor de {experiences(missing.length)}.</p> : null}
          {ready.length === 0 ? <p className="text-sm text-ink/60">Nenhuma das experiências escolhidas pode receber instrutor em lote.</p> : (
            <label className="flex items-start gap-3 text-sm text-ink">
              <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-lake" checked={confirmed} disabled={missing.length > 0} onChange={(event) => setConfirmed(event.target.checked)} data-batch-confirm />
              <span>Conferi e confirmo {plural(links, "vínculo", "vínculos")} em {experiences(ready.length)}.</span>
            </label>
          )}
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => { setError(""); setProblems([]); goTo({ kind: "select" }); }}><ArrowLeft className="size-4" aria-hidden />Voltar à seleção</Button>
            <Button type="button" size="sm" onClick={submit} disabled={!confirmed || ready.length === 0 || missing.length > 0}><UserRoundCheck className="size-4" aria-hidden />Gravar instrutores</Button>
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
          <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(rows.slice(0, limit).map((item) => item.row.sessionId))}>Selecionar {rows.length <= limit ? "todas desta página" : `as ${limit} primeiras`}</Button>
        </div>
      ) : null}
      <ul className="mt-3 space-y-3" aria-label="Experiências do grupo">
        {rows.map(({ row, people, notes }) => {
          const checked = selected.includes(row.sessionId);
          const blocked = !checked && full;
          const content = (
            <span className="min-w-0 flex-1">
              <span className="block text-sm text-ink/55 first-letter:uppercase"><time dateTime={row.startsAt}>{formatSessionDate(row.startsAt)}</time> · {formatSessionTime(row.startsAt)}–{formatSessionTime(row.endsAt)}</span>
              <span className="mt-0.5 block font-semibold text-ink">{row.experienceTitle}</span>
              <span className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-ink/55">
                <span className="inline-flex items-center gap-1.5"><MapPin className="size-4 text-lake" aria-hidden />{row.baseName ?? "Sem base"}</span>
                <span className="inline-flex items-center gap-1.5"><Users className="size-4 text-lake" aria-hidden />{plural(row.live.confirmedParticipants, "participante", "participantes")}, {row.live.presentParticipants} com presença</span>
                <span>{situationLabel(row.outcome)}</span>
              </span>
              {row.instructors.length > 0 ? <span className="mt-2 block text-sm font-semibold text-ink">{row.instructors.map((item) => item.displayName).join(", ")}</span> : <PeopleSummary people={people} />}
              <NotesList notes={notes} />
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
                  <a href={historyDetailHref(row.sessionId, returnPath)} {...newTab} className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "shrink-0 self-start sm:self-center")} aria-label={`Ver ${row.experienceTitle}, ${formatSessionDate(row.startsAt)}`}>Ver detalhes<ChevronRight className="size-4" aria-hidden /></a>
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
