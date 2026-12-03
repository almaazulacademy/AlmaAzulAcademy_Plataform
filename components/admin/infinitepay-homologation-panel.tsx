"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { labelClass, textareaClass } from "@/components/admin/form-styles";
import { Button } from "@/components/ui/button";
import type { Check, HomologationSummary, LinkTest, Prepared, SendStatus, Slot, SlotState, Verdict } from "@/lib/admin/infinitepay-homologation";
import { createTabSync, runExclusive, type TabSync } from "@/lib/admin/infinitepay-homologation-tabs";

const ACTION_URL = "/admin/homologacao-infinitepay/acao";
const VERDICT_LABELS: Record<Verdict, string> = { PENDENTE: "Pendente", APROVADO: "Aprovado", REPROVADO: "Reprovado", INCONCLUSIVO: "Inconclusivo" };
const VERDICT_STYLES: Record<Verdict, string> = {
  PENDENTE: "bg-mist text-ink/70",
  APROVADO: "bg-emerald-100 text-emerald-900",
  REPROVADO: "bg-red-100 text-red-900",
  INCONCLUSIVO: "bg-amber-100 text-amber-900",
};
const MODE_LABELS = { SEM_CHAVE: "sem a chave", COM_CHAVE: "com a chave", CONTROLE: "controle (slug trocado)" } as const;
const OUTCOME_LABELS = { SUCESSO: "link criado", DEFINITIVA: "recusado pela InfinitePay (nenhum link)", INCONCLUSIVA: "resultado desconhecido" } as const;

function time(value?: number | string | null) {
  if (value === undefined || value === null || value === "") return "—";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "medium" }) : String(value);
}
function plusMinute(value?: string) {
  return value ? time(Date.parse(value) + 60_000) : "—";
}
const createdUrl = (link?: Prepared) => link?.attempts.find((item) => item.outcome === "SUCESSO")?.url ?? null;

type Post = (body: Record<string, unknown>) => Promise<{ ok: boolean; payload: Record<string, unknown> }>;

/**
 * Uma tela, um cartão por teste. Nenhum botão paga nada: só prepara e envia
 * pedidos de link, consulta e anota. Uma operação por vez, também entre abas.
 */
