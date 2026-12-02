import { actionResponse } from "@/lib/admin/infinitepay-homologation-http";
import { realHttpEnv } from "@/lib/admin/infinitepay-homologation-server";

export const dynamic = "force-dynamic";
/** O envio espera a InfinitePay por até 12 s; a função não pode morrer antes de gravar o resultado. */
export const maxDuration = 30;

/** Homologação 4B-2 (temporária): só ADMIN, só com INFINITEPAY_HOMOLOGATION_ENABLED=true. */
export async function POST(request: Request) {
  return actionResponse(request, realHttpEnv());
}
