/**
 * Homologação real dos links protegidos da InfinitePay (fase 4B-2, testes T1–T7).
 *
 *   pnpm homologation:infinitepay <comando> [rótulo] [opções]
 *
 * Fala com a InfinitePay de verdade, mas fica fora da plataforma: não usa o banco,
 * não cria reserva, não mexe em vaga e não pede webhook (sem `webhook_url`, nenhum
 * aviso chega ao site). O retorno do pagamento vai para a página inicial, que
 * ignora os parâmetros. Cada link custa R$ 1,00, fixo no código; criar um link
 * não cobra nada, só pagar cobra, e o pagamento é sempre feito à mão por quem testa.
 *
 * A API Key é digitada na hora, sem eco, e só existe na memória deste processo:
 * não vai em argumento, variável de ambiente, histórico do terminal, arquivo ou
 * tela. Os resultados ficam em `~/alma-azul-homologacao-4b/` (fora do
 * repositório), sem a chave e sem dado de cliente: o pedido não leva `customer`.
 *
 * Comandos:
 *   simular   <rótulo> [--minutos N]  mostra o pedido, sem rede e sem chave
 *   criar     <rótulo> [--minutos N]  cria um link real protegido de R$ 1,00
 *   repetir   <rótulo>                reenvia o mesmo pedido, byte a byte (T2)
 *   variar    <rótulo>                reenvia com validade 1 min maior (T2b)
 *   consultar <rótulo> [--com-chave]  payment_check com os identificadores do retorno (T6)
 *   controle  <rótulo>                payment_check com o slug trocado de propósito (T6)
 *   anotar    <rótulo>                registra o que você viu na tela (T3, T4, T5, T7)
 *   resumo                            mostra tudo o que foi registrado
 *
 * A URL de retorno é colada quando o script pede, nunca como argumento: assim ela
 * não fica no histórico do terminal. Dela só se guardam `order_nsu`,
 * `transaction_nsu`, `slug` e o meio de pagamento — o necessário para consultar e
 * achar a venda em Suas vendas para o estorno. O link do comprovante não é guardado.
 *
 * Nenhum comando paga nada: o script só chama `POST /links` e `POST /payment_check`.
 * Todo pagamento é feito à mão, no navegador ou no app do banco, por quem testa.
 */

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const CHECKOUT_API = "https://api.checkout.infinitepay.io";
/** Um real por link. Não existe opção para mudar: valor maior exige alterar o código e nova aprovação. */
export const PRICE_CENTS = 100;
export const RETURN_URL = "https://www.almaazulacademy.com.br/?homologacao=4b";
export const RESULTS_DIR = join(homedir(), "alma-azul-homologacao-4b");
const TIMEOUT_MS = 20_000;
const LABEL = /^t[1-7][a-z]?$/;

export type Deps = {
  fetch: typeof fetch;
  /** Lê um segredo sem eco. */
  readSecret(prompt: string): Promise<string>;
  /** Lê uma linha visível (handle, confirmação). */
  readLine(prompt: string): Promise<string>;
  now(): Date;
  random(): string;
  dir: string;
  log(line: string): void;
  env: Record<string, string | undefined>;
};

type Saved = Record<string, unknown> & { rotulo: string; tipo: string; registradoEm: string };

/** Horário de Brasília com fuso explícito, em segundos inteiros (o mesmo formato do site). */
export function formatValidUntil(at: Date) {
  const local = new Date(at.getTime() - 3 * 3_600_000);
  return `${local.toISOString().slice(0, 19)}-03:00`;
}

/** Nunca se parece com o id de uma reserva (uuid): prefixo, rótulo, horário e sufixo aleatório. */
export function makeOrderNsu(label: string, at: Date, random: string) {
  if (!LABEL.test(label)) throw new Error(`Rótulo inválido: use t1 a t7, com letra opcional (ex.: t2b).`);
  if (!/^[a-z0-9]{6}$/.test(random)) throw new Error("Sufixo aleatório inválido.");
  const stamp = at.toISOString().replace(/\D/g, "").slice(0, 14);
  return `homolog-4b-${label}-${stamp}-${random}`;
}

export function buildLinkBody(input: { handle: string; orderNsu: string; label: string; validUntil: string }) {
  if (!/^[A-Za-z0-9._-]{2,64}$/.test(input.handle)) throw new Error("Handle inválida: a InfiniteTag sem o $.");
  return JSON.stringify({
    handle: input.handle,
    order_nsu: input.orderNsu,
    items: [{ quantity: 1, price: PRICE_CENTS, description: `Homologação 4B (${input.label}) — teste, não é reserva` }],
    redirect_url: RETURN_URL,
    options: { single_payment: true, valid_until: input.validUntil },
  });
}

