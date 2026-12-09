"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, Loader2, Pencil, Search, UserPlus, X } from "lucide-react";

import { fieldErrorClass, inputClass, labelClass, textareaClass } from "@/components/admin/form-styles";
import { useToast } from "@/components/admin/toast-provider";
import { Button } from "@/components/ui/button";
import type { HistoryInstructor } from "@/lib/admin/session-history";
import {
  MAX_INSTRUCTORS,
  REASON_MIN_LENGTH,
  instructorChanges,
  sortInstructors,
  type EligibleInstructor,
  type HistoryWriteState,
} from "@/lib/admin/session-history-detail";
import { cn } from "@/lib/utils";

type Role = "LEAD" | "ASSISTANT" | null;

// Uma lista por carregamento de página: abrir o editor em várias turmas não repete a consulta.
let eligibleCache: Promise<EligibleInstructor[]> | null = null;

function loadEligible() {
  eligibleCache ??= fetch("/api/admin/session-history/eligible-instructors", { cache: "no-store" })
    .then(async (response) => {
      const payload = await response.json().catch(() => ({})) as { instructors?: EligibleInstructor[]; message?: string };
      if (!response.ok || !Array.isArray(payload.instructors)) throw new Error(payload.message ?? "Não foi possível carregar os instrutores.");
      return payload.instructors;
    })
    .catch((error) => {
      eligibleCache = null;
      throw error;
    });
  return eligibleCache;
}

async function loadState(sessionId: string): Promise<HistoryWriteState> {
  const response = await fetch(`/api/admin/session-history/${sessionId}/state`, { cache: "no-store" });
  const payload = await response.json().catch(() => ({})) as { state?: HistoryWriteState; message?: string };
  if (!response.ok || !payload.state) throw new Error(payload.message ?? "Não foi possível carregar a turma.");
  return payload.state;
}

const normalize = (value: string) => value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

export type InstructorQuickEditProps = {
  sessionId: string;
  sessionLabel: string;
  instructors: HistoryInstructor[];
  revision: number | null;
  /** Salvou: instrutores e revisão novos. */
  onSaved: (instructors: HistoryInstructor[], revision: number) => void;
  /** Outro administrador mudou a turma: estado atual do banco. */
  onRefreshed: (instructors: HistoryInstructor[], revision: number) => void;
};

/**
 * Edição rápida dos instrutores de uma turma, sem sair da listagem.
 *
 * Popover no desktop, painel inferior no celular. A lista de elegíveis vem do
 * banco (ADMIN e INSTRUCTOR ativos). Quem já está vinculado continua na lista
 * mesmo desativado — marcado — e pode ficar sem impedir a edição dos demais.
 * Papel (responsável/apoio) é opcional. Remover exige motivo. Em conflito de
 * revisão, nada é sobrescrito: a lista atual aparece e a escolha fica para
 * revisar antes de salvar de novo.
 */
