"use client";

import { useState } from "react";
import { AlertTriangle, CheckCircle2, ClipboardCheck, Loader2 } from "lucide-react";

import { fieldErrorClass, labelClass, textareaClass } from "@/components/admin/form-styles";
import { useToast } from "@/components/admin/toast-provider";
import { Button } from "@/components/ui/button";
import { NOT_HELD_REASON_LABELS } from "@/lib/admin/session-history";
import {
  NOT_HELD_REASONS,
  OUTCOME_WARNING_TEXT,
  REASON_MIN_LENGTH,
  isRetroactiveValidation,
  outcomeWarnings,
  type HistoryDetail,
  type HistoryWriteState,
  type NotHeldReason,
} from "@/lib/admin/session-history-detail";
import { cn } from "@/lib/utils";

type Live = HistoryWriteState["live"];

const NUMBERS: [keyof Live, string][] = [
  ["capacity", "Capacidade"],
  ["confirmedReservations", "Reservas confirmadas"],
  ["confirmedParticipants", "Participantes confirmados"],
  ["presentParticipants", "Presentes verificados"],
  ["registeredAbsences", "Ausências registradas"],
  ["participantsWithoutInfo", "Sem informação de presença"],
];

/**
 * Validar (ou revisar) a situação operacional de uma turma encerrada.
 *
 * Mostra antes os números que serão fotografados, avisa quando a escolha
 * diverge das evidências e só grava com confirmação explícita. Envia a revisão
 * e a impressão digital exibidas: se o banco mudou no meio
 * (`SESSION_DATA_CHANGED`), nada é gravado, os números novos aparecem lado a
 * lado com os antigos e a confirmação precisa ser feita de novo.
 */
