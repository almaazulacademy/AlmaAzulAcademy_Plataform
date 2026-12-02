"use client";

import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";

import { labelClass, textareaClass } from "@/components/admin/form-styles";
import { Button } from "@/components/ui/button";
import type { Check, HomologationSummary, Slot, SlotState, Verdict } from "@/lib/admin/infinitepay-homologation";

const VERDICT_LABELS: Record<Verdict, string> = { PENDENTE: "Pendente", APROVADO: "Aprovado", REPROVADO: "Reprovado", INCONCLUSIVO: "Inconclusivo" };
const VERDICT_STYLES: Record<Verdict, string> = {
  PENDENTE: "bg-mist text-ink/70",
  APROVADO: "bg-emerald-100 text-emerald-900",
  REPROVADO: "bg-red-100 text-red-900",
  INCONCLUSIVO: "bg-amber-100 text-amber-900",
};
const MODE_LABELS = { SEM_CHAVE: "sem a chave", COM_CHAVE: "com a chave", CONTROLE: "controle (slug trocado)" } as const;

function time(value?: string) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "medium" }) : value;
}
function plusMinute(value?: string) {
  return value ? time(new Date(Date.parse(value) + 60_000).toISOString()) : "—";
}

type Post = (body: Record<string, unknown>) => Promise<void>;

