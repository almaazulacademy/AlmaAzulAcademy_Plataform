"use client";

import { useRef, useState } from "react";
import { CircleAlert, FileSpreadsheet, Info, Loader2 } from "lucide-react";

import { inputClass, labelClass } from "@/components/admin/form-styles";
import { RecoveryWorkbench } from "@/components/admin/history/recovery-workbench";
import { AdminEmptyState } from "@/components/admin/states";
import { Button } from "@/components/ui/button";
import { sendHistoryMutation } from "@/lib/admin/session-history-detail";
import { plural } from "@/lib/admin/session-history-recovery";
import {
  SESSION_HISTORY_SHEET_PATH,
  SHEET_MAX_BYTES,
  isSheetRecoverable,
  readSheetCsv,
  type SheetGroup,
  type SheetMatch,
  type SheetReading,
} from "@/lib/admin/session-history-sheet";
import { formatSessionDate } from "@/lib/sessions/date-time";
import { cn } from "@/lib/utils";

const GROUPS: Record<SheetGroup, { label: string; description: string }> = {
  EXACT: { label: "Correspondência exata", description: "Cada instrutor tem na planilha tantas turmas quanto as que houve no dia. Eles vêm como sugestão: confira antes de gravar." },
  PARTIAL: { label: "Correspondência parcial", description: "A planilha mostra quem trabalhou no dia, mas não em qual turma. Nada vem marcado: escolha quem participou." },
  DIVERGENT: { label: "Divergentes", description: "A planilha e o site não batem. O motivo aparece em cada experiência e nada vem marcado." },
  NO_ROW: { label: "Sem linha na planilha", description: "Tiveram reservas, mas a planilha não tem uma linha desse dia e tipo. O vínculo é feito na página da experiência." },
};

const monthOf = (startsAt: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit" }).format(new Date(startsAt));
const monthLabel = (month: string) => new Intl.DateTimeFormat("pt-BR", { timeZone: "UTC", month: "long", year: "numeric" }).format(new Date(`${month}-15T12:00:00Z`));
const options = (values: (string | null)[]) => [...new Set(values.filter((value): value is string => Boolean(value)))].sort((a, b) => a.localeCompare(b, "pt-BR"));

/** O Google exporta em UTF-8; o Excel antigo, em Windows-1252. */
function decode(bytes: ArrayBuffer) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return new TextDecoder("windows-1252").decode(bytes); }
}

type Loaded = { reading: SheetReading; match: SheetMatch; version: number };
const NO_FILTERS = { month: "", base: "", experience: "", instructor: "" };

/**
 * Arquivo → correspondência → lotes. O CSV é lido aqui, no navegador: só data,
 * instrutor, tipo, quantidade e número da linha vão para o servidor, e nada fica
 * guardado. Recarregar a página pede o arquivo de novo.
 */
