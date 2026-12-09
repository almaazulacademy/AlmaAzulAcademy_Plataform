/**
 * Telefone do titular para contato manual (Histórico de Experiências, F3).
 *
 * As reservas gravam o telefone como `+55…` (ver `normalizePhone` em
 * `lib/reservations/validation.ts`), mas o histórico tem números antigos e
 * digitados de outras formas. Aqui o número é validado antes de virar link:
 *
 * - brasileiro: DDD válido (11–99, sem zero) e 8 dígitos (fixo) ou 9 começando
 *   por 9 (celular), com ou sem o 55 na frente — o 55 nunca é duplicado;
 * - internacional: só com `+` ou `00` explícitos, 8 a 15 dígitos (E.164) e
 *   código de país que não começa com zero. Nunca se presume que um número
 *   estrangeiro é brasileiro, nem o contrário;
 * - qualquer outra coisa é inválida: nada de link, a tela mostra o texto como
 *   está, para leitura manual.
 *
 * Nada aqui envia mensagem. O link `https://wa.me/` só abre a conversa com o
 * texto sugerido, que a pessoa revisa e envia (ou não). Ter telefone não é
 * consentimento para marketing.
 */

export const WHATSAPP_GREETING = "Olá, tudo bem? Aqui é da Alma Azul Academy! 🌊";

export type ContactPhone =
  | {
      valid: true;
      kind: "BR" | "INTERNATIONAL";
      /** E.164, ex.: `+5561999998888` — o que o botão copia. */
      e164: string;
      /** Para leitura: `+55 (61) 99999-8888` ou `+44 2079460958`. */
      display: string;
      /** Só dígitos, com código do país — o formato do `wa.me`. */
      waDigits: string;
    }
  | { valid: false; reason: "MISSING" | "INVALID"; raw: string };

const BR_DDD = /^[1-9][1-9]$/;

function brazilian(national: string): ContactPhone | null {
  if (national.length !== 10 && national.length !== 11) return null;
  const ddd = national.slice(0, 2);
  const number = national.slice(2);
  if (!BR_DDD.test(ddd)) return null;
  if (number.length === 9 && number[0] !== "9") return null;
  if (number.length === 8 && !/^[2-5]/.test(number)) return null;
  const formatted = number.length === 9 ? `${number.slice(0, 5)}-${number.slice(5)}` : `${number.slice(0, 4)}-${number.slice(4)}`;
  return { valid: true, kind: "BR", e164: `+55${national}`, display: `+55 (${ddd}) ${formatted}`, waDigits: `55${national}` };
}

export function parseContactPhone(value: string | null | undefined): ContactPhone {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return { valid: false, reason: "MISSING", raw: "" };
  // Só separadores comuns; letras ou outros símbolos tornam o número inválido.
  if (!/^\+?[\d\s().\-/]+$/.test(raw)) return { valid: false, reason: "INVALID", raw };
  const digits = raw.replace(/\D/g, "");
  const explicitInternational = raw.startsWith("+") || digits.startsWith("00");
  const international = raw.startsWith("+") ? digits : digits.startsWith("00") ? digits.slice(2) : null;

  if (international !== null) {
    if (international.startsWith("55")) {
      return brazilian(international.slice(2)) ?? { valid: false, reason: "INVALID", raw };
    }
    if (explicitInternational && international.length >= 8 && international.length <= 15 && !international.startsWith("0")) {
      return { valid: true, kind: "INTERNATIONAL", e164: `+${international}`, display: `+${international}`, waDigits: international };
    }
    return { valid: false, reason: "INVALID", raw };
  }

  // Sem `+`: nacional (10/11 dígitos) ou já com o 55 (12/13 dígitos).
  if (digits.length === 10 || digits.length === 11) return brazilian(digits) ?? { valid: false, reason: "INVALID", raw };
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith("55")) {
    return brazilian(digits.slice(2)) ?? { valid: false, reason: "INVALID", raw };
  }
  return { valid: false, reason: "INVALID", raw };
}

/** Link oficial do WhatsApp com a mensagem inicial sugerida; null se o número não for válido. */
export function whatsappLink(phone: ContactPhone, message: string = WHATSAPP_GREETING): string | null {
  if (!phone.valid) return null;
  return `https://wa.me/${phone.waDigits}?text=${encodeURIComponent(message)}`;
}