/** Uma tela, um teste por cartão. Nenhum botão paga nada: só cria link, consulta ou anota. */
export function InfinitePayHomologationPanel({ summary, notice }: { summary: HomologationSummary; notice: string | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(notice);
  const slots = summary.slots;

  const post = (key: string): Post => async (body) => {
    if (busy) return;
    setBusy(key);
    try {
      const response = await fetch("/api/admin/homologacao-infinitepay", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, nonce: crypto.randomUUID() }),
      });
      const payload = (await response.json().catch(() => ({}))) as { message?: string };
      setMessage(payload.message ?? (response.ok ? "Feito." : "Não foi possível concluir."));
      router.refresh();
    } catch {
      setMessage("Sem conexão. Nada foi alterado; tente de novo.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mt-8 space-y-5">
      <section className="rounded-3xl border border-ink/10 bg-white p-5 text-sm leading-6 text-ink/75">
        <p><strong className="text-ink">Como funciona.</strong> Você abre os links aqui mesmo, neste navegador (é ele que volta para esta página depois do pagamento). Valor fixo: <strong>R$ 1,00</strong>. No máximo dois pagamentos (T3 e T4), cada um com sua autorização. Nunca pague um link duas vezes nem um link de outro teste.</p>
        <p className="mt-2 text-ink/55">Chamadas à InfinitePay nas últimas 24 h: {summary.callsToday} de {summary.limits.gatewayCallsPerDay}. Ao terminar, peça para desligar a homologação.</p>
      </section>
      {message ? <p role="status" className="rounded-2xl bg-lake/10 px-4 py-3 text-sm text-ink">{message}</p> : null}

      <TestCard slot="t1" state={slots.t1} title="T1 — Criar link protegido" money={false} post={post("t1")} busy={busy}
        goal="A InfinitePay aceita o pedido com pagamento único e validade de 60 minutos."
        steps={<><li>Toque em <em>Preparar link</em>.</li><li>Aprova se aparecer um link e o status 200 ou 201.</li><li><strong>Não pague este link.</strong> Ele serve para o T2.</li></>}>
        <LinkBlock link={slots.t1.link} doNotPay />
        <ActionButton label="Preparar link do T1" disabled={Boolean(slots.t1.link?.url)} busy={busy === "t1"} onClick={() => post("t1")({ action: "criar", test: "t1" })} />
      </TestCard>

      <TestCard slot="t2" state={slots.t2} title="T2 — Repetir o mesmo pedido" money={false} post={post("t2")} busy={busy}
        goal="Saber se a InfinitePay devolve o mesmo link para um pedido idêntico (o site faz isso depois de um timeout)."
        steps={<><li>Toque em <em>Repetir pedido</em>.</li><li>Mesmo link ou link diferente: os dois são aceitáveis; vale registrar qual foi.</li><li>Reprova só se der erro.</li></>}>
        <Repeats state={slots.t2} />
        <ActionButton label="Repetir pedido do T1" disabled={!slots.t1.link?.url} busy={busy === "t2"} onClick={() => post("t2")({ action: "repetir" })} />
      </TestCard>

      <TestCard slot="t2b" state={slots.t2b} title="T2b — Mesmo pedido com validade 1 min maior" money={false} post={post("t2b")} busy={busy}
        goal="Confirmar que um pedido diferente gera um link diferente."
        steps={<><li>Toque em <em>Variar validade</em>.</li><li>Esperado: link diferente do T1. Não pague.</li></>}>
        <Repeats state={slots.t2b} />
        <ActionButton label="Variar validade" disabled={!slots.t1.link?.url} busy={busy === "t2b"} onClick={() => post("t2b")({ action: "variar" })} />
      </TestCard>

      <TestCard slot="t5" state={slots.t5} title="T5 — Link vencido" money={false} post={post("t5")} busy={busy}
        goal="Um link vencido não aceita pagamento."
        steps={<><li>Toque em <em>Preparar link</em> (vale 3 minutos).</li><li>Espere até o horário indicado e só então abra o link.</li><li>Aprova se não der para gerar Pix nem digitar cartão. <strong>Não pague em hipótese nenhuma.</strong></li></>}>
        <LinkBlock link={slots.t5.link} doNotPay openAfter={plusMinute(slots.t5.link?.validUntil)} />
        <ActionButton label="Preparar link do T5" disabled={Boolean(slots.t5.link?.url)} busy={busy === "t5"} onClick={() => post("t5")({ action: "criar", test: "t5" })} />
      </TestCard>

      <FinancialCard slot="t3" state={slots.t3} post={post("t3")} busy={busy} title="T3 — Pagamento único (💰 R$ 1,00)"
        goal="O link aceita um pagamento e bloqueia o segundo."
        steps={<><li>Autorize e prepare o link.</li><li>Abra o link e pague <strong>uma vez</strong>, com Pix de R$ 1,00. Ao terminar, toque em continuar: o navegador volta para cá e a consulta acontece sozinha.</li><li>Abra o mesmo link de novo e veja se ele deixa iniciar outra cobrança. <strong>Se deixar gerar outro Pix ou digitar cartão, PARE e não pague</strong> — isso já reprova.</li><li>Anote o que viu.</li></>} />

      <FinancialCard slot="t4" state={slots.t4} post={post("t4")} busy={busy} title="T4 — Pix gerado antes do vencimento e pago depois (💰 até R$ 1,00)"
        goal="Descobrir, sem presumir, o que acontece: recusado, aceito e reconhecido, ou aceito e não reconhecido."
        steps={<><li>Só com a sua autorização específica para este teste.</li><li>Prepare o link (vale 5 minutos), abra e gere o Pix já. <strong>Não pague ainda.</strong></li><li>Pague o Pix só depois do horário indicado (1 min após o vencimento).</li><li>Anote: o banco recusou? foi aceito e a consulta mostra pago? saiu dinheiro e nada aparece? No último caso, não pague de novo.</li></>}
        payAfter={plusMinute(slots.t4.link?.validUntil)} />

      <TestCard slot="t6" state={slots.t6} title="T6 — Consultas coerentes" money={false} post={post("t6")} busy={busy}
        goal="A consulta da InfinitePay é coerente: pago com R$ 1,00; slug errado dá não pago; com e sem a chave, a mesma resposta."
        steps={<><li>Depende do pagamento do T3.</li><li>Toque nas três consultas.</li></>}>
        <Checks checks={slots.t6.checks} />
        <div className="flex flex-wrap gap-2">
          {(["SEM_CHAVE", "COM_CHAVE", "CONTROLE"] as const).map((mode) => (
            <ActionButton key={mode} label={`Consultar ${MODE_LABELS[mode]}`} disabled={!slots.t3.payment} busy={busy === "t6"} onClick={() => post("t6")({ action: "consultar", target: "t3", record: "t6", mode })} />
          ))}
        </div>
      </TestCard>

      <TestCard slot="t7" state={slots.t7} title="T7 — Estorno" money={false} post={post("t7")} busy={busy}
        goal="Devolver os pagamentos de teste e registrar o que a consulta passa a dizer."
        steps={<><li>No app InfinitePay, em Suas vendas, estorne o T3 e o T4 (se houve): R$ 1,00, descrição “Homologação 4B”.</li><li>Uns 10 minutos depois, consulte de novo.</li><li>Na conciliação do mês, marque como “homologação 4B, estornada”.</li></>}>
        <Checks checks={slots.t7.checks} />
        <div className="flex flex-wrap gap-2">
          <ActionButton label="Consultar T3 após estorno" disabled={!slots.t3.payment} busy={busy === "t7"} onClick={() => post("t7")({ action: "consultar", target: "t3", record: "t7", mode: "SEM_CHAVE" })} />
          <ActionButton label="Consultar T4 após estorno" disabled={!slots.t4.payment} busy={busy === "t7"} onClick={() => post("t7")({ action: "consultar", target: "t4", record: "t7", mode: "SEM_CHAVE" })} />
        </div>
      </TestCard>
    </div>
  );
}

