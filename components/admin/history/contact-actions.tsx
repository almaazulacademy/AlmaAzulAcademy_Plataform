"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";

import type { ContactPhone } from "@/lib/admin/contact-phone";
import { whatsappLink } from "@/lib/admin/contact-phone";

/** Ícone do WhatsApp (glifo simplificado), para o botão ser reconhecido de relance. */
function WhatsappIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden fill="currentColor">
      <path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38a9.9 9.9 0 0 0 4.74 1.21h.01c5.46 0 9.91-4.45 9.91-9.91A9.85 9.85 0 0 0 12.04 2Zm0 18.15h-.01a8.2 8.2 0 0 1-4.19-1.15l-.3-.18-3.11.82.83-3.04-.2-.31a8.23 8.23 0 0 1-1.26-4.38c0-4.54 3.7-8.24 8.25-8.24a8.24 8.24 0 0 1 8.24 8.25c0 4.54-3.7 8.23-8.25 8.23Zm4.52-6.16c-.25-.12-1.47-.72-1.69-.81-.23-.08-.39-.12-.56.13-.16.25-.64.81-.78.97-.14.17-.29.19-.54.06-.25-.12-1.05-.39-1.99-1.23-.74-.66-1.23-1.47-1.38-1.72-.14-.25-.01-.38.11-.51.11-.11.25-.29.37-.43.13-.15.17-.25.25-.42.08-.16.04-.31-.02-.43-.06-.12-.56-1.34-.76-1.84-.2-.48-.41-.42-.56-.43h-.48c-.17 0-.43.06-.66.31-.23.25-.87.85-.87 2.07 0 1.22.89 2.4 1.01 2.56.12.17 1.75 2.67 4.24 3.74.59.26 1.05.41 1.41.52.59.19 1.13.16 1.56.1.48-.07 1.47-.6 1.67-1.18.21-.58.21-1.07.15-1.18-.06-.1-.22-.16-.47-.29Z" />
    </svg>
  );
}

/**
 * Telefone completo do titular, com copiar e WhatsApp.
 *
 * O número fica como texto selecionável (cópia manual sempre possível). Copiar
 * leva a forma internacional (`+55…`). O WhatsApp abre a conversa em nova aba
 * (ou no aplicativo, no celular) com a saudação sugerida — nada é enviado
 * sozinho. Número ausente ou inválido: aviso claro e nenhum link.
 */
export function ContactActions({ phone, holderName }: { phone: ContactPhone; holderName: string }) {
  const [copied, setCopied] = useState<"ok" | "fail" | null>(null);

  if (!phone.valid) {
    return (
      <div className="mt-1 text-sm" data-contact-phone-invalid>
        {phone.reason === "MISSING"
          ? <span className="text-ink/50">Telefone não informado</span>
          : <><span className="select-all break-all font-mono text-ink/70">{phone.raw}</span> <span className="ml-1 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-800" title="O número gravado não tem um formato brasileiro ou internacional reconhecível. Confira manualmente.">formato não reconhecido — sem link</span></>}
      </div>
    );
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(phone.e164);
      setCopied("ok");
    } catch {
      setCopied("fail");
    }
    window.setTimeout(() => setCopied(null), 2500);
  };

  const link = whatsappLink(phone)!;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1.5">
      <span className="select-text whitespace-nowrap font-mono text-sm font-medium text-ink" data-contact-phone={phone.e164}>{phone.display}</span>
      {phone.kind === "INTERNATIONAL" ? <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600" data-contact-international>internacional</span> : null}
      <button
        type="button"
        onClick={copy}
        className="inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-semibold text-ink/70 ring-1 ring-inset ring-ink/15 transition hover:bg-ink/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lake"
        aria-label={`Copiar telefone de ${holderName}`}
      >
        {copied === "ok" ? <Check className="size-3.5 text-emerald-700" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
        {copied === "ok" ? "Copiado" : "Copiar"}
      </button>
      <a
        href={link}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#1f8f4e] px-3 text-xs font-semibold text-white transition hover:bg-[#177a41] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f8f4e] focus-visible:ring-offset-2"
        aria-label={`Abrir conversa no WhatsApp com ${holderName} (nova aba)`}
        title="Abre o WhatsApp com este número e a saudação sugerida. O sistema confere só o formato: não verifica se o número existe ou tem WhatsApp, e nada é enviado sozinho."
        data-contact-whatsapp
      >
        <WhatsappIcon className="size-4" />WhatsApp
      </a>
      <span className="sr-only" aria-live="polite">{copied === "ok" ? "Telefone copiado." : copied === "fail" ? "Não foi possível copiar; selecione o número." : ""}</span>
      {copied === "fail" ? <span className="text-xs text-red-700" role="alert">Não foi possível copiar. Selecione o número acima.</span> : null}
    </div>
  );
}
