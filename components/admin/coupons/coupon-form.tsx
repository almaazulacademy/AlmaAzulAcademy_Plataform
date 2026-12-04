"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Lock, Save } from "lucide-react";

import { fieldErrorClass, inputClass, labelClass, textareaClass } from "@/components/admin/form-styles";
import { useToast } from "@/components/admin/toast-provider";
import { Button, buttonVariants } from "@/components/ui/button";
import { formatCurrency } from "@/lib/admin/format";
import {
  couponExperienceGroups,
  validateCouponCreate,
  validateCouponUpdate,
  type AdminCoupon,
  type CouponExperienceOption,
} from "@/lib/admin/coupons";
import {
  COUPON_CODE_MAX_LENGTH,
  COUPON_MIN_QUANTITY_DEFAULT,
  COUPON_MIN_QUANTITY_MAX,
  COUPON_MIN_QUANTITY_MIN,
  COUPON_PERCENT_MAX,
  COUPON_PERCENT_MIN,
  discountedUnitPriceCents,
  type CouponScope,
  type CouponStatus,
} from "@/lib/coupons/rules";
import { cn } from "@/lib/utils";

const EXPERIENCE_STATUS_LABELS: Record<string, string> = {
  DRAFT: "Rascunho",
  COMING_SOON: "Em breve",
  ARCHIVED: "Arquivada",
};

type Errors = Record<string, string>;

const fieldClass = cn(inputClass, "aria-[invalid=true]:border-red-400 aria-[invalid=true]:ring-2 aria-[invalid=true]:ring-red-100");

function FieldError({ message }: { message?: string }) {
  return message ? <p className={fieldErrorClass} role="alert">{message}</p> : null;
}

/**
 * Formulário de criação e edição de cupom.
 *
 * Valida no navegador com as mesmas regras do servidor (`lib/coupons/rules.ts`)
 * só para dar a mensagem por campo; quem decide é a rota e, depois dela, o
 * banco. Num cupom já utilizado, código, percentual, mínimo de participantes e aplicabilidade aparecem
 * bloqueados com a explicação; datas, limite e descrição seguem editáveis. O
 * status não muda por aqui: é o botão Ativar/Desativar, com auditoria própria.
 */