function TestCard({ slot, state, title, goal, steps, money, children, post, busy }: { slot: Slot; state: SlotState; title: string; goal: string; steps: ReactNode; money: boolean; children?: ReactNode; post: Post; busy: string | null }) {
  return (
    <section id={slot} className={`rounded-3xl border bg-white p-5 ${money ? "border-amber-300" : "border-ink/10"}`} aria-label={title}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <h2 className="text-base font-semibold text-ink">{title}</h2>
        <span className={`w-fit shrink-0 rounded-full px-3 py-1 text-xs font-semibold ${VERDICT_STYLES[state.verdict]}`}>{VERDICT_LABELS[state.verdict]}</span>
      </div>
      <p className="mt-1 text-sm leading-6 text-ink/65">{goal}</p>
      <ol className="mt-3 list-decimal space-y-1 pl-5 text-sm leading-6 text-ink/80">{steps}</ol>
      <div className="mt-4 space-y-3">{children}</div>
      <NoteForm slot={slot} state={state} post={post} busy={busy === slot} />
    </section>
  );
}

function FinancialCard({ slot, state, title, goal, steps, post, busy, payAfter }: { slot: "t3" | "t4"; state: SlotState; title: string; goal: string; steps: ReactNode; post: Post; busy: string | null; payAfter?: string }) {
  const [authorized, setAuthorized] = useState(false);
  const [typed, setTyped] = useState("");
  return (
    <TestCard slot={slot} state={state} title={title} goal={goal} steps={steps} money post={post} busy={busy}>
      {!state.link?.url ? (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4">
          <p className="text-sm font-semibold text-amber-950">Este teste envolve dinheiro real. Ele só começa com a sua autorização.</p>
          <label className="mt-3 flex items-start gap-2 text-sm text-amber-950">
            <input type="checkbox" className="mt-1" checked={authorized} onChange={(event) => setAuthorized(event.target.checked)} />
            Autorizo um pagamento de R$ 1,00, feito por mim, neste teste.
          </label>
          <label className="mt-3 block text-sm text-amber-950">
            Digite AUTORIZO para liberar o link:
            <input value={typed} onChange={(event) => setTyped(event.target.value)} className="mt-1 h-10 w-full rounded-xl border border-amber-300 bg-white px-3 text-sm sm:w-48" autoComplete="off" />
          </label>
          <ActionButton className="mt-3" label="Preparar link" disabled={!authorized || typed !== "AUTORIZO"} busy={busy === slot} onClick={() => post({ action: "criar", test: slot, confirmation: typed })} />
        </div>
      ) : null}
      <LinkBlock link={state.link} payAfter={payAfter} />
      {state.payment ? <p className="text-sm text-ink/75">Pagamento recebido de volta em {time(state.payment.returnedAt)} ({state.payment.captureMethod || "meio não informado"}). Os identificadores ficam guardados cifrados para consulta e estorno.</p> : null}
      <Checks checks={state.checks} />
      <ActionButton label="Consultar de novo" disabled={!state.payment} busy={busy === slot} onClick={() => post({ action: "consultar", target: slot, record: slot, mode: "SEM_CHAVE" })} />
    </TestCard>
  );
}

