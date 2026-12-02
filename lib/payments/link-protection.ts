/**
 * Interruptor da proteção do link (fase 4B). Só o texto exato `true` liga.
 *
 * Desligado (ausente ou qualquer outro valor): o pedido à InfinitePay é
 * idêntico ao de antes e o banco não é consultado sobre proteção.
 * Ligado: todo link novo sai com pagamento único e validade, ou não sai. Nunca
 * se cria um link sem proteção no lugar de um protegido que falhou.
 */
export function linkProtectionEnabled() {
  return process.env.INFINITEPAY_LINK_OPTIONS?.trim() === "true";
}