export function OutcomePanel({ detail, ended }: { detail: Pick<HistoryDetail, "session" | "live" | "evidence" | "record" | "revisions">; ended: boolean }) {
  const { notify } = useToast();
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<"HELD" | "NOT_HELD" | null>(null);
  const [reason, setReason] = useState<NotHeldReason | "">("");
  const [revisionReason, setRevisionReason] = useState("");
  const [step, setStep] = useState<"choose" | "confirm">("choose");
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [live, setLive] = useState<Live>({ ...detail.live });
  const [previousLive, setPreviousLive] = useState<Live | null>(null);
  const [current, setCurrent] = useState({ outcome: detail.record.outcome, revision: detail.revisions.outcome });

  if (!ended) {
    return (
      <p className="text-sm text-ink/60" data-outcome-not-ended>
        A validação fica disponível depois do término da experiência. Até lá, a situação segue a calculada pelo sistema.
      </p>
    );
  }

  const isRevision = current.outcome !== null;
  const warnings = outcomeWarnings({ live: { ...detail.live, ...live }, evidence: detail.evidence, session: detail.session }, outcome);
  const retroactive = isRetroactiveValidation(detail.session.startsAt);

  const review = () => {
    if (!outcome) return setError("Escolha se a experiência foi realizada ou não.");
    if (outcome === "NOT_HELD" && !reason) return setError("Escolha o motivo da não realização.");
    if (outcome === "HELD" && detail.session.sessionStatus === "CANCELLED") return setError("Esta turma está cancelada e não pode ser marcada como realizada.");
    if (isRevision && revisionReason.trim().length < REASON_MIN_LENGTH) return setError(`Informe o motivo da revisão (pelo menos ${REASON_MIN_LENGTH} caracteres).`);
    setError("");
    setConfirmed(false);
    setStep("confirm");
  };

  const submit = async () => {
    if (!confirmed || !outcome) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`/api/admin/session-history/${detail.session.sessionId}/outcome`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          outcome,
          notHeldReason: outcome === "NOT_HELD" ? reason : null,
          expectedRevision: current.revision,
          expectedFingerprint: live.fingerprint,
          revisionReason: isRevision ? revisionReason.trim() : null,
        }),
      });
      const payload = await response.json().catch(() => ({})) as { version?: number; message?: string; code?: string; state?: HistoryWriteState };
      if (response.ok) {
        notify({ title: isRevision ? "Validação revisada" : "Situação registrada", description: `Fotografia v${payload.version} gravada.` });
        window.location.reload();
        return;
      }
      if (response.status === 409 && payload.state) {
        if (payload.code === "SESSION_DATA_CHANGED") {
          setPreviousLive(live);
          setLive(payload.state.live);
        }
        if (payload.code === "SESSION_OUTCOME_CHANGED") {
          setCurrent({ outcome: payload.state.outcome, revision: payload.state.revisions.outcome });
          setStep("choose");
        }
        setConfirmed(false);
      }
      setError(payload.message ?? "Não foi possível gravar a validação.");
    } catch {
      setError("Sem conexão com o servidor. Nada foi gravado; tente de novo.");
    } finally {
      setSaving(false);
    }
  };

  if (!open) {
    return (
      <Button type="button" size="sm" onClick={() => setOpen(true)} data-outcome-open>
        <ClipboardCheck className="size-4" aria-hidden />{isRevision ? "Revisar validação" : "Validar situação"}
      </Button>
    );
  }

  return (
    <div className="rounded-2xl border border-ink/10 bg-mist/30 p-4 sm:p-5" data-outcome-panel>
      {step === "choose" ? (
        <>
          <fieldset>
            <legend className={labelClass}>{isRevision ? "Nova situação" : "A experiência foi"}</legend>
            <div className="flex flex-wrap gap-2">
              {(["HELD", "NOT_HELD"] as const).map((value) => (
                <label key={value} className={cn("inline-flex cursor-pointer items-center gap-2 rounded-full px-4 py-2 text-sm font-semibold ring-1 ring-inset", outcome === value ? "bg-ink text-white ring-ink" : "bg-white text-ink ring-ink/15")}>
                  <input type="radio" name="outcome" value={value} checked={outcome === value} onChange={() => setOutcome(value)} className="sr-only" />
                  {value === "HELD" ? "Realizada" : "Não realizada"}
                </label>
              ))}
            </div>
          </fieldset>
          {outcome === "NOT_HELD" ? (
            <label className="mt-4 block">
              <span className={labelClass}>Motivo</span>
              <select value={reason} onChange={(event) => setReason(event.target.value as NotHeldReason)} className="h-11 w-full rounded-2xl border border-ink/15 bg-white px-4 text-sm">
                <option value="">Escolha…</option>
                {NOT_HELD_REASONS.map((value) => <option key={value} value={value}>{NOT_HELD_REASON_LABELS[value] ?? value}</option>)}
              </select>
            </label>
          ) : null}
          {isRevision ? (
            <label className="mt-4 block">
              <span className={labelClass}>Motivo da revisão</span>
              <textarea value={revisionReason} onChange={(event) => setRevisionReason(event.target.value)} className={cn(textareaClass, "min-h-20")} maxLength={500} placeholder="Ex.: presença corrigida depois do check-in." />
              <span className="mt-1 block text-xs text-ink/45">A validação anterior continua guardada; a revisão cria uma nova fotografia.</span>
            </label>
          ) : null}
          {error ? <p className={fieldErrorClass} role="alert">{error}</p> : null}
          <div className="mt-4 flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => { setOpen(false); setError(""); }}>Cancelar</Button>
            <Button type="button" size="sm" onClick={review}>Revisar antes de gravar</Button>
          </div>
        </>
      ) : (
        <>
          <p className="text-sm font-semibold text-ink">Confira o que será registrado</p>
          <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
            <div><dt className="text-xs text-ink/50">Situação</dt><dd className="font-semibold">{outcome === "HELD" ? "Realizada" : `Não realizada — ${NOT_HELD_REASON_LABELS[reason] ?? reason}`}</dd></div>
            <div><dt className="text-xs text-ink/50">Data da validação</dt><dd className="font-semibold">Agora{retroactive ? " (retroativa)" : ""}</dd></div>
            {NUMBERS.map(([key, label]) => (
              <div key={key} data-outcome-number={key}>
                <dt className="text-xs text-ink/50">{label}</dt>
                <dd className="font-semibold">
                  {Number(live[key]).toLocaleString("pt-BR")}
                  {previousLive && previousLive[key] !== live[key] ? <span className="ml-1 text-xs font-medium text-amber-700">(era {Number(previousLive[key]).toLocaleString("pt-BR")})</span> : null}
                </dd>
              </div>
            ))}
          </dl>
          {retroactive ? <p className="mt-3 text-xs text-ink/55">A fotografia guarda a data real de hoje e os números de agora; não representa o dia da experiência.</p> : null}
          {isRevision ? <p className="mt-2 text-xs text-ink/55">Motivo da revisão: {revisionReason.trim()}</p> : null}
          {warnings.length ? (
            <ul className="mt-3 space-y-1 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900" data-outcome-warnings>
              {warnings.map((warning) => <li key={warning} className="flex gap-1.5"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />{OUTCOME_WARNING_TEXT[warning]}</li>)}
            </ul>
          ) : null}
          <label className="mt-4 flex items-start gap-2 text-sm text-ink">
            <input type="checkbox" className="mt-0.5 size-4" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} disabled={saving} data-outcome-confirm />
            Confirmo a situação e os números acima.
          </label>
          {error ? <p className={fieldErrorClass} role="alert">{error}</p> : null}
          <div className="mt-4 flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setStep("choose")} disabled={saving}>Voltar</Button>
            <Button type="button" size="sm" onClick={submit} disabled={!confirmed || saving}>
              {saving ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <CheckCircle2 className="size-4" aria-hidden />}
              {saving ? "Gravando…" : "Gravar validação"}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