function LinkBlock({ link, doNotPay, openAfter, payAfter }: { link?: SlotState["link"]; doNotPay?: boolean; openAfter?: string; payAfter?: string }) {
  if (!link) return null;
  return (
    <div className="rounded-2xl bg-mist/60 p-4 text-sm leading-6 text-ink/80">
      <p>Resposta da InfinitePay: <strong>HTTP {link.http || "sem resposta"}</strong>{link.error ? ` (${link.error})` : ""} · R$ 1,00 · vale até <strong>{time(link.validUntil)}</strong></p>
      <p className="text-ink/55">Proteção enviada: pagamento único e validade de {link.minutes} min. Campos da resposta: {link.responseFields?.join(", ") || "—"}</p>
      {link.url ? (
        <p className="mt-2 break-all">
          <a href={link.url} target="_blank" rel="noopener noreferrer" className="font-semibold text-lake underline">Abrir link de pagamento</a>
          {doNotPay ? <span className="ml-2 font-semibold text-red-700">Não pague.</span> : null}
        </p>
      ) : null}
      {openAfter ? <p className="mt-1 font-semibold text-ink">Abra só depois de {openAfter}.</p> : null}
      {payAfter ? <p className="mt-1 font-semibold text-amber-900">Gere o Pix agora; pague só depois de {payAfter}.</p> : null}
    </div>
  );
}

function Repeats({ state }: { state: SlotState }) {
  if (!state.repeats?.length) return null;
  return (
    <ul className="space-y-1 text-sm text-ink/80">
      {state.repeats.map((item) => (
        <li key={item.at}>{time(item.at)}: HTTP {item.http || "sem resposta"} — {item.url ? (item.sameLinkAsT1 ? "mesmo link do T1" : "link diferente do T1") : "sem link"} · pedido {item.identicalBody ? "idêntico" : "alterado"} · validade {time(item.validUntil)}</li>
      ))}
    </ul>
  );
}

function Checks({ checks }: { checks?: Check[] }) {
  if (!checks?.length) return null;
  return (
    <ul className="space-y-1 text-sm text-ink/80">
      {checks.map((item) => (
        <li key={`${item.at}-${item.mode}`} className={item.error === "SEGUNDA_TRANSACAO_NO_MESMO_LINK" ? "font-semibold text-red-700" : undefined}>
          {time(item.at)} · {item.target.toUpperCase()} {MODE_LABELS[item.mode]}: {item.error === "SEGUNDA_TRANSACAO_NO_MESMO_LINK"
            ? "segunda transação no mesmo link"
            : `HTTP ${item.http || "sem resposta"} · paid=${String(item.paid)} · amount=${String(item.amount)} · paid_amount=${String(item.paidAmount)}${item.error ? ` · ${item.error}` : ""}`}
        </li>
      ))}
    </ul>
  );
}

function NoteForm({ slot, state, post, busy }: { slot: Slot; state: SlotState; post: Post; busy: boolean }) {
  const [verdict, setVerdict] = useState<Verdict>(state.verdict);
  const [note, setNote] = useState(state.note);
  return (
    <form
      className="mt-4 border-t border-ink/10 pt-4"
      onSubmit={(event) => { event.preventDefault(); void post({ action: "anotar", slot, verdict, note }); }}
    >
      <div className="grid gap-3 sm:grid-cols-[12rem_1fr]">
        <label className="text-sm">
          <span className={labelClass}>Situação</span>
          <select value={verdict} onChange={(event) => setVerdict(event.target.value as Verdict)} className="h-11 w-full rounded-2xl border border-ink/15 bg-white px-3 text-sm">
            {Object.entries(VERDICT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="text-sm">
          <span className={labelClass}>Observação (sem dados pessoais)</span>
          <textarea value={note} maxLength={280} onChange={(event) => setNote(event.target.value)} className={`${textareaClass} min-h-20`} />
        </label>
      </div>
      <div className="mt-2 flex items-center justify-between gap-3">
        <span className="text-xs text-ink/50">{state.noteAt ? `Anotado em ${time(state.noteAt)}` : "Ainda sem anotação"}</span>
        <Button type="submit" size="sm" variant="outline" disabled={busy}>{busy ? "Salvando…" : "Salvar anotação"}</Button>
      </div>
    </form>
  );
}

function ActionButton({ label, onClick, disabled, busy, className }: { label: string; onClick: () => void; disabled?: boolean; busy: boolean; className?: string }) {
  return (
    <Button type="button" size="sm" className={className} disabled={disabled || busy} onClick={onClick}>
      {busy ? "Aguarde…" : label}
    </Button>
  );
}
