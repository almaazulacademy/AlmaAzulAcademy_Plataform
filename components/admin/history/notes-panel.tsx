"use client";

import { useState } from "react";
import { Loader2, Save } from "lucide-react";

import { fieldErrorClass, textareaClass } from "@/components/admin/form-styles";
import { useToast } from "@/components/admin/toast-provider";
import { Button } from "@/components/ui/button";
import { NOTES_GUIDANCE, NOTES_MAX_LENGTH, UNKNOWN_RESULT_MESSAGE, sendHistoryMutation, type HistoryWriteState } from "@/lib/admin/session-history-detail";

/**
 * Observação interna da turma (até 2.000 caracteres, sem dado pessoal). Salvar
 * com o texto vazio limpa a observação. Em conflito, o texto do outro
 * administrador aparece e quem decide é você: usar o texto atual ou manter o
 * seu e salvar por cima, de propósito.
 *
 * Resultado desconhecido (rede caiu, 5xx): não diz que nada foi salvo; lê o
 * texto atual da turma e, se ele for diferente do seu, mostra os dois para
 * você decidir. Nunca repete a gravação sozinho.
 */
export function NotesPanel({ sessionId, notes, revision, canEdit }: { sessionId: string; notes: string | null; revision: number; canEdit: boolean }) {
  const { notify } = useToast();
  const [saved, setSaved] = useState({ notes: notes ?? "", revision });
  const [draft, setDraft] = useState(notes ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState<string | null>(null);
  const [conflictSource, setConflictSource] = useState<"other" | "unknown">("other");

  if (!canEdit) {
    return saved.notes
      ? <p className="whitespace-pre-wrap text-sm leading-6 text-ink/80" data-history-notes>{saved.notes}</p>
      : <p className="text-sm text-ink/50">Nenhuma observação.</p>;
  }

  const save = async (text: string) => {
    setSaving(true);
    setError("");
    const result = await sendHistoryMutation(`/api/admin/session-history/${sessionId}/notes`, "PUT",
      { expectedRevision: saved.revision, notes: text.trim() ? text : null }, "revision");
    if (result.kind === "ok") {
      setSaved({ notes: text.trim(), revision: result.body.revision as number });
      setDraft(text.trim());
      setConflict(null);
      notify({ title: text.trim() ? "Observação salva" : "Observação apagada", description: result.body.changed ? undefined : "Nada mudou." });
      setSaving(false);
      return;
    }
    if (result.kind === "refused") {
      const state = result.body.state as HistoryWriteState | undefined;
      if (result.status === 409 && state) {
        setConflict(state.adminNotes ?? "");
        setConflictSource("other");
        setSaved((current) => ({ ...current, revision: state.revisions.notes }));
      }
      setError(typeof result.body.message === "string" ? result.body.message : "Não foi possível salvar a observação.");
      setSaving(false);
      return;
    }
    setError(UNKNOWN_RESULT_MESSAGE);
    try {
      const response = await fetch(`/api/admin/session-history/${sessionId}/state`, { cache: "no-store" });
      const payload = await response.json() as { state?: HistoryWriteState };
      if (!response.ok || !payload.state) throw new Error();
      const current = payload.state.adminNotes ?? "";
      setSaved({ notes: current, revision: payload.state.revisions.notes });
      if (current === text.trim()) {
        setDraft(current);
        setError(`${UNKNOWN_RESULT_MESSAGE} O texto atual da turma já é igual ao seu.`);
      } else {
        setConflict(current);
        setConflictSource("unknown");
      }
    } catch {
      // Sem como conferir: o botão continua disponível, com a revisão antiga (repetição vira conflito, nunca duplicidade).
    } finally {
      setSaving(false);
    }
  };

  const dirty = draft.trim() !== saved.notes;
  return (
    <div>
      <p className="text-xs text-ink/55">{NOTES_GUIDANCE}</p>
      <textarea
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        className={`${textareaClass} mt-3`}
        maxLength={NOTES_MAX_LENGTH}
        disabled={saving}
        aria-label="Observação interna da turma"
        data-history-notes-input
      />
      <div className="mt-1 flex justify-between text-xs text-ink/45">
        <span>{dirty ? "Alterações não salvas" : saved.notes ? "Salva" : ""}</span>
        <span>{draft.length.toLocaleString("pt-BR")}/{NOTES_MAX_LENGTH.toLocaleString("pt-BR")}</span>
      </div>
      {conflict !== null ? (
        <div className="mt-3 rounded-2xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" role="alert" data-history-conflict>
          {conflictSource === "unknown" ? <p className="mb-2 text-xs">{UNKNOWN_RESULT_MESSAGE}</p> : null}
          <p className="font-semibold">{conflictSource === "unknown" ? "Texto atual da turma, consultado agora:" : "Texto atual, salvo por outro administrador:"}</p>
          <p className="mt-1 whitespace-pre-wrap">{conflict || "(vazio)"}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => { setDraft(conflict); setSaved((current) => ({ ...current, notes: conflict })); setConflict(null); setError(""); }}>Usar o texto atual</Button>
            <Button type="button" size="sm" onClick={() => save(draft)} disabled={saving}>Manter o meu e salvar</Button>
          </div>
        </div>
      ) : null}
      {error && conflict === null ? <p className={fieldErrorClass} role="alert">{error}</p> : null}
      <div className="mt-3 flex justify-end gap-2">
        {saved.notes ? <Button type="button" size="sm" variant="ghost" onClick={() => save("")} disabled={saving}>Limpar observação</Button> : null}
        <Button type="button" size="sm" onClick={() => save(draft)} disabled={saving || !dirty || conflict !== null}>
          {saving ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Save className="size-4" aria-hidden />}Salvar
        </Button>
      </div>
    </div>
  );
}