/** Extrai da URL de retorno os identificadores que o `payment_check` exige. */
export function parseReturnUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("URL de retorno inválida: cole o endereço inteiro da barra do navegador.");
  }
  const get = (name: string) => url.searchParams.get(name)?.trim() ?? "";
  const found = { orderNsu: get("order_nsu"), transactionNsu: get("transaction_nsu"), slug: get("slug"), captureMethod: get("capture_method") };
  const missing = (["orderNsu", "transactionNsu", "slug"] as const).filter((key) => !found[key]);
  if (missing.length) throw new Error(`Faltam na URL de retorno: ${missing.join(", ")}.`);
  return found;
}

export function buildPaymentCheckBody(input: { handle: string; orderNsu: string; transactionNsu: string; slug: string }) {
  return JSON.stringify({ handle: input.handle, order_nsu: input.orderNsu, transaction_nsu: input.transactionNsu, slug: input.slug });
}

/** Só os campos documentados do `payment_check`: nada de dado de quem pagou. */
export function pickPaymentCheck(body: unknown) {
  if (!body || typeof body !== "object") return body;
  const allowed = ["success", "paid", "amount", "paid_amount", "installments", "capture_method"];
  const source = body as Record<string, unknown>;
  return Object.fromEntries(allowed.filter((key) => key in source).map((key) => [key, source[key]]).concat([["outrosCampos", Object.keys(source).filter((key) => !allowed.includes(key))]]));
}

