/**
 * O campo "Tem um cupom de desconto?" aparece nesta sessão?
 *
 * Só com `COUPONS_CHECKOUT_ENABLED=true` — desligada, nem consulta o banco e a
 * página fica como sempre foi. Ligada, decide `coupon_field_visible`:
 * experiência regular sempre; evento especial só quando algum cupom ativo e
 * não vencido o seleciona. Falha na leitura esconde o campo: a reserva sem
 * cupom continua funcionando.
 */

type Rpc = (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string } | null }>;

export async function couponFieldVisible(enabled: boolean, rpc: Rpc | null, sessionId: string): Promise<boolean> {
  if (!enabled || !rpc) return false;
  try {
    const { data, error } = await rpc("coupon_field_visible", { p_session_id: sessionId });
    return !error && data === true;
  } catch {
    return false;
  }
}