export function InfinitePayHomologationPanel({ summary, notice }: { summary: HomologationSummary; notice: string | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(notice);
  const slots = summary.slots;
  const locked = summary.health === "INCONSISTENTE";

  // Um canal por página; fechado (e o ouvinte removido) ao sair.
  const tabs = useRef<TabSync | null>(null);
  useEffect(() => {
    const sync = createTabSync(() => router.refresh());
    tabs.current = sync;
    return () => { sync.close(); if (tabs.current === sync) tabs.current = null; };
  }, [router]);

  const send = async (body: Record<string, unknown>) => {
    const response = await fetch(ACTION_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, nonce: crypto.randomUUID() }),
      redirect: "manual",
    });
    const isJson = (response.headers.get("content-type") ?? "").includes("application/json");
    if (!isJson) return { ok: false, payload: { message: "Sessão expirada. Entre de novo no painel e volte a esta página." } };
    return { ok: response.ok, payload: (await response.json().catch(() => ({}))) as Record<string, unknown> };
  };

  /** Uma operação por vez: trava nesta aba e, quando o navegador permite, entre abas. */
  const run = (key: string, work: () => Promise<string | undefined>) => async () => {
    if (busy) return;
    setBusy(key);
    const job = async () => {
      try {
        setMessage((await work()) ?? null);
      } catch {
        setMessage("Sem conexão. Se havia um envio em andamento, o resultado é desconhecido: recarregue a página antes de tentar de novo.");
      } finally {
        router.refresh();
        tabs.current?.notify();
        setBusy(null);
      }
    };
    await runExclusive(job, () => { setMessage("Outra aba está fazendo uma operação da homologação. Use uma aba só."); setBusy(null); });
  };
  const post: Post = (body) => send(body);
  const simple = (key: string, body: Record<string, unknown>) => run(key, async () => String((await post(body)).payload.message ?? "Feito."));

  return (
    <div className="mt-8 space-y-5">
      <section className="rounded-3xl border border-ink/10 bg-white p-5 text-sm leading-6 text-ink/75">
        <p><strong className="text-ink">Use uma aba só.</strong> Abra os links aqui mesmo, neste navegador: é ele que volta para esta página depois do pagamento. Valor fixo: <strong>R$ 1,00</strong>. No máximo dois pagamentos (T3 e T4), cada um com sua autorização. Nunca pague um link duas vezes nem um link de outro teste.</p>
        <p className="mt-2 text-ink/55">Chamadas à InfinitePay nesta sessão: {summary.calls} de {summary.limits.gatewayCallsPerSession} (contagem deste navegador; não é um limite global). Sessão vence em {time(summary.expiresAt)}. Ao terminar, peça para desligar a homologação.</p>
      </section>
      {message ? <p role="status" className="rounded-2xl bg-lake/10 px-4 py-3 text-sm text-ink">{message}</p> : null}
      {locked ? <ResetPanel problems={summary.problems} busy={busy === "reset"} onReset={(confirmation, checked) => simple("reset", { action: "reiniciar", confirmation, checked })()} /> : null}

      <fieldset disabled={locked} className="space-y-5 disabled:opacity-60">
        <TestCard slot="t1" state={slots.t1} title="T1 — Criar link protegido" money={false} post={post} run={run} busy={busy}
          goal="A InfinitePay aceita o pedido com pagamento único e validade de 60 minutos."
          steps={<><li>Toque em <em>Preparar e enviar</em>.</li><li>Aprova se aparecer “link criado”.</li><li><strong>Não pague este link.</strong> Ele serve para o T2.</li></>}>
          <LinkFlow test="t1" state={slots.t1} status={summary.sendStatus.t1} run={run} post={post} busy={busy} doNotPay />
        </TestCard>

        <TestCard slot="t2" state={slots.t2} title="T2 — Repetir o mesmo pedido" money={false} post={post} run={run} busy={busy}
          goal="Saber se a InfinitePay devolve o mesmo link para um pedido idêntico (o site faz isso depois de um timeout)."
          steps={<><li>Toque em <em>Repetir pedido</em>.</li><li>Mesmo link ou link diferente: os dois são aceitáveis; vale registrar qual foi.</li><li>Reprova só se der erro.</li></>}>
          <Repeats state={slots.t2} />
          <ActionButton label="Repetir pedido do T1" disabled={!createdUrl(slots.t1.link)} busy={busy === "t2"} onClick={simple("t2", { action: "repetir" })} />
        </TestCard>

        <TestCard slot="t2b" state={slots.t2b} title="T2b — Mesmo pedido com validade 1 min maior" money={false} post={post} run={run} busy={busy}
          goal="Confirmar que um pedido diferente gera um link diferente."
          steps={<><li>Toque em <em>Variar validade</em>.</li><li>Esperado: link diferente do T1. Não pague.</li></>}>
          <Repeats state={slots.t2b} />
          <ActionButton label="Variar validade" disabled={!createdUrl(slots.t1.link)} busy={busy === "t2b"} onClick={simple("t2b", { action: "variar" })} />
        </TestCard>

        <TestCard slot="t5" state={slots.t5} title="T5 — Link vencido" money={false} post={post} run={run} busy={busy}
          goal="Um link vencido não aceita pagamento."
          steps={<><li>Toque em <em>Preparar e enviar</em> (vale cerca de 3 minutos).</li><li>Espere até o horário indicado e só então abra o link.</li><li>Aprova se não der para gerar Pix nem digitar cartão. <strong>Não pague em hipótese nenhuma.</strong></li></>}>
          <LinkFlow test="t5" state={slots.t5} status={summary.sendStatus.t5} run={run} post={post} busy={busy} doNotPay openAfter={plusMinute(slots.t5.link?.validUntil)} />
        </TestCard>

        <TestCard slot="t3" state={slots.t3} title="T3 — Pagamento único (💰 R$ 1,00)" money post={post} run={run} busy={busy}
          goal="O link aceita um pagamento e bloqueia o segundo."
          steps={<><li>Autorize e prepare o link.</li><li>Abra o link e pague <strong>uma vez</strong>, com Pix de R$ 1,00. Ao terminar, toque em continuar: o navegador volta para cá e a consulta acontece sozinha.</li><li>Abra o mesmo link de novo e veja se ele deixa iniciar outra cobrança. <strong>Se deixar gerar outro Pix ou digitar cartão, PARE e não pague</strong> — isso já reprova.</li><li>Anote o que viu.</li></>}>
          <LinkFlow test="t3" state={slots.t3} status={summary.sendStatus.t3} run={run} post={post} busy={busy} financial />
        </TestCard>

        <TestCard slot="t4" state={slots.t4} title="T4 — Pix gerado antes do vencimento e pago depois (💰 até R$ 1,00)" money post={post} run={run} busy={busy}
          goal="Descobrir, sem presumir, o que acontece: recusado, aceito e reconhecido, ou aceito e não reconhecido."
          steps={<><li>Só com a sua autorização específica para este teste.</li><li>Prepare o link (vale cerca de 5 minutos), abra e gere o Pix já. <strong>Não pague ainda.</strong></li><li>Pague o Pix só depois do horário indicado (1 min após o vencimento).</li><li>Anote: o banco recusou? foi aceito e a consulta mostra pago? saiu dinheiro e nada aparece? No último caso, não pague de novo.</li></>}>
          <LinkFlow test="t4" state={slots.t4} status={summary.sendStatus.t4} run={run} post={post} busy={busy} financial payAfter={plusMinute(slots.t4.link?.validUntil)} />
        </TestCard>

        <TestCard slot="t6" state={slots.t6} title="T6 — Consultas coerentes" money={false} post={post} run={run} busy={busy}
          goal="A consulta da InfinitePay é coerente: pago com R$ 1,00; slug errado dá não pago; com e sem a chave, a mesma resposta."
          steps={<><li>Depende do retorno do pagamento do T3.</li><li>Toque nas três consultas.</li></>}>
          <Checks checks={slots.t6.checks} />
          <div className="flex flex-wrap gap-2">
            {(["SEM_CHAVE", "COM_CHAVE", "CONTROLE"] as const).map((mode) => (
              <ActionButton key={mode} label={`Consultar ${MODE_LABELS[mode]}`} disabled={!slots.t3.payment} busy={busy === `t6-${mode}`} onClick={simple(`t6-${mode}`, { action: "consultar", target: "t3", record: "t6", mode })} />
            ))}
          </div>
        </TestCard>

        <TestCard slot="t7" state={slots.t7} title="T7 — Estorno" money={false} post={post} run={run} busy={busy}
          goal="Devolver os pagamentos de teste e registrar o que a consulta passa a dizer."
          steps={<><li>No app InfinitePay, em Suas vendas, estorne o T3 e o T4 (se houve): R$ 1,00, descrição “Homologação 4B”.</li><li>Uns 10 minutos depois, consulte de novo.</li><li>Na conciliação do mês, marque como “homologação 4B, estornada”.</li></>}>
          <Checks checks={slots.t7.checks} />
          <div className="flex flex-wrap gap-2">
            <ActionButton label="Consultar T3 após estorno" disabled={!slots.t3.payment} busy={busy === "t7-t3"} onClick={simple("t7-t3", { action: "consultar", target: "t3", record: "t7", mode: "SEM_CHAVE" })} />
            <ActionButton label="Consultar T4 após estorno" disabled={!slots.t4.payment} busy={busy === "t7-t4"} onClick={simple("t7-t4", { action: "consultar", target: "t4", record: "t7", mode: "SEM_CHAVE" })} />
          </div>
        </TestCard>
      </fieldset>
    </div>
  );
}

