"use client";

import { useEffect, useState } from "react";
import { Info } from "lucide-react";

import { HISTORY_REFRESH_KEY, readHistoryRefresh, type HistoryRefreshNote } from "@/lib/admin/session-history-detail";

/**
 * Aviso depois da releitura da listagem (edição de instrutores): o que foi
 * salvo e a posição da rolagem. Fica fora da lista para aparecer também quando
 * o recorte ficou vazio ou a página deixou de existir.
 */
export function HistoryRefreshNotice() {
  const [note, setNote] = useState<HistoryRefreshNote | null>(null);

  useEffect(() => {
    const stored = readHistoryRefresh(window.sessionStorage.getItem(HISTORY_REFRESH_KEY), window.location.href, Date.now());
    window.sessionStorage.removeItem(HISTORY_REFRESH_KEY);
    if (!stored) return;
    setNote(stored);
    window.scrollTo({ top: stored.scrollY });
  }, []);

  if (!note) return null;
  return (
    <div className="mt-6 flex items-start gap-2 rounded-2xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900" role="status" data-history-saved-note>
      <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
      <p>
        {note.message ? `${note.message} ` : "A turma foi alterada no banco enquanto você editava. "}
        A lista, os totais e a paginação foram lidos de novo do banco, com os mesmos filtros.
      </p>
    </div>
  );
}