export function InstructorQuickEdit({ sessionId, sessionLabel, instructors, revision, onSaved, onRefreshed }: InstructorQuickEditProps) {
  const { notify } = useToast();
  const [open, setOpen] = useState(false);
  const [eligible, setEligible] = useState<EligibleInstructor[] | null>(null);
  const [base, setBase] = useState<{ instructors: HistoryInstructor[]; revision: number | null }>({ instructors, revision });
  const [selected, setSelected] = useState<Map<string, Role>>(new Map());
  const [search, setSearch] = useState("");
  const [reason, setReason] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);

  const start = async () => {
    setOpen(true);
    setBase({ instructors, revision });
    setSelected(new Map(instructors.map((item) => [item.userId, item.role])));
    setSearch("");
    setReason("");
    setError("");
    setConflict(false);
    setLoading(true);
    try {
      const [list, state] = await Promise.all([loadEligible(), revision === null ? loadState(sessionId) : Promise.resolve(null)]);
      setEligible(list);
      if (state) {
        setBase({ instructors: state.instructors, revision: state.revisions.instructors });
        setSelected(new Map(state.instructors.map((item) => [item.userId, item.role])));
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Não foi possível carregar os instrutores.");
    } finally {
      setLoading(false);
    }
  };

  const close = () => {
    if (saving) return;
    setOpen(false);
    triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Opções: elegíveis + quem já está vinculado (inclusive desativado, que não é elegível).
  const options = useMemo(() => {
    const byId = new Map<string, { userId: string; displayName: string; isActive: boolean; linked: boolean }>();
    for (const person of base.instructors) byId.set(person.userId, { userId: person.userId, displayName: person.displayName, isActive: person.isActive, linked: true });
    for (const person of eligible ?? []) if (!byId.has(person.userId)) byId.set(person.userId, { userId: person.userId, displayName: person.displayName, isActive: true, linked: false });
    const term = normalize(search.trim());
    return [...byId.values()]
      .filter((person) => !term || normalize(person.displayName).includes(term) || selected.has(person.userId))
      .sort((a, b) => Number(b.linked) - Number(a.linked) || a.displayName.localeCompare(b.displayName, "pt-BR"));
  }, [base.instructors, eligible, search, selected]);

  const desired = [...selected.entries()].map(([userId, role]) => ({ userId, role }));
  const changes = instructorChanges(base.instructors, desired);
  const hasChanges = changes.added.length + changes.removed.length + changes.roleChanged.length > 0;
  const needsReason = changes.removed.length > 0;
  const nameOf = (userId: string) => options.find((item) => item.userId === userId)?.displayName
    ?? base.instructors.find((item) => item.userId === userId)?.displayName ?? "Instrutor";

  const toggle = (userId: string) => {
    setSelected((current) => {
      if (current.has(userId)) return new Map([...current].filter(([key]) => key !== userId));
      if (current.size >= MAX_INSTRUCTORS) return current;
      return new Map(current).set(userId, base.instructors.find((item) => item.userId === userId)?.role ?? null);
    });
  };

  const save = async () => {
    if (base.revision === null) return;
    if (needsReason && reason.trim().length < REASON_MIN_LENGTH) {
      setError(`Informe o motivo da remoção (pelo menos ${REASON_MIN_LENGTH} caracteres).`);
      return;
    }
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`/api/admin/session-history/${sessionId}/instructors`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedRevision: base.revision, instructors: desired, reason: needsReason ? reason.trim() : null }),
      });
      const payload = await response.json().catch(() => ({})) as { revision?: number; message?: string; code?: string; state?: HistoryWriteState };
      if (response.ok && typeof payload.revision === "number") {
        const next = sortInstructors(desired.map(({ userId, role }) => {
          const known = base.instructors.find((item) => item.userId === userId);
          return { userId, role, displayName: known?.displayName ?? nameOf(userId), isActive: known ? known.isActive : true };
        }));
        onSaved(next, payload.revision);
        notify({ title: "Instrutores salvos", description: next.length ? next.map((item) => item.displayName).join(", ") : "A turma ficou sem instrutor." });
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (response.status === 409 && payload.state) {
        // Não sobrescreve: mostra a lista atual e mantém a escolha para revisar.
        setBase({ instructors: payload.state.instructors, revision: payload.state.revisions.instructors });
        onRefreshed(payload.state.instructors, payload.state.revisions.instructors);
        setConflict(true);
      }
      setError(payload.message ?? "Não foi possível salvar os instrutores.");
    } catch {
      setError("Sem conexão com o servidor. Nada foi salvo; tente de novo.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => (open ? close() : void start())}
        className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold text-lake ring-1 ring-inset ring-lake/25 transition hover:bg-lake/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lake"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`${instructors.length ? "Editar" : "Vincular"} instrutores — ${sessionLabel}`}
        data-history-edit-instructors={sessionId}
      >
        {instructors.length ? <Pencil className="size-3.5" aria-hidden /> : <UserPlus className="size-3.5" aria-hidden />}
        {instructors.length ? "Editar" : "Vincular"}
      </button>

      {open ? (
        <>
          <div className="fixed inset-0 z-[80] bg-ink/40 sm:hidden" aria-hidden onClick={close} />
          <div
            id={panelId}
            role="dialog"
            aria-modal="false"
            aria-label={`Instrutores — ${sessionLabel}`}
            className="fixed inset-x-0 bottom-0 z-[90] max-h-[85dvh] overflow-y-auto rounded-t-3xl bg-white p-5 shadow-soft sm:absolute sm:inset-x-auto sm:bottom-auto sm:left-0 sm:top-full sm:mt-2 sm:max-h-[32rem] sm:w-[22rem] sm:rounded-2xl sm:border sm:border-ink/10"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-sm font-semibold text-ink">Instrutores da turma</p>
                <p className="mt-0.5 text-xs text-ink/55">{sessionLabel}</p>
              </div>
              <button type="button" onClick={close} disabled={saving} className="grid size-8 place-items-center rounded-full text-ink/50 hover:bg-ink/5" aria-label="Fechar">
                <X className="size-4" aria-hidden />
              </button>
            </div>

            {loading ? (
              <p className="mt-4 flex items-center gap-2 text-sm text-ink/60" role="status"><Loader2 className="size-4 animate-spin" aria-hidden />Carregando instrutores…</p>
            ) : (
              <>
                {conflict ? (
                  <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900" role="alert" data-history-conflict>
                    <p className="font-semibold">A turma foi alterada por outro administrador.</p>
                    <p className="mt-1">Vinculados agora: {base.instructors.length ? base.instructors.map((item) => item.displayName).join(", ") : "nenhum"}. Sua escolha está abaixo; revise e salve de novo, ou cancele.</p>
                  </div>
                ) : null}

                {(eligible?.length ?? 0) > 6 ? (
                  <label className="mt-4 block">
                    <span className="sr-only">Buscar instrutor</span>
                    <span className="relative block">
                      <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink/40" aria-hidden />
                      <input value={search} onChange={(event) => setSearch(event.target.value)} className={cn(inputClass, "h-10 pl-9")} placeholder="Buscar por nome" maxLength={80} />
                    </span>
                  </label>
                ) : null}

                <ul className="mt-3 space-y-1" aria-label="Instrutores elegíveis">
                  {options.map((person) => {
                    const checked = selected.has(person.userId);
                    return (
                      <li key={person.userId} className={cn("rounded-xl px-2 py-1.5", checked && "bg-mist/50")}>
                        <div className="flex items-center gap-2">
                          <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-sm text-ink">
                            <input type="checkbox" className="size-4 accent-[#1f5f74]" checked={checked} onChange={() => toggle(person.userId)} disabled={saving} />
                            <span className="truncate">{person.displayName}</span>
                            {person.linked ? <span className="shrink-0 text-[11px] text-ink/45">vinculado</span> : null}
                            {person.isActive ? null : <span className="shrink-0 rounded-full bg-slate-100 px-1.5 text-[11px] text-slate-600">desativado</span>}
                          </label>
                          {checked ? (
                            <select
                              aria-label={`Papel de ${person.displayName} (opcional)`}
                              className="h-8 rounded-lg border border-ink/15 bg-white px-1.5 text-xs text-ink/75"
                              value={selected.get(person.userId) ?? ""}
                              onChange={(event) => setSelected((current) => new Map(current).set(person.userId, (event.target.value || null) as Role))}
                              disabled={saving}
                            >
                              <option value="">Sem papel</option>
                              <option value="LEAD">Responsável</option>
                              <option value="ASSISTANT">Apoio</option>
                            </select>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                  {options.length === 0 ? <li className="px-2 py-1.5 text-sm text-ink/55">{search ? "Ninguém com esse nome." : "Nenhum instrutor ativo cadastrado."}</li> : null}
                </ul>

                {needsReason ? (
                  <label className="mt-4 block">
                    <span className={labelClass}>Motivo da remoção</span>
                    <textarea
                      value={reason}
                      onChange={(event) => setReason(event.target.value)}
                      className={cn(textareaClass, "min-h-20")}
                      maxLength={500}
                      disabled={saving}
                      placeholder={`Ex.: escala trocada. Removendo: ${changes.removed.map(nameOf).join(", ")}`}
                    />
                  </label>
                ) : null}

                {error ? <p className={fieldErrorClass} role="alert">{error}</p> : null}

                <div className="mt-4 flex justify-end gap-2">
                  <Button type="button" size="sm" variant="ghost" onClick={close} disabled={saving}>Cancelar</Button>
                  <Button type="button" size="sm" onClick={save} disabled={saving || !hasChanges || base.revision === null}>
                    {saving ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Check className="size-4" aria-hidden />}
                    {saving ? "Salvando…" : "Salvar"}
                  </Button>
                </div>
              </>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