/** Tira o que um terminal acrescenta ao colar (marcadores de colagem, escapes) e as bordas. */
export function cleanPastedSecret(value: string) {
  return value.replace(/\u001b\[20[01]~/g, "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").trim();
}

/** Recusa gravar ou mostrar qualquer coisa que contenha a chave. */
export function assertNoSecret(text: string, secret: string | null) {
  if (secret && secret.length >= 8 && text.includes(secret)) throw new Error("Bloqueado: o conteúdo continha a chave e não foi gravado nem exibido.");
  return text;
}

function validKey(raw: string) {
  const key = cleanPastedSecret(raw);
  if (!/^[\x21-\x7e]{8,256}$/.test(key)) throw new Error("Chave vazia ou com caracteres inválidos. Nada foi enviado.");
  return key;
}

function minutesOption(args: string[]) {
  const index = args.indexOf("--minutos");
  const minutes = index >= 0 ? Number(args[index + 1]) : 60;
  if (!Number.isInteger(minutes) || minutes < 3 || minutes > 120) throw new Error("--minutos precisa ser um inteiro de 3 a 120.");
  return minutes;
}

function fileFor(deps: Deps, name: string) {
  return join(deps.dir, `${name}.json`);
}

function save(deps: Deps, name: string, data: Saved, secret: string | null) {
  if (!existsSync(deps.dir)) mkdirSync(deps.dir, { recursive: true, mode: 0o700 });
  chmodSync(deps.dir, 0o700);
  const text = assertNoSecret(`${JSON.stringify(data, null, 2)}\n`, secret);
  const path = fileFor(deps, name);
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function load(deps: Deps, name: string): Saved {
  const path = fileFor(deps, name);
  if (!existsSync(path)) throw new Error(`Não há registro "${name}". Crie antes com: criar ${name}`);
  return JSON.parse(readFileSync(path, "utf8")) as Saved;
}

async function handleOf(deps: Deps) {
  const fromEnv = deps.env.INFINITEPAY_HANDLE?.trim().replace(/^\$/, "");
  return fromEnv || (await deps.readLine("InfiniteTag (handle), sem o $: ")).trim().replace(/^\$/, "");
}

async function confirm(deps: Deps, question: string) {
  const answer = (await deps.readLine(`${question} Digite SIM para continuar: `)).trim();
  if (answer !== "SIM") throw new Error("Cancelado: nada foi enviado.");
}

async function send(deps: Deps, path: string, body: string, apiKey: string | null) {
  const started = deps.now();
  try {
    const response = await deps.fetch(`${CHECKOUT_API}${path}`, {
      method: "POST",
      headers: apiKey ? { "Content-Type": "application/json", "X-Api-Key": apiKey } : { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: response.status, corpo: json ?? text.slice(0, 2_000), ms: deps.now().getTime() - started.getTime() };
  } catch (error) {
    return { status: 0, erro: error instanceof Error ? `${error.name}: ${error.message}` : "falha de rede", ms: deps.now().getTime() - started.getTime() };
  }
}

function linkUrl(reply: { corpo?: unknown }) {
  const body = reply.corpo as Record<string, unknown> | null;
  const value = body && typeof body === "object" ? body.url ?? body.checkout_url ?? body.link : null;
  return typeof value === "string" && value.startsWith("https://") ? value : null;
}

export async function run(argv: string[], deps: Deps) {
  const [command, label, ...rest] = argv;
  const stamp = () => deps.now().toISOString();

  if (command === "simular" || command === "criar") {
    const at = deps.now();
    const minutes = minutesOption(rest);
    const orderNsu = makeOrderNsu(label ?? "", at, deps.random());
    const validUntil = formatValidUntil(new Date(at.getTime() + minutes * 60_000));
    const handle = await handleOf(deps);
    const body = buildLinkBody({ handle, orderNsu, label, validUntil });
    deps.log(`Pedido (${body.length} bytes), sem chave:\n${body}`);
    if (command === "simular") return;
    if (existsSync(fileFor(deps, label))) throw new Error(`Já existe o registro "${label}". Use outro rótulo (ex.: ${label}b).`);
    await confirm(deps, `Criar um link REAL de R$ 1,00, válido por ${minutes} min? Criar não cobra; só pagar cobra.`);
    const key = validKey(await deps.readSecret("API Key da InfinitePay (não aparece na tela): "));
    const reply = await send(deps, "/links", body, key);
    const url = linkUrl(reply);
    const path = save(deps, label, { rotulo: label, tipo: "criar", registradoEm: stamp(), orderNsu, validUntil, minutos: minutes, pedido: body, resposta: reply, linkUrl: url }, key);
    deps.log(assertNoSecret(`HTTP ${reply.status}${url ? `\nLink: ${url}` : ""}\nRegistro: ${path}`, key));
    return;
  }

  if (command === "repetir" || command === "variar") {
    const original = load(deps, label ?? "");
    let body = String(original.pedido);
    if (command === "variar") {
      const parsed = JSON.parse(body) as { options: { valid_until: string } };
      parsed.options.valid_until = formatValidUntil(new Date(Date.parse(parsed.options.valid_until) + 60_000));
      body = JSON.stringify(parsed);
    }
    await confirm(deps, command === "repetir" ? "Reenviar exatamente o mesmo pedido?" : "Reenviar o pedido com validade 1 min maior?");
    const key = validKey(await deps.readSecret("API Key da InfinitePay (não aparece na tela): "));
    const reply = await send(deps, "/links", body, key);
    const url = linkUrl(reply);
    const same = Boolean(url) && url === original.linkUrl;
    const name = `${label}-${command === "repetir" ? "repeticao" : "variacao"}`;
    const path = save(deps, name, { rotulo: label, tipo: command, registradoEm: stamp(), pedidoIdentico: body === original.pedido, pedido: body, resposta: reply, linkUrl: url, mesmoLinkDoOriginal: same }, key);
    deps.log(assertNoSecret(`HTTP ${reply.status} — ${same ? "MESMO link do original" : "link DIFERENTE do original"}\nRegistro: ${path}`, key));
    return;
  }

  if (command === "consultar" || command === "controle") {
    const original = load(deps, label ?? "");
    if (rest.some((item) => /^https?:/i.test(item))) throw new Error("Não passe a URL no comando (ela ficaria no histórico). Rode sem ela e cole quando o script pedir.");
    const returned = parseReturnUrl(await deps.readLine("Cole a URL inteira da barra do navegador, depois do pagamento: "));
    if (returned.orderNsu !== original.orderNsu) throw new Error(`O order_nsu do retorno não é o do link "${label}". Nada foi consultado.`);
    const handle = await handleOf(deps);
    const withKey = rest.includes("--com-chave");
    const key = withKey ? validKey(await deps.readSecret("API Key da InfinitePay (não aparece na tela): ")) : null;
    const slug = command === "controle" ? `${returned.slug}x` : returned.slug;
    const body = buildPaymentCheckBody({ handle, orderNsu: returned.orderNsu, transactionNsu: returned.transactionNsu, slug });
    const reply = await send(deps, "/payment_check", body, key);
    const name = `${label}-${command}${withKey ? "-com-chave" : ""}-${deps.now().toISOString().replace(/\D/g, "").slice(0, 14)}`;
    const path = save(deps, name, { rotulo: label, tipo: command, registradoEm: stamp(), comChave: withKey, slugAlterado: command === "controle", meioDePagamento: returned.captureMethod, identificadores: { orderNsu: returned.orderNsu, transactionNsu: returned.transactionNsu, slug: returned.slug }, pedido: body, resposta: { ...reply, corpo: pickPaymentCheck(reply.corpo) } }, key);
    const body2 = reply.corpo as Record<string, unknown> | null;
    deps.log(assertNoSecret(`HTTP ${reply.status} — paid=${String(body2?.paid)} amount=${String(body2?.amount)} paid_amount=${String(body2?.paid_amount)}\nRegistro: ${path}`, key));
    return;
  }

  if (command === "anotar") {
    if (!LABEL.test(label ?? "")) throw new Error("Rótulo inválido: use t1 a t7, com letra opcional (ex.: t3b).");
    const result = (await deps.readLine("Resultado (aprovado, reprovado ou informativo): ")).trim().toLowerCase();
    if (!["aprovado", "reprovado", "informativo"].includes(result)) throw new Error("Use aprovado, reprovado ou informativo.");
    const note = (await deps.readLine("O que aconteceu (uma linha, sem dados pessoais): ")).trim().slice(0, 500);
    if (!note) throw new Error("Anotação vazia.");
    const path = save(deps, `${label}-anotacao-${deps.now().toISOString().replace(/\D/g, "").slice(0, 14)}`, { rotulo: label, tipo: "anotar", registradoEm: stamp(), resultado: result, anotacao: note }, null);
    deps.log(`Anotado: ${result}\nRegistro: ${path}`);
    return;
  }

  if (command === "resumo") {
    if (!existsSync(deps.dir)) { deps.log("Nenhum registro ainda."); return; }
    for (const file of readdirSync(deps.dir).filter((item) => item.endsWith(".json")).sort()) {
      const data = JSON.parse(readFileSync(join(deps.dir, file), "utf8")) as Saved & { resposta?: { status?: number; corpo?: Record<string, unknown> }; linkUrl?: string | null; validUntil?: string; mesmoLinkDoOriginal?: boolean };
      const reply = data.resposta?.corpo ?? {};
      if (data.tipo === "anotar") { deps.log(`${file}: anotação ${String(data.resultado)} — ${String(data.anotacao)}`); continue; }
      deps.log(`${file}: ${data.tipo} HTTP ${data.resposta?.status}${data.linkUrl ? ` link ${data.linkUrl}` : ""}${data.validUntil ? ` até ${data.validUntil}` : ""}${data.mesmoLinkDoOriginal !== undefined ? ` mesmo=${data.mesmoLinkDoOriginal}` : ""}${"paid" in reply ? ` paid=${String(reply.paid)} amount=${String(reply.amount)} paid_amount=${String(reply.paid_amount)}` : ""}`);
    }
    return;
  }

  throw new Error("Comandos: simular, criar, repetir, variar, consultar, controle, anotar, resumo. Veja docs/infinitepay-homologacao-real.md.");
}

/** Leitura sem eco: cada tecla é consumida e nada é escrito na tela. */
function readSecretFromTty(prompt: string) {
  return new Promise<string>((resolve, reject) => {
    const input = process.stdin;
    if (!input.isTTY) { reject(new Error("A chave só pode ser digitada num terminal interativo.")); return; }
    process.stdout.write(prompt);
    let value = "";
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") { finish(); resolve(cleanPastedSecret(value)); return; }
        if (char === "\u0003") { finish(); reject(new Error("Cancelado.")); return; }
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    };
    const finish = () => { input.off("data", onData); input.setRawMode(false); input.pause(); process.stdout.write("\n"); };
    input.on("data", onData);
  });
}

function readLineFromTty(prompt: string) {
  return new Promise<string>((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.question(prompt, (answer) => { rl.close(); resolve(answer); });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  run(process.argv.slice(2), {
    fetch: globalThis.fetch,
    readSecret: readSecretFromTty,
    readLine: readLineFromTty,
    now: () => new Date(),
    random: () => crypto.randomUUID().replace(/-/g, "").slice(0, 6),
    dir: RESULTS_DIR,
    log: (line) => console.log(line),
    env: process.env,
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Falha.");
    process.exitCode = 1;
  });
}
