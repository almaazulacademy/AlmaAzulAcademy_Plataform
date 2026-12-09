/**
 * Relógio da reprodução do fuso dos cupons.
 *
 * O "agora" começa em 09/12/2026 01:38:18 UTC — o instante em que o CI do
 * PR #95 (run 48206269661) reprovou "recusas que contam". Em Brasília ainda
 * eram 22:38 de 08/12: a data da sessão do banco (UTC) já era 09/12, a data
 * comercial dos cupons (`coupon_today()`, America/Sao_Paulo) ainda era 08/12.
 * Importar como o PRIMEIRO import do arquivo de teste, antes de criar o banco.
 */

import { installControlledClock } from "./controlled-clock.ts";

export const COUPON_MIDNIGHT_NOW = "2026-12-09T01:38:18.000Z";

installControlledClock(COUPON_MIDNIGHT_NOW);
