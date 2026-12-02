import { notFound } from "next/navigation";

import { InfinitePayHomologationPanel } from "@/components/admin/infinitepay-homologation-panel";
import { AdminPageHeader } from "@/components/admin/page-header";
import { requireAdmin } from "@/lib/admin/auth";
import { gate, isHomologationEnabled, readState, summarize } from "@/lib/admin/infinitepay-homologation";
import { pageDeps } from "@/lib/admin/infinitepay-homologation-server";

export const dynamic = "force-dynamic";
export const metadata = { title: "Homologação InfinitePay", robots: { index: false, follow: false } };

const RETURNS: Record<string, string> = {
  t1: "Voltamos de um pagamento no link do T1, que não deveria ser pago. Veja o T1.",
  t3: "Retorno do T3 recebido e consultado. O retorno não prova pagamento: confira o resultado da consulta abaixo.",
  t4: "Retorno do T4 recebido e consultado. O retorno não prova pagamento: confira o resultado da consulta abaixo.",
  t5: "Voltamos de um pagamento no link vencido do T5, que não deveria ser aceito. Veja o T5.",
  "segunda-transacao": "A InfinitePay aceitou uma segunda transação no mesmo link. Isso reprova o pagamento único.",
  invalido: "O retorno não corresponde a nenhum link desta homologação. Nada foi registrado.",
  inconsistente: "Chegou um retorno de pagamento, mas o registro da homologação está inconsistente e ele não foi registrado. Confira Suas vendas antes de reiniciar.",
  "nao-registrado": "Chegou um retorno de pagamento, mas ele não pôde ser registrado. Confira Suas vendas; o retorno não prova pagamento.",
};

/** Página temporária (fase 4B-2). Sem a variável, não existe; só ADMIN. Não aparece no menu. */
export default async function InfinitePayHomologationPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!isHomologationEnabled()) notFound();
  const context = await requireAdmin();
  if (context.profile.role !== "ADMIN") notFound();
  const deps = await pageDeps({ userId: context.profile.userId, role: context.profile.role });
  const blocked = gate(deps, { sameOrigin: null });
  const returned = (await searchParams).retorno;
  const notice = typeof returned === "string" ? RETURNS[returned] ?? null : null;

  return (
    <div className="mx-auto max-w-4xl">
      <AdminPageHeader
        eyebrow="Temporário · fase 4B-2"
        title="Homologação InfinitePay"
        description="Testes reais dos links protegidos (pagamento único e validade). Nenhuma reserva é criada, nenhuma vaga muda e nada é pago por aqui: pagar é sempre você, no app do banco."
      />
      {blocked ? (
        <section className="mt-8 rounded-3xl border border-amber-300 bg-amber-50 p-5" role="alert">
          <h2 className="text-sm font-semibold text-amber-950">Homologação indisponível</h2>
          <p className="mt-1 text-sm leading-6 text-amber-900/80">{String(blocked.body.message)}</p>
        </section>
      ) : (
        <InfinitePayHomologationPanel summary={summarize(readState(deps))} notice={notice} />
      )}
    </div>
  );
}