type Run = (key: string, work: () => Promise<string | undefined>) => () => Promise<void>;

function ResetPanel({ problems, busy, onReset }: { problems: string[]; busy: boolean; onReset: (confirmation: string, checked: boolean) => void }) {
  const [checked, setChecked] = useState(false);
  const [typed, setTyped] = useState("");
  return (
    <section className="rounded-3xl border border-red-300 bg-red-50 p-5" role="alert">
      <h2 className="text-sm font-semibold text-red-950">O registro da homologação está inconsistente</h2>
      <ul className="mt-2 list-disc pl-5 text-sm leading-6 text-red-900">{problems.map((item) => <li key={item}>{item}</li>)}</ul>
      <p className="mt-2 text-sm leading-6 text-red-900">Nada pode ser feito até reiniciar. <strong>Antes, confira em Suas vendas (InfinitePay) se há links ou pagamentos de “Homologação 4B”</strong>, principalmente do T3 e do T4: reiniciar não apaga nada na InfinitePay, e links já emitidos continuam valendo até vencer.</p>
      <label className="mt-3 flex items-start gap-2 text-sm text-red-950">
        <input type="checkbox" className="mt-1" checked={checked} onChange={(event) => setChecked(event.target.checked)} />
        Conferi Suas vendas e sei quais links e pagamentos de homologação já existem.
      </label>
      <label className="mt-3 block text-sm text-red-950">
        Digite REINICIAR:
        <input value={typed} onChange={(event) => setTyped(event.target.value)} className="mt-1 h-10 w-full rounded-xl border border-red-300 bg-white px-3 text-sm sm:w-48" autoComplete="off" />
      </label>
      <ActionButton className="mt-3" label="Reiniciar homologação" disabled={!checked || typed !== "REINICIAR"} busy={busy} onClick={() => onReset(typed, checked)} />
    </section>
  );
}

