import { returnResponse } from "@/lib/admin/infinitepay-homologation-http";
import { realHttpEnv } from "@/lib/admin/infinitepay-homologation-server";

export const dynamic = "force-dynamic";
/** O retorno consulta a InfinitePay por até 12 s antes de redirecionar. */
export const maxDuration = 30;

/** Volta da InfinitePay depois de um pagamento de homologação: processa e redireciona sem parâmetros. */
export async function GET(request: Request) {
  return returnResponse(request, realHttpEnv());
}