export function SheetRecovery({ limit }: { limit: number }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [group, setGroup] = useState<SheetGroup>("EXACT");
  const [filters, setFilters] = useState(NO_FILTERS);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const match = async (reading: SheetReading) => {
    setLoading(true);
    setError("");
    const result = await sendHistoryMutation("/api/admin/session-history/instructor-sheet/match", "POST", { entries: reading.entries }, "rows");
    setLoading(false);
    if (result.kind !== "ok") {
      // Sem a lista atual não dá para continuar em cima da antiga.
      setLoaded(null);
      return setError(result.kind === "refused" && typeof result.body.message === "string" ? result.body.message : "Não foi possível cruzar a planilha agora. Envie o arquivo de novo.");
    }
    setLoaded((current) => ({ reading, match: result.body as unknown as SheetMatch, version: (current?.version ?? 0) + 1 }));
  };

  const read = async (file: File | undefined) => {
    if (input.current) input.current.value = "";
    if (!file) return;
    setLoaded(null);
    setFilters(NO_FILTERS);
    setGroup("EXACT");
    if (/\.xls[xm]?$/i.test(file.name)) return setError("Este arquivo é do Excel. Na aba “Aulas”, use Arquivo → Fazer download → CSV.");
    if (file.size > SHEET_MAX_BYTES) return setError("O arquivo é grande demais. Exporte só a aba “Aulas” em CSV.");
    const reading = readSheetCsv(decode(await file.arrayBuffer()));
    if (!reading.ok) return setError(reading.message);
    await match(reading.value);
  };

  const all = loaded?.match.rows ?? [];
  const inFilter = all.filter(({ row, people }) => (!filters.month || monthOf(row.startsAt) === filters.month)
    && (!filters.base || row.baseName === filters.base)
    && (!filters.experience || row.experienceTitle === filters.experience)
    && (!filters.instructor || people.some((person) => person.displayName === filters.instructor)));
  const visible = inFilter.filter((item) => item.group === group);
  const select = (name: keyof typeof NO_FILTERS, label: string, every: string, values: string[], text: (value: string) => string = (value) => value) => (
    <label>
      <span className={labelClass}>{label}</span>
      <select value={filters[name]} onChange={(event) => setFilters((current) => ({ ...current, [name]: event.target.value }))} className={inputClass}>
        <option value="">{every}</option>
        {values.map((value) => <option key={value} value={value}>{text(value)}</option>)}
      </select>
    </label>
  );

  return (
    <div className="mt-8" aria-busy={loading}>
      <section className="rounded-3xl border border-ink/10 bg-white p-5 sm:p-6" aria-labelledby="arquivo-da-planilha">
        <h2 id="arquivo-da-planilha" className="flex items-center gap-2 text-sm font-semibold"><FileSpreadsheet className="size-4 text-lake" aria-hidden />Planilha de controle</h2>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-ink/60">Abra a aba “Aulas” e use Arquivo → Fazer download → CSV. Só data, instrutor, tipo, quantidade e número da linha saem do seu computador. Nomes de alunos e valores não são enviados.</p>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button type="button" size="sm" variant={loaded ? "outline" : "default"} disabled={loading} onClick={() => input.current?.click()}>
            {loading ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <FileSpreadsheet className="size-4" aria-hidden />}{loaded ? "Trocar arquivo" : "Escolher arquivo CSV"}
          </Button>
          <input ref={input} type="file" accept=".csv,text/csv" className="sr-only" tabIndex={-1} aria-label="Arquivo CSV da aba Aulas" onChange={(event) => void read(event.target.files?.[0])} data-sheet-file />
          {loaded ? <p className="text-sm text-ink/60" role="status">{plural(loaded.reading.entries.length, "linha lida", "linhas lidas")}, de {formatSessionDate(`${loaded.reading.from}T15:00:00Z`)} a {formatSessionDate(`${loaded.reading.to}T15:00:00Z`)}.</p> : null}
        </div>
        {error ? <p className="mt-4 flex items-start gap-2 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-900" role="alert"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{error}</p> : null}
        {loaded && (loaded.reading.incomplete.length > 0 || loaded.match.unknownNames.length > 0) ? (
          <div className="mt-4 flex items-start gap-2 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900" data-sheet-warnings>
            <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
            <div className="space-y-1">
              {loaded.reading.incomplete.length > 0 ? <p>{plural(loaded.reading.incomplete.length, "linha incompleta foi ignorada", "linhas incompletas foram ignoradas")}: {loaded.reading.incomplete.slice(0, 20).join(", ")}{loaded.reading.incomplete.length > 20 ? "…" : ""}.</p> : null}
              {loaded.match.unknownNames.length > 0 ? <p>Sem conta correspondente no site: {loaded.match.unknownNames.join(", ")}. Não podem ser vinculados.</p> : null}
            </div>
          </div>
        ) : null}
      </section>

      {loaded ? (
        <>
          <div className="mt-6 grid gap-4 rounded-3xl border border-ink/10 bg-white p-5 sm:grid-cols-2 sm:p-6 xl:grid-cols-4" role="group" aria-label="Filtros da planilha">
            {select("month", "Período", "Todo o histórico", options(all.map((item) => monthOf(item.row.startsAt))).reverse(), monthLabel)}
            {select("base", "Base", "Todas as bases", options(all.map((item) => item.row.baseName)))}
            {select("experience", "Experiência", "Todas", options(all.map((item) => item.row.experienceTitle)))}
            {select("instructor", "Instrutor", "Todos", options(all.flatMap((item) => item.people.map((person) => person.displayName))))}
          </div>
          <div className="mt-6 grid grid-cols-2 gap-3 xl:grid-cols-4" role="group" aria-label="Correspondência com a planilha">
            {(Object.keys(GROUPS) as SheetGroup[]).map((item) => (
              <button
                key={item}
                type="button"
                aria-pressed={item === group}
                onClick={() => setGroup(item)}
                data-sheet-group={item}
                className={cn("flex h-full flex-col justify-between gap-2 rounded-3xl border p-4 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lake", item === group ? "border-ink bg-ink text-white" : "border-ink/10 bg-white text-ink hover:border-ink/30")}
              >
                <span className={cn("text-sm font-medium", item === group ? "text-white/80" : "text-ink/60")}>{GROUPS[item].label}</span>
                <span className="text-2xl font-semibold tracking-tight">{inFilter.filter((row) => row.group === item).length.toLocaleString("pt-BR")}</span>
              </button>
            ))}
          </div>
          <p className="mt-4 max-w-3xl text-sm leading-6 text-ink/60">{GROUPS[group].description}</p>
          <p className="mt-1 text-sm text-ink/55">Fora desta lista: {plural(loaded.match.linked, "experiência já com instrutor", "experiências já com instrutor")} e {loaded.match.withoutBookings.toLocaleString("pt-BR")} sem reservas ou não realizadas.</p>
          {visible.length === 0
            ? <div className="mt-6"><AdminEmptyState title="Nenhuma experiência neste grupo" description="Escolha outro grupo ou ajuste os filtros." /></div>
            : <RecoveryWorkbench key={[loaded.version, group, ...Object.values(filters)].join("|")} rows={visible} selectable={isSheetRecoverable(group)} limit={limit} returnPath={SESSION_HISTORY_SHEET_PATH} sheet={loaded.reading.entries} onContinue={() => void match(loaded.reading)} />}
        </>
      ) : null}
    </div>
  );
}