function TestCard({ slot, state, title, goal, steps, money, children, post, run, busy }: { slot: Slot; state: SlotState; title: string; goal: string; steps: ReactNode; money: boolean; children?: ReactNode; post: Post; run: Run; busy: string | null }) {
  return (
    <section id={slot} className={`rounded-3xl border bg-white p-5 ${money ? "border-amber-300" : "border-ink/10"}`} aria-label={title}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <h2 className="text-base font-semibold text-ink">{title}</h2>
        <span className={`w-fit shrink-0 rounded-full px-3 py-1 text-xs font-semibold ${VERDICT_STYLES[state.verdict]}`}>{VERDICT_LABELS[state.verdict]}</span>
      </div>
      <p className="mt-1 text-sm leading-6 text-ink/65">{goal}</p>
      <ol className="mt-3 list-decimal space-y-1 pl-5 text-sm leading-6 text-ink/80">{steps}</ol>
      <div className="mt-4 space-y-3">{children}</div>
      <NoteForm slot={slot} state={state} post={post} run={run} busy={busy === `nota-${slot}`} />
    </section>
  );
}

/**
 * Preparar → armar → enviar. "Armar" grava, antes do envio, que ele vai começar:
 * se o resultado não for registrado (resposta perdida, página recarregada, aba
 * fechada, rede, função interrompida), o pedido fica como "envio sem resultado" e
 * só sai de novo com confirmação explícita — sempre o mesmo pedido.
 */