export function CouponForm({ mode, experiences, coupon }: { mode: "create" | "edit"; experiences: CouponExperienceOption[]; coupon?: AdminCoupon }) {
  const router = useRouter();
  const { notify } = useToast();
  const locked = mode === "edit" && Boolean(coupon?.locked);
  const countedUses = coupon?.uses.counted ?? 0;

  const [code, setCode] = useState(coupon?.code ?? "");
  const [percentOff, setPercentOff] = useState(coupon ? String(coupon.percentOff) : "");
  const [minQuantity, setMinQuantity] = useState(String(coupon?.minQuantity ?? COUPON_MIN_QUANTITY_DEFAULT));
  const [validFrom, setValidFrom] = useState(coupon?.validFrom ?? "");
  const [validUntil, setValidUntil] = useState(coupon?.validUntil ?? "");
  const [limitMode, setLimitMode] = useState<"UNLIMITED" | "CUSTOM">(coupon?.maxUses ? "CUSTOM" : "UNLIMITED");
  const [maxUses, setMaxUses] = useState(coupon?.maxUses ? String(coupon.maxUses) : "");
  const [scope, setScope] = useState<CouponScope>(coupon?.scope ?? "ALL_REGULAR");
  const [selected, setSelected] = useState<Set<string>>(new Set(coupon?.experiences.map((item) => item.id) ?? []));
  const [status, setStatus] = useState<CouponStatus>("INACTIVE");
  const [description, setDescription] = useState(coupon?.description ?? "");
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  const form = useRef<HTMLFormElement>(null);

  // O formulário é longo e o botão fica no fim: leva a pessoa ao primeiro campo com problema.
  useEffect(() => {
    if (Object.keys(errors).length === 0) return;
    const field = form.current?.querySelector<HTMLElement>("[aria-invalid='true']");
    field?.focus({ preventScroll: true });
    field?.scrollIntoView({ block: "center" });
  }, [errors]);

  // Corrigir um campo apaga só o erro dele, sem mover o foco.
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const errorOf = (name: string) => dismissed.has(name) ? undefined : errors[name];
  const touch = (name: string) => setDismissed((current) => current.has(name) ? current : new Set(current).add(name));
  const fail = (next: Errors, message: string) => {
    setDismissed(new Set());
    setErrors(next);
    setFormError(message);
  };

  // Arquivadas só aparecem se já estiverem no cupom: tirá-las mudaria a aplicabilidade.
  const visible = useMemo(() => experiences.filter((item) => item.status !== "ARCHIVED" || selected.has(item.id)), [experiences, selected]);
  const groups = couponExperienceGroups(visible);

  const percentNumber = Number(percentOff);
  const example = Number.isInteger(percentNumber) && percentNumber >= COUPON_PERCENT_MIN && percentNumber <= COUPON_PERCENT_MAX
    ? `Ex.: uma experiência de ${formatCurrency(10_000)} sai por ${formatCurrency(discountedUnitPriceCents(10_000, percentNumber))} por participante.`
    : null;

  const toggleExperience = (id: string) => {
    touch("experienceIds");
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const payload = {
      code,
      percentOff: percentOff.trim() === "" ? Number.NaN : Number(percentOff),
      minQuantity: minQuantity.trim() === "" ? Number.NaN : Number(minQuantity),
      validFrom: validFrom || null,
      validUntil: validUntil || null,
      maxUses: limitMode === "CUSTOM" ? (maxUses.trim() === "" ? Number.NaN : Number(maxUses)) : null,
      scope,
      experienceIds: scope === "SELECTED" ? [...selected] : [],
      description: description || null,
      ...(mode === "create" ? { status } : { expectedUpdatedAt: coupon?.updatedAt ?? "" }),
    };
    const check = mode === "create" ? validateCouponCreate(payload) : validateCouponUpdate(payload);
    if (!check.success) {
      fail(check.errors, "Revise os campos destacados.");
      return;
    }
    if (mode === "edit" && limitMode === "CUSTOM" && coupon && Number(maxUses) < countedUses && (coupon.maxUses === null || Number(maxUses) < coupon.maxUses)) {
      fail({ maxUses: `O limite não pode ficar abaixo das ${countedUses} utilizações já contabilizadas.` }, "Revise os campos destacados.");
      return;
    }

    setSaving(true);
    setErrors({});
    setFormError("");
    try {
      const response = await fetch(mode === "create" ? "/api/admin/coupons" : `/api/admin/coupons/${coupon?.id}`, {
        method: mode === "create" ? "POST" : "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const answer = (await response.json().catch(() => ({}))) as { message?: string; errors?: Errors; stale?: boolean; coupon?: { id?: string } };
      if (!response.ok) {
        fail(answer.errors ?? {}, answer.message ?? "Não foi possível salvar o cupom.");
        setStale(answer.stale === true);
        setSaving(false);
        return;
      }
      notify({ title: mode === "create" ? "Cupom criado" : "Cupom atualizado", description: answer.message });
      router.push(`/admin/marketing/cupons/${answer.coupon?.id ?? coupon?.id ?? ""}`);
      router.refresh();
    } catch {
      setFormError("Sem conexão com o servidor. Confira o cupom na lista antes de tentar de novo.");
      setSaving(false);
    }
  };

  // Num cupom em excesso, manter o limite atual é permitido; só reduzi-lo não é.
  const limitFloor = coupon?.maxUses ? Math.min(coupon.maxUses, countedUses) : countedUses;
  const limitRule = coupon?.overLimit && coupon.maxUses
    ? `pode continuar em ${coupon.maxUses} ou subir, mas não diminuir`
    : countedUses === 1 ? "não pode ficar abaixo da utilização contabilizada" : `não pode ficar abaixo das ${countedUses} utilizações contabilizadas`;
  const lockedNote = locked ? <span className="mt-1.5 flex items-center gap-1.5 text-xs text-ink/50"><Lock className="size-3.5" aria-hidden /> Bloqueado depois da primeira utilização.</span> : null;

  return (
    <form ref={form} onSubmit={submit} className="mt-8 space-y-6" noValidate aria-label={mode === "create" ? "Novo cupom" : "Editar cupom"}>
      {locked ? (
        <section className="flex items-start gap-3 rounded-3xl border border-sky-200 bg-sky-50 p-5" aria-label="Campos bloqueados">
          <Lock className="mt-0.5 size-5 shrink-0 text-sky-800" aria-hidden />
          <div className="text-sm leading-6 text-sky-950">
            <p className="font-semibold">Este cupom já foi utilizado.</p>
            <p className="mt-1 text-sky-900/80">
              Código, percentual, mínimo de participantes e experiências elegíveis ficam bloqueados para preservar o que foi cobrado e o histórico financeiro.
              Datas, limite e descrição continuam editáveis{countedUses > 0 ? `; o limite ${limitRule}` : ""}.
            </p>
          </div>
        </section>
      ) : null}

      <section className="rounded-3xl border border-ink/10 bg-white p-5 sm:p-6">
        <h2 className="text-sm font-semibold">Campanha</h2>
        <div className="mt-5 grid gap-5 sm:grid-cols-2">
          <label>
            <span className={labelClass}>Código promocional</span>
            <input
              value={code}
              onChange={(event) => { touch("code"); setCode(event.target.value.toUpperCase().replace(/\s+/g, "")); }}
              className={cn(fieldClass, "font-mono tracking-wide")}
              maxLength={COUPON_CODE_MAX_LENGTH}
              placeholder="ALMAAZUL10"
              autoComplete="off"
              spellCheck={false}
              disabled={locked}
              aria-invalid={Boolean(errorOf("code"))}
            />
            {lockedNote ?? <span className="mt-1.5 block text-xs text-ink/45">3 a 32 caracteres: letras, números e hífen. Salvo em maiúsculas.</span>}
            <FieldError message={errorOf("code")} />
          </label>
          <label>
            <span className={labelClass}>Desconto (%)</span>
            <input
              type="number"
              inputMode="numeric"
              min={COUPON_PERCENT_MIN}
              max={COUPON_PERCENT_MAX}
              step={1}
              value={percentOff}
              onChange={(event) => { touch("percentOff"); setPercentOff(event.target.value); }}
              className={fieldClass}
              placeholder="10"
              disabled={locked}
              aria-invalid={Boolean(errorOf("percentOff"))}
            />
            {lockedNote ?? <span className="mt-1.5 block text-xs text-ink/45">{example ?? `De ${COUPON_PERCENT_MIN}% a ${COUPON_PERCENT_MAX}%, aplicado por participante.`}</span>}
            <FieldError message={errorOf("percentOff")} />
          </label>
          <label>
            <span className={labelClass}>Mínimo de participantes por reserva</span>
            <input
              type="number"
              inputMode="numeric"
              min={COUPON_MIN_QUANTITY_MIN}
              max={COUPON_MIN_QUANTITY_MAX}
              step={1}
              value={minQuantity}
              onChange={(event) => { touch("minQuantity"); setMinQuantity(event.target.value); }}
              className={fieldClass}
              disabled={locked}
              aria-invalid={Boolean(errorOf("minQuantity"))}
              aria-describedby="coupon-min-quantity-help"
            />
            {lockedNote ?? (
              <span id="coupon-min-quantity-help" className="mt-1.5 block text-xs text-ink/45">
                O cupom só vale para reservas com pelo menos este número de pessoas; atingido o mínimo, o desconto vale para todas. 1 = sem mínimo. De {COUPON_MIN_QUANTITY_MIN} a {COUPON_MIN_QUANTITY_MAX}.
              </span>
            )}
            <FieldError message={errorOf("minQuantity")} />
          </label>
          <label className="sm:col-span-2">
            <span className={labelClass}>Descrição interna (opcional)</span>
            <textarea
              value={description}
              onChange={(event) => { touch("description"); setDescription(event.target.value); }}
              className={textareaClass}
              maxLength={500}
              placeholder="Campanha de boas-vindas para clientes da Comunidade Alma Azul"
            />
            <span className="mt-1.5 block text-xs text-ink/45">Só a equipe vê. Até 500 caracteres.</span>
            <FieldError message={errorOf("description")} />
          </label>
        </div>
      </section>

      <section className="rounded-3xl border border-ink/10 bg-white p-5 sm:p-6">
        <h2 className="text-sm font-semibold">Validade e limite</h2>
        <p className="mt-1 text-xs text-ink/50">A validade é conferida pela data da compra, no horário de Brasília. Sem datas, o cupom não tem prazo.</p>
        <div className="mt-5 grid gap-5 sm:grid-cols-2">
          <label>
            <span className={labelClass}>Início (opcional)</span>
            <input type="date" value={validFrom} onChange={(event) => { touch("validFrom"); touch("validUntil"); setValidFrom(event.target.value); }} className={fieldClass} aria-invalid={Boolean(errorOf("validFrom"))} />
            <FieldError message={errorOf("validFrom")} />
          </label>
          <label>
            <span className={labelClass}>Término (opcional)</span>
            <input type="date" value={validUntil} min={validFrom || undefined} onChange={(event) => { touch("validUntil"); setValidUntil(event.target.value); }} className={fieldClass} aria-invalid={Boolean(errorOf("validUntil"))} />
            <FieldError message={errorOf("validUntil")} />
          </label>
          <fieldset className="min-w-0 sm:col-span-2">
            <legend className={labelClass}>Limite de utilizações</legend>
            <div className="flex flex-wrap gap-x-6 gap-y-3 text-sm">
              <label className="flex items-center gap-2"><input type="radio" name="limit" checked={limitMode === "UNLIMITED"} onChange={() => { touch("maxUses"); setLimitMode("UNLIMITED"); }} className="size-4 accent-lake" /> Ilimitado</label>
              <label className="flex items-center gap-2"><input type="radio" name="limit" checked={limitMode === "CUSTOM"} onChange={() => setLimitMode("CUSTOM")} className="size-4 accent-lake" /> Quantidade máxima</label>
            </div>
            {limitMode === "CUSTOM" ? (
              <div className="mt-3 max-w-xs">
                <input
                  type="number"
                  inputMode="numeric"
                  min={Math.max(1, limitFloor)}
                  step={1}
                  value={maxUses}
                  onChange={(event) => { touch("maxUses"); setMaxUses(event.target.value); }}
                  className={fieldClass}
                  placeholder="100"
                  aria-label="Quantidade máxima de utilizações"
                  aria-invalid={Boolean(errorOf("maxUses"))}
                />
              </div>
            ) : null}
            <span className="mt-1.5 block text-xs text-ink/45">
              Uma utilização é uma reserva, qualquer que seja o número de participantes.
              {countedUses > 0 ? ` Já ${countedUses === 1 ? "há 1 utilização contabilizada" : `há ${countedUses} utilizações contabilizadas`}.` : ""}
            </span>
            <FieldError message={errorOf("maxUses")} />
          </fieldset>
        </div>
      </section>

      <section className="rounded-3xl border border-ink/10 bg-white p-5 sm:p-6">
        <h2 className="text-sm font-semibold">Experiências elegíveis</h2>
        {locked ? <p className="mt-1 flex items-center gap-1.5 text-xs text-ink/50"><Lock className="size-3.5" aria-hidden /> Bloqueadas depois da primeira utilização.</p> : null}
        <fieldset className="mt-4 min-w-0" disabled={locked}>
          <legend className="sr-only">Aplicabilidade</legend>
          <div className="space-y-3 text-sm">
            <label className="flex items-start gap-2">
              <input type="radio" name="scope" checked={scope === "ALL_REGULAR"} onChange={() => { touch("experienceIds"); setScope("ALL_REGULAR"); }} className="mt-0.5 size-4 accent-lake" />
              <span><span className="font-medium">Todas as experiências regulares</span><span className="block text-xs text-ink/50">Não vale para eventos especiais.</span></span>
            </label>
            <label className="flex items-start gap-2">
              <input type="radio" name="scope" checked={scope === "SELECTED"} onChange={() => setScope("SELECTED")} className="mt-0.5 size-4 accent-lake" />
              <span><span className="font-medium">Experiências específicas</span><span className="block text-xs text-ink/50">Eventos especiais só recebem o cupom quando marcados aqui.</span></span>
            </label>
          </div>
          {scope === "SELECTED" ? (
            <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
              {groups.map((group) => (
                <div key={group.title} className="min-w-0 rounded-2xl border border-ink/10 bg-mist/30 p-4">
                  <p className="text-xs font-semibold uppercase tracking-[0.12em] text-ink/55">{group.title}</p>
                  {group.items.length === 0 ? (
                    <p className="mt-3 text-sm text-ink/45">Nenhuma cadastrada.</p>
                  ) : (
                    <ul className="mt-3 space-y-2">
                      {group.items.map((item) => (
                        <li key={item.id}>
                          <label className="flex items-center gap-2 text-sm">
                            <input type="checkbox" checked={selected.has(item.id)} aria-invalid={Boolean(errorOf("experienceIds"))} onChange={() => toggleExperience(item.id)} className="size-4 accent-lake" />
                            <span className="min-w-0 flex-1">{item.title || "Sem título"}{item.kind === "EVENT" && item.baseName ? <span className="block text-xs text-ink/50">{item.baseName}</span> : null}</span>
                            {EXPERIENCE_STATUS_LABELS[item.status] ? <span className="rounded-full bg-ink/5 px-2 py-0.5 text-[11px] font-medium text-ink/55">{EXPERIENCE_STATUS_LABELS[item.status]}</span> : null}
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          ) : null}
        </fieldset>
        <FieldError message={errorOf("experienceIds") ?? errorOf("scope")} />
      </section>

      {mode === "create" ? (
        <section className="rounded-3xl border border-ink/10 bg-white p-5 sm:p-6">
          <h2 className="text-sm font-semibold">Status inicial</h2>
          <div className="mt-4 flex flex-wrap gap-x-6 gap-y-3 text-sm">
            <label className="flex items-center gap-2"><input type="radio" name="status" checked={status === "INACTIVE"} onChange={() => setStatus("INACTIVE")} className="size-4 accent-lake" /> Inativo (nasce sem aceitar utilizações)</label>
            <label className="flex items-center gap-2"><input type="radio" name="status" checked={status === "ACTIVE"} onChange={() => setStatus("ACTIVE")} className="size-4 accent-lake" /> Ativo</label>
          </div>
          <FieldError message={errorOf("status")} />
        </section>
      ) : (
        <p className="rounded-2xl bg-mist/60 p-4 text-xs leading-5 text-ink/60">Para ativar ou desativar o cupom, use o botão no detalhe. A mudança de status fica registrada na auditoria.</p>
      )}

      {formError ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-900" role="alert">
          <p>{formError}</p>
          {stale ? <Button type="button" variant="outline" size="sm" onClick={() => window.location.reload()}>Carregar versão atual</Button> : null}
        </div>
      ) : null}

      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Link href={mode === "edit" && coupon ? `/admin/marketing/cupons/${coupon.id}` : "/admin/marketing/cupons"} className={buttonVariants({ variant: "ghost" })}>Cancelar</Link>
        <Button type="submit" disabled={saving || stale}><Save className="size-4" /> {saving ? "Salvando..." : mode === "create" ? "Criar cupom" : "Salvar alterações"}</Button>
      </div>
    </form>
  );
}