function LinkFlow({ test, state, status, run, post, busy, financial, doNotPay, openAfter, payAfter }: { test: LinkTest; state: SlotState; status: SendStatus | null; run: Run; post: Post; busy: string | null; financial?: boolean; doNotPay?: boolean; openAfter?: string; payAfter?: string }) {
  const [authorized, setAuthorized] = useState(false);
  const [typed, setTyped] = useState("");
  const [resendOk, setResendOk] = useState(false);
  const [discard, setDiscard] = useState("");
  const link = state.link;
  const url = createdUrl(link);
  const uncertain = status === "ENVIO_SEM_RESULTADO" || status === "INCONCLUSIVO";

  const armAndSend = async (resend: boolean) => {
    const armed = await post({ action: "armar", test, resend });
    if (!armed.ok || typeof armed.payload.token !== "string") return String(armed.payload.message ?? "Não foi possível enviar.");
    const sent = await post({ action: "enviar", test, token: armed.payload.token });
    return String(sent.payload.message ?? (sent.ok ? "Feito." : "Não foi possível enviar."));
  };
  const prepareAndSend = run(test, async () => {
    const prepared = await post({ action: "preparar", test, ...(financial ? { confirmation: typed } : {}) });
    if (!prepared.ok) return String(prepared.payload.message ?? "Não foi possível preparar.");
    return armAndSend(false);
  });
  const sendFirst = run(test, () => armAndSend(false));
  const resend = run(test, () => armAndSend(true));
  const drop = run(test, async () => String((await post({ action: "descartar", test, confirmation: discard })).payload.message ?? "Feito."));

  return (
    <div className="space-y-3">
      {!link ? (
        financial ? (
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
            <ActionButton className="mt-3" label="Preparar e enviar" disabled={!authorized || typed !== "AUTORIZO"} busy={busy === test} onClick={prepareAndSend} />
          </div>
        ) : <ActionButton label="Preparar e enviar" busy={busy === test} onClick={prepareAndSend} />
      ) : null}

      {link ? (
        <div className="rounded-2xl bg-mist/60 p-4 text-sm leading-6 text-ink/80">
          <p>Pedido <span className="font-mono text-xs">{link.orderNsu}</span> · R$ 1,00 · pagamento único · vale até <strong>{time(link.validUntil)}</strong></p>
          {link.attempts.length ? (
            <ul className="mt-1 space-y-0.5">
              {link.attempts.map((item) => <li key={`${item.at}-${item.token}`}>{time(item.at)}: {item.resend ? "reenvio confirmado" : "envio"} — HTTP {item.http || "sem resposta"} · {OUTCOME_LABELS[item.outcome]}{item.error ? ` (${item.error})` : ""}</li>)}
            </ul>
          ) : null}
          {status === "NUNCA_ENVIADO" ? <p className="mt-1 text-ink/60">Preparado em {time(link.preparedAt)}; ainda não enviado.</p> : null}
          {url ? (
            <p className="mt-2 break-all">
              <a href={url} target="_blank" rel="noopener noreferrer" className="font-semibold text-lake underline">Abrir link de pagamento</a>
              {doNotPay ? <span className="ml-2 font-semibold text-red-700">Não pague.</span> : null}
            </p>
          ) : null}
          {link.returnSeen && !url ? <p className="mt-1 text-ink/70">Um retorno de pagamento chegou para este pedido: o link existiu, mesmo sem a resposta do envio.</p> : null}
          {url && openAfter ? <p className="mt-1 font-semibold text-ink">Abra só depois de {openAfter}.</p> : null}
          {url && payAfter ? <p className="mt-1 font-semibold text-amber-900">Gere o Pix agora; pague só depois de {payAfter}.</p> : null}

          {status === "NUNCA_ENVIADO" || status === "RECUSADO" ? (
            <>
              {status === "RECUSADO" ? <p className="mt-2 text-ink/80">A InfinitePay recusou o envio; nenhum link foi criado. Você pode enviar o mesmo pedido de novo.</p> : null}
              <ActionButton className="mt-3" label={status === "RECUSADO" ? "Enviar o mesmo pedido de novo" : "Enviar pedido"} busy={busy === test} onClick={sendFirst} />
            </>
          ) : null}
          {uncertain ? (
            <div className="mt-3 rounded-xl border border-amber-300 bg-white p-3">
              <p className="text-sm text-amber-950"><strong>{status === "ENVIO_SEM_RESULTADO" ? "Envio iniciado sem resultado registrado." : "Resultado desconhecido."}</strong> {status === "ENVIO_SEM_RESULTADO" ? "A resposta pode ter se perdido, a página pode ter sido recarregada ou a aba fechada." : null} O pedido pode já ter sido processado e um link pode existir. Reenviar manda exatamente o mesmo pedido; a InfinitePay pode devolver o mesmo link ou criar outro (isso ainda não foi comprovado). Na dúvida, confira Suas vendas.</p>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" className="mt-1" checked={resendOk} onChange={(event) => setResendOk(event.target.checked)} />
                Entendo e quero reenviar o mesmo pedido.
              </label>
              <ActionButton className="mt-2" label="Reenviar o mesmo pedido" disabled={!resendOk} busy={busy === test} onClick={resend} />
              {!link.returnSeen ? (
                <div className="mt-3 border-t border-ink/10 pt-3 text-sm">
                  <p className="text-ink/70">Ou descarte este pedido (o link que eventualmente exista continua valendo até vencer). Digite DESCARTAR:</p>
                  <input value={discard} onChange={(event) => setDiscard(event.target.value)} className="mt-1 h-10 w-full rounded-xl border border-ink/15 bg-white px-3 text-sm sm:w-48" autoComplete="off" />
                  <ActionButton className="mt-2" label="Descartar pedido" disabled={discard !== "DESCARTAR"} busy={busy === test} onClick={drop} />
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {state.payment ? <p className="text-sm text-ink/75">Retorno do checkout recebido em {time(state.payment.returnedAt)} ({state.payment.captureMethod || "meio não informado"}). <strong>Isto não prova pagamento</strong>: a prova é a consulta abaixo. Os identificadores ficam guardados cifrados para consulta e estorno.</p> : null}
      <Checks checks={state.checks} />
      {financial ? <ActionButton label="Consultar de novo" disabled={!state.payment} busy={busy === `${test}-consulta`} onClick={run(`${test}-consulta`, async () => String((await post({ action: "consultar", target: test, record: test, mode: "SEM_CHAVE" })).payload.message ?? "Feito."))} /> : null}
    </div>
  );
}

function Repeats({ state }: { state: SlotState }) {
  if (!state.repeats?.length) return null;
  return (
    <ul className="space-y-1 text-sm text-ink/80">
      {state.repeats.map((item) => (
        <li key={item.at}>{time(item.at)}: HTTP {item.http || "sem resposta"} — {OUTCOME_LABELS[item.outcome]}{item.outcome === "SUCESSO" ? (item.sameLinkAsT1 ? " · mesmo link do T1" : " · link diferente do T1") : ""} · pedido {item.identicalBody ? "idêntico" : "alterado"} · validade {time(item.validUntil)}</li>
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

function NoteForm({ slot, state, post, run, busy }: { slot: Slot; state: SlotState; post: Post; run: Run; busy: boolean }) {
  const [verdict, setVerdict] = useState<Verdict>(state.verdict);
  const [note, setNote] = useState(state.note);
  const save = run(`nota-${slot}`, async () => String((await post({ action: "anotar", slot, verdict, note })).payload.message ?? "Feito."));
  return (
    <form className="mt-4 border-t border-ink/10 pt-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="grid gap-3 sm:grid-cols-[12rem_1fr]">
        <label className="text-sm">
          <span className={labelClass}>Situação</span>
          <select value={verdict} onChange={(event) => setVerdict(event.target.value as Verdict)} className="h-11 w-full rounded-2xl border border-ink/15 bg-white px-3 text-sm">
            {Object.entries(VERDICT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="text-sm">
          <span className={labelClass}>Observação (sem dados pessoais)</span>
          <textarea value={note} maxLength={160} onChange={(event) => setNote(event.target.value)} className={`${textareaClass} min-h-20`} />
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
