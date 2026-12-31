/**
 * Histórico de Experiências — F3 (detalhamento, instrutores, validação,
 * observações, contatos).
 *
 * - regras puras: flags, portas, corpo das mutações, erros, telefone e
 *   WhatsApp, presença, avisos, linha do tempo, retorno seguro, atualização da
 *   listagem;
 * - de ponta a ponta pelas funções das rotas (`session-history-handlers.ts`)
 *   contra as RPCs reais da F1 num Postgres em memória (PGlite): papéis,
 *   instrutores, conflitos, validação e revisões, fotografias, observações e
 *   auditoria;
 * - contratos de código: portas das rotas e da página, nada de dado pessoal na
 *   listagem, em logs ou em cache.
 *
 * Nenhum teste fala com o Supabase de produção. Nomes e telefones são fictícios.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { WHATSAPP_GREETING, parseContactPhone, whatsappLink } from "../lib/admin/contact-phone.ts";
import {
  canWriteSessionHistory,
  isSessionHistoryAdminEnabled,
  isSessionHistoryDetailEnabled,
  isSessionHistoryWriteEnabled,
} from "../lib/admin/session-history.ts";
import { fetchSessionHistoryDetail, fetchSessionHistoryPage, type HistoryRpc } from "../lib/admin/session-history-data.ts";
import {
  HistoryRpcError,
  buildTimeline,
  historyDetailHref,
  historyMutationError,
  instructorChanges,
  isRetroactiveValidation,
  HISTORY_REFRESH_MAX_AGE_MS,
  UNKNOWN_RESULT_MESSAGE,
  classifyMutationResponse,
  outcomeAfterChange,
  outcomeViewFromState,
  readHistoryRefresh,
  sendHistoryMutation,
  outcomeWarnings,
  parseInstructorsSetBody,
  parseNotesBody,
  parseOutcomeBody,
  presenceLabel,
  safeHistoryReturnPath,
  type DetailAuditEntry,
} from "../lib/admin/session-history-detail.ts";
import {
  handleEligibleInstructors,
  handleInstructorsSet,
  handleNotesUpdate,
  handleOutcomeRecord,
  handleWriteState,
  historyWriteGate,
  type HistoryHandlerDeps,
} from "../lib/admin/session-history-handlers.ts";
import { fullDatabase } from "./support/full-database.ts";
import { createPgliteAdmin } from "./support/pglite-admin.ts";
import { sqlRpc } from "./support/sql-rpc.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, type Row } from "./support/reschedule-email-fixtures.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const source = (path: string) => readFileSync(join(ROOT, path), "utf8");
function walk(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = join(dir, name);
    return statSync(join(ROOT, path)).isDirectory() ? walk(path) : [path];
  });
}

const ON = { SESSION_HISTORY_ADMIN_ENABLED: "true", SESSION_HISTORY_DETAIL_ENABLED: "true", SESSION_HISTORY_WRITE_ENABLED: "true" };
const OPERATOR = "c0000000-0000-4000-8000-0000000000f1";
const SECOND_INSTRUCTOR = "c0000000-0000-4000-8000-0000000000f2";
const INACTIVE_ADMIN = "c0000000-0000-4000-8000-0000000000f3";
const LATER_DISABLED = "c0000000-0000-4000-8000-0000000000f4";

// --- Flags e portas ----------------------------------------------------------------

test("flags: detalhe e escrita nascem desligadas, são independentes e dependem da flag principal", () => {
  assert.equal(isSessionHistoryDetailEnabled({}), false);
  assert.equal(isSessionHistoryWriteEnabled({}), false);
  // Sem a principal, nenhuma das duas liga.
  assert.equal(isSessionHistoryDetailEnabled({ SESSION_HISTORY_DETAIL_ENABLED: "true" }), false);
  assert.equal(isSessionHistoryWriteEnabled({ SESSION_HISTORY_WRITE_ENABLED: "true" }), false);
  // Uma sem a outra.
  const main = { SESSION_HISTORY_ADMIN_ENABLED: "true" };
  assert.equal(isSessionHistoryDetailEnabled({ ...main, SESSION_HISTORY_DETAIL_ENABLED: "true" }), true);
  assert.equal(isSessionHistoryWriteEnabled({ ...main, SESSION_HISTORY_DETAIL_ENABLED: "true" }), false);
  assert.equal(isSessionHistoryWriteEnabled({ ...main, SESSION_HISTORY_WRITE_ENABLED: " TRUE " }), true);
  assert.equal(isSessionHistoryDetailEnabled({ ...main, SESSION_HISTORY_WRITE_ENABLED: "true" }), false);
  for (const value of ["1", "yes", "on", ""]) assert.equal(isSessionHistoryWriteEnabled({ ...main, SESSION_HISTORY_WRITE_ENABLED: value }), false, value);
  // A F2 continua igual.
  assert.equal(isSessionHistoryAdminEnabled(main), true);
});

test("portas: flags primeiro (404), depois só ADMIN escreve; detalhe exigido só nas escritas da página", () => {
  const admin = { actor: { userId: ADMIN, role: "ADMIN" } };
  const operator = { actor: { userId: OPERATOR, role: "OPERATOR" } };
  const instructor = { actor: { userId: INSTRUCTOR, role: "INSTRUCTOR" } };
  // Tudo desligado: 404 para todos, inclusive ADMIN.
  assert.equal(historyWriteGate("list", { ...admin, env: {} })?.status, 404);
  assert.equal(historyWriteGate("detail", { ...admin, env: {} })?.status, 404);
  // Escrita sem detalhamento: a listagem edita; a página de detalhe não.
  const writeOnly = { SESSION_HISTORY_ADMIN_ENABLED: "true", SESSION_HISTORY_WRITE_ENABLED: "true" };
  assert.equal(historyWriteGate("list", { ...admin, env: writeOnly }), null);
  assert.equal(historyWriteGate("detail", { ...admin, env: writeOnly })?.status, 404);
  // Detalhamento sem escrita: nada escreve.
  const detailOnly = { SESSION_HISTORY_ADMIN_ENABLED: "true", SESSION_HISTORY_DETAIL_ENABLED: "true" };
  assert.equal(historyWriteGate("list", { ...admin, env: detailOnly })?.status, 404);
  assert.equal(historyWriteGate("detail", { ...admin, env: detailOnly })?.status, 404);
  // Tudo ligado: só ADMIN.
  assert.equal(historyWriteGate("detail", { ...admin, env: ON }), null);
  assert.equal(historyWriteGate("list", { ...operator, env: ON })?.status, 403);
  assert.equal(historyWriteGate("detail", { ...instructor, env: ON })?.status, 403);
  assert.equal(canWriteSessionHistory("ADMIN"), true);
  for (const role of ["OPERATOR", "INSTRUCTOR", "admin", ""]) assert.equal(canWriteSessionHistory(role), false, role);
});

// --- Corpo das mutações -------------------------------------------------------------

const UID = "f0000000-0000-4000-8000-0000000000a1";

test("flags × papéis: as 8 combinações das três flags para ADMIN, OPERATOR e INSTRUCTOR, todas decididas no servidor", () => {
  const names = ["SESSION_HISTORY_ADMIN_ENABLED", "SESSION_HISTORY_DETAIL_ENABLED", "SESSION_HISTORY_WRITE_ENABLED"] as const;
  for (let mask = 0; mask < 8; mask += 1) {
    const env = Object.fromEntries(names.map((name, bit) => [name, mask & (1 << bit) ? "true" : "false"]));
    const [main, detail, write] = names.map((name) => env[name] === "true");
    assert.equal(isSessionHistoryAdminEnabled(env), main);
    assert.equal(isSessionHistoryDetailEnabled(env), main && detail, `detalhe ${mask}`);
    assert.equal(isSessionHistoryWriteEnabled(env), main && write, `escrita ${mask}`);
    for (const role of ["ADMIN", "OPERATOR", "INSTRUCTOR"]) {
      const actor = { userId: ADMIN, role };
      const list = historyWriteGate("list", { actor, env });
      const page = historyWriteGate("detail", { actor, env });
      const listOpen = main && write && role === "ADMIN";
      const pageOpen = main && detail && write && role === "ADMIN";
      assert.equal(list === null, listOpen, `lista ${mask} ${role}`);
      assert.equal(page === null, pageOpen, `detalhe ${mask} ${role}`);
      // Flag desligada responde 404 (como se não existisse); flag ligada e papel errado, 403.
      if (!listOpen) assert.equal(list!.status, main && write ? 403 : 404, `lista ${mask} ${role}`);
      if (!pageOpen) assert.equal(page!.status, main && detail && write ? 403 : 404, `detalhe ${mask} ${role}`);
    }
  }
  // Só detalhe ligado = leitura sem escrita.
  const readOnly = { SESSION_HISTORY_ADMIN_ENABLED: "true", SESSION_HISTORY_DETAIL_ENABLED: "true" };
  assert.equal(isSessionHistoryDetailEnabled(readOnly), true);
  assert.equal(historyWriteGate("detail", { actor: { userId: ADMIN, role: "ADMIN" }, env: readOnly })!.status, 404);
  assert.equal(historyWriteGate("list", { actor: { userId: ADMIN, role: "ADMIN" }, env: readOnly })!.status, 404);
  // A atribuição de instrutores é a mesma RPC nos dois lugares, e a rota dela só devolve revisões e nomes da equipe.
  const instructorsRoute = source("app/api/admin/session-history/[sessionId]/instructors/route.ts");
  assert.match(instructorsRoute, /handleInstructorsSet/);
  assert.doesNotMatch(source("lib/admin/session-history-handlers.ts"), /participants|holderPhone|holderName/, "nenhuma rota de escrita devolve dado de cliente");
  // Página de detalhe confere a flag no servidor; a listagem só mostra botões com as flags.
  assert.match(source("app/admin/historico/[sessionId]/page.tsx"), /isSessionHistoryDetailEnabled\(\)/);
  const list = source("app/admin/historico/page.tsx");
  assert.match(list, /isSessionHistoryWriteEnabled\(\) && canWriteSessionHistory\(context\.profile\.role\)/);
  assert.match(list, /isSessionHistoryDetailEnabled\(\) \? historyHref/);
});

test("código: sem acesso direto às tabelas do histórico e nenhuma chave de servidor em componente de navegador", () => {
  const tables = /\.from\(["'](session_instructors|session_operational_records|session_operational_snapshots|session_operational_snapshot_items)["']\)/;
  for (const file of [...walk("app"), ...walk("components"), ...walk("lib")].filter((path) => /\.(ts|tsx)$/.test(path))) {
    const text = source(file);
    assert.doesNotMatch(text, tables, file);
    if (/^["']use client["']/.test(text.trimStart())) {
      assert.doesNotMatch(text, /SUPABASE_SERVICE_ROLE|getSupabaseAdminClient|supabase\/server|service_role/, `${file} é de navegador`);
    }
  }
});

test("corpo: identidade nunca vem do navegador — chave a mais (actorId, p_actor_id, role) é recusada", () => {
  for (const extra of [{ actorId: ADMIN }, { p_actor_id: ADMIN }, { userId: ADMIN }, { role: "ADMIN" }]) {
    assert.equal(parseInstructorsSetBody({ expectedRevision: 0, instructors: [], ...extra }).ok, false);
    assert.equal(parseNotesBody({ expectedRevision: 0, notes: "x", ...extra }).ok, false);
    assert.equal(parseOutcomeBody({ outcome: "HELD", notHeldReason: null, expectedRevision: 0, expectedFingerprint: "a".repeat(32), ...extra }).ok, false);
  }
  // Também dentro de cada instrutor.
  assert.equal(parseInstructorsSetBody({ expectedRevision: 0, instructors: [{ userId: UID, role: null, actorId: ADMIN }] }).ok, false);
});

test("corpo de instrutores: papel opcional, sem repetição, até 10, motivo de 3 a 500 caracteres", () => {
  const ok = parseInstructorsSetBody({ expectedRevision: 3, instructors: [{ userId: UID.toUpperCase() }, { userId: ADMIN, role: "LEAD" }], reason: "  " });
  assert.ok(ok.ok);
  assert.deepEqual(ok.value, { expectedRevision: 3, instructors: [{ userId: UID, role: null }, { userId: ADMIN, role: "LEAD" }], reason: null });
  assert.equal(parseInstructorsSetBody({ expectedRevision: 0, instructors: [{ userId: UID }, { userId: UID.toUpperCase() }] }).ok, false, "duplicado");
  assert.equal(parseInstructorsSetBody({ expectedRevision: 0, instructors: Array.from({ length: 11 }, (_, i) => ({ userId: `f0000000-0000-4000-8000-0000000000${(10 + i).toString()}` })) }).ok, false);
  assert.equal(parseInstructorsSetBody({ expectedRevision: 0, instructors: [{ userId: UID, role: "BOSS" }] }).ok, false);
  assert.equal(parseInstructorsSetBody({ expectedRevision: 0, instructors: [{ userId: "x" }] }).ok, false);
  assert.equal(parseInstructorsSetBody({ expectedRevision: -1, instructors: [] }).ok, false);
  assert.equal(parseInstructorsSetBody({ expectedRevision: 1.5, instructors: [] }).ok, false);
  assert.equal(parseInstructorsSetBody({ expectedRevision: 0, instructors: [], reason: "ab" }).ok, false);
  assert.equal(parseInstructorsSetBody({ expectedRevision: 0, instructors: [], reason: "x".repeat(501) }).ok, false);
  assert.equal(parseInstructorsSetBody(null).ok, false);
  assert.equal(parseInstructorsSetBody([]).ok, false);
});

test("corpo da situação: motivo obrigatório na não realização, proibido na realização; impressão digital exigida", () => {
  const fp = "0123456789abcdef0123456789abcdef";
  assert.ok(parseOutcomeBody({ outcome: "HELD", expectedRevision: 0, expectedFingerprint: fp }).ok);
  assert.ok(parseOutcomeBody({ outcome: "NOT_HELD", notHeldReason: "WEATHER", expectedRevision: 0, expectedFingerprint: fp }).ok);
  assert.equal(parseOutcomeBody({ outcome: "NOT_HELD", expectedRevision: 0, expectedFingerprint: fp }).ok, false);
  assert.equal(parseOutcomeBody({ outcome: "NOT_HELD", notHeldReason: "RAIN", expectedRevision: 0, expectedFingerprint: fp }).ok, false);
  assert.equal(parseOutcomeBody({ outcome: "HELD", notHeldReason: "WEATHER", expectedRevision: 0, expectedFingerprint: fp }).ok, false);
  assert.equal(parseOutcomeBody({ outcome: "HELD", expectedRevision: 0 }).ok, false, "sem impressão digital");
  assert.equal(parseOutcomeBody({ outcome: "HELD", expectedRevision: 0, expectedFingerprint: "x" }).ok, false);
  assert.equal(parseOutcomeBody({ outcome: "MAYBE", expectedRevision: 0, expectedFingerprint: fp }).ok, false);
  assert.equal(parseOutcomeBody({ outcome: "HELD", expectedRevision: 0, expectedFingerprint: fp, revisionReason: "no" }).ok, false);
});

test("corpo das observações: até 2.000 caracteres; vazio ou só espaços limpa", () => {
  assert.deepEqual(parseNotesBody({ expectedRevision: 2, notes: "  remo extra  " }), { ok: true, value: { expectedRevision: 2, notes: "remo extra" } });
  assert.deepEqual(parseNotesBody({ expectedRevision: 2, notes: "   " }), { ok: true, value: { expectedRevision: 2, notes: null } });
  assert.deepEqual(parseNotesBody({ expectedRevision: 2, notes: null }), { ok: true, value: { expectedRevision: 2, notes: null } });
  assert.ok(parseNotesBody({ expectedRevision: 0, notes: "x".repeat(2000) }).ok);
  assert.equal(parseNotesBody({ expectedRevision: 0, notes: "x".repeat(2001) }).ok, false);
  assert.equal(parseNotesBody({ expectedRevision: 0, notes: 12 }).ok, false);
  assert.equal(parseNotesBody({ expectedRevision: 0 }).ok, false);
});

test("erros: símbolos da F1 viram status e texto próprios; mensagem crua do banco nunca chega à tela", () => {
  const cases: [string, number][] = [
    ["ADMIN_FORBIDDEN", 403], ["SESSION_NOT_FOUND", 404], ["SESSION_INSTRUCTORS_CHANGED", 409], ["SESSION_OUTCOME_CHANGED", 409],
    ["SESSION_NOTES_CHANGED", 409], ["SESSION_DATA_CHANGED", 409], ["SESSION_NOT_ENDED", 409], ["REMOVAL_REASON_REQUIRED", 422],
    ["REVISION_REASON_REQUIRED", 422], ["NOTES_CONTAIN_PERSONAL_DATA", 422], ["INSTRUCTOR_NOT_ELIGIBLE", 422],
  ];
  for (const [code, status] of cases) {
    const mapped = historyMutationError(new HistoryRpcError(code));
    assert.equal(mapped.status, status, code);
    assert.equal(mapped.code, code);
    assert.doesNotMatch(mapped.message, /[A-Z]{3,}_[A-Z]/, "texto legível, sem símbolo");
  }
  // Prefixo de outro símbolo não engana.
  assert.equal(historyMutationError(new Error("SESSION_NOTES_CHANGED_X")).status, 500);
  const leaked = historyMutationError(new Error(`duplicate key value violates unique constraint "x" (Maria Fictícia, 61999998888)`));
  assert.equal(leaked.status, 500);
  assert.doesNotMatch(leaked.message, /Maria|6199|constraint/);
});

// --- Telefone e WhatsApp -----------------------------------------------------------

test("telefone brasileiro: completo, legível, sem duplicar o 55, em qualquer formato gravado", () => {
  for (const raw of ["+5561999998888", "5561999998888", "61999998888", "(61) 99999-8888", "+55 (61) 99999-8888", "0055 61 99999 8888"]) {
    const phone = parseContactPhone(raw);
    assert.ok(phone.valid, raw);
    assert.equal(phone.kind, "BR");
    assert.equal(phone.e164, "+5561999998888", raw);
    assert.equal(phone.display, "+55 (61) 99999-8888", raw);
    assert.equal(phone.waDigits, "5561999998888", raw);
  }
  const landline = parseContactPhone("+556133334444");
  assert.ok(landline.valid);
  assert.equal(landline.display, "+55 (61) 3333-4444");
  // O DDD 55 (RS) não é confundido com o código do país.
  const rs = parseContactPhone("55991234567");
  assert.ok(rs.valid);
  assert.equal(rs.e164, "+5555991234567");
  assert.equal(parseContactPhone("+555581234567").valid, false, "celular de 9 dígitos sem o 9 inicial é inválido");
});

test("telefone internacional: preservado como está, nunca presumido brasileiro; inválido não vira link", () => {
  const uk = parseContactPhone("+44 20 7946 0958");
  assert.ok(uk.valid);
  assert.equal(uk.kind, "INTERNATIONAL");
  assert.equal(uk.e164, "+442079460958");
  assert.equal(whatsappLink(uk), `https://wa.me/442079460958?text=${encodeURIComponent(WHATSAPP_GREETING)}`);
  const us = parseContactPhone("+1 (415) 555-0100");
  assert.ok(us.valid);
  assert.equal(us.waDigits, "14155550100");
  // Sem "+", nunca se presume outro país: 11 dígitos são lidos como brasileiros (e validados como tal).
  assert.equal(parseContactPhone("14155550100").valid, false, "número dos EUA sem + não vira brasileiro nem americano");
  const local = parseContactPhone("14991234567");
  assert.ok(local.valid && local.kind === "BR" && local.e164 === "+5514991234567");
  for (const raw of ["", "   ", null, undefined]) assert.deepEqual(parseContactPhone(raw), { valid: false, reason: "MISSING", raw: "" });
  for (const raw of ["abc", "123", "+0123456789", "+55 0 9999-8888", "+5561899998888", "telefone: 61999998888", "+1234567890123456"]) {
    const phone = parseContactPhone(raw);
    assert.equal(phone.valid, false, raw);
    assert.equal(whatsappLink(phone), null, raw);
  }
});

test("contatos: DDD só da lista da ANATEL; formato conferido não é promessa de número existente ou com WhatsApp", () => {
  // DDDs que não existem não viram número brasileiro (nem com, nem sem o 55).
  for (const value of ["(20) 99999-8888", "2025550100", "(23) 3333-4444", "+55 (30) 99999-8888", "5590999998888".replace("5590", "5550")]) {
    assert.equal(parseContactPhone(value).valid, false, value);
  }
  for (const [value, e164] of [["(61) 99999-8888", "+5561999998888"], ["+55 (55) 3222-1111", "+555532221111"], ["0055 11 98888-7777", "+5511988887777"]] as const) {
    const phone = parseContactPhone(value);
    assert.ok(phone.valid && phone.kind === "BR" && phone.e164 === e164, value);
  }
  // Estrangeiro só com + ou 00; nunca ganha +55.
  const us = parseContactPhone("+1 202 555 0100");
  assert.ok(us.valid && us.kind === "INTERNATIONAL" && us.e164 === "+12025550100");
  assert.ok(!whatsappLink(parseContactPhone("2025550100")), "sem + e sem formato brasileiro: sem link");
  // A tela fala de formato, não de validade real, e mantém o número inteiro visível.
  const ui = source("components/admin/history/contact-actions.tsx");
  assert.match(ui, /formato não reconhecido — sem link/);
  assert.match(ui, /não verifica se o número existe ou tem WhatsApp/);
  assert.doesNotMatch(ui, /número (válido|verificado|confirmado)|truncate|text-ellipsis/);
  assert.match(ui, /whitespace-nowrap font-mono/, "o número não quebra nem é cortado no celular");
  assert.match(ui, /data-contact-international/);
  // Nada de envio, CRM ou API: só o link oficial aberto pela pessoa.
  assert.doesNotMatch(ui, /api\.whatsapp|graph\.facebook|sendMessage|fetch\(/);
});

test("WhatsApp: link oficial wa.me, número normalizado e saudação codificada (emoji incluído); nada é enviado", () => {
  const link = whatsappLink(parseContactPhone("61 99999-8888"))!;
  assert.equal(WHATSAPP_GREETING, "Olá, tudo bem? Aqui é da Alma Azul Academy! 🌊");
  assert.ok(link.startsWith("https://wa.me/5561999998888?text="));
  const url = new URL(link);
  assert.equal(url.searchParams.get("text"), WHATSAPP_GREETING);
  assert.doesNotMatch(link.split("?text=")[1], /[ ?,]/, "texto codificado na URL");
  assert.match(link, /%F0%9F%8C%8A$/, "emoji em UTF-8");
  assert.doesNotMatch(link, /wa\.me\/\+|wa\.me\/5555/, "sem + e sem 55 duplicado");
  const component = source("components/admin/history/contact-actions.tsx");
  assert.match(component, /target="_blank"/);
  assert.match(component, /rel="noopener noreferrer"/);
  assert.match(component, /navigator\.clipboard\.writeText\(phone\.e164\)/, "copia a forma internacional");
  assert.match(component, /select-text|select-all/, "seleção manual possível");
  assert.doesNotMatch(component, /fetch\(|api\.whatsapp|graph\.facebook/, "nenhuma integração nem envio");
});

// --- Presença, avisos, retroativa ---------------------------------------------------

test("presença: 4/4, 2/4, 0/4 e 'Sem registro' — falta de informação nunca vira ausência", () => {
  assert.equal(presenceLabel({ presence: "FULL", checkedInCount: 4, quantity: 4 }), "4/4");
  assert.equal(presenceLabel({ presence: "PARTIAL", checkedInCount: 2, quantity: 4 }), "2/4");
  assert.equal(presenceLabel({ presence: "ABSENT", checkedInCount: 0, quantity: 4 }), "0/4");
  assert.equal(presenceLabel({ presence: "NO_INFO", checkedInCount: null, quantity: 4 }), "Sem registro");
});

const LIVE = { capacity: 10, confirmedReservations: 2, confirmedParticipants: 5, presentParticipants: 3, registeredAbsences: 1, participantsWithoutInfo: 1, reservationsFull: 0, reservationsPartial: 1, reservationsAbsent: 0, reservationsWithoutInfo: 1, fingerprint: "f".repeat(32) };
const EVIDENCE = { movedOutTotal: 0, movedOutAfterEnd: 0, standbyFromSession: 0, reservationsAwaitingReschedule: 0 };
const SESSION = { sessionId: UID, experienceId: UID, experienceTitle: "Remada Fictícia", baseName: null, startsAt: "2025-03-10T13:00:00Z", endsAt: "2025-03-10T14:30:00Z", durationMinutes: 90, sessionStatus: "CLOSED", capacity: 10, capacityAtCreation: null };

test("avisos: escolha contrária às evidências é sinalizada (sem bloquear); os critérios são os da prévia da F1", () => {
  const detail = { live: LIVE, evidence: EVIDENCE, session: SESSION };
  assert.deepEqual(outcomeWarnings(detail, "NOT_HELD"), ["NOT_HELD_WITH_PRESENCE"]);
  assert.deepEqual(outcomeWarnings(detail, "HELD"), []);
  const nobody = { ...LIVE, presentParticipants: 0, registeredAbsences: 0, participantsWithoutInfo: 5, reservationsPartial: 0, reservationsWithoutInfo: 2 };
  assert.deepEqual(outcomeWarnings({ ...detail, live: nobody }, "HELD"), ["HELD_WITHOUT_POSITIVE_PRESENCE", "NO_PRESENCE_REGISTERED"]);
  const zeros = { ...LIVE, presentParticipants: 0, registeredAbsences: 5, participantsWithoutInfo: 0, reservationsPartial: 0, reservationsAbsent: 2, reservationsWithoutInfo: 0 };
  assert.deepEqual(outcomeWarnings({ ...detail, live: zeros }, null), ["ONLY_ZERO_CHECKINS"]);
  assert.deepEqual(outcomeWarnings({ ...detail, evidence: { ...EVIDENCE, standbyFromSession: 1 }, session: { ...SESSION, sessionStatus: "CANCELLED" } }, "HELD"), ["RESERVATIONS_LEFT_THIS_SESSION", "CANCELLED_SESSION"]);
});

test("retroativa: validada em dia posterior ao da turma pelo calendário de Brasília, inclusive perto da meia-noite", () => {
  // Turma às 23:30 de 14/03 em Brasília (02:30 UTC de 15/03).
  assert.equal(isRetroactiveValidation("2025-03-15T02:30:00Z", new Date("2025-03-15T02:59:00Z")), false, "mesmo dia em Brasília");
  assert.equal(isRetroactiveValidation("2025-03-15T02:30:00Z", new Date("2025-03-15T03:00:00Z")), true, "virou o dia em Brasília");
});

// --- Linha do tempo -----------------------------------------------------------------

test("linha do tempo: mesma transação vira uma operação; instantes iguais ficam marcados sem ordem inventada; revisões dão a sequência", () => {
  const names = new Map([[ADMIN, "Ana Admin"], [INSTRUCTOR, "Igor Instrutor"]]);
  const t1 = "2026-12-09T13:00:00.000000+00:00";
  const t2 = "2026-12-09T14:00:00.000000+00:00";
  const audit: DetailAuditEntry[] = [
    { action: "SESSION_NOTES_UPDATED", actorName: "Ana Admin", reason: null, metadata: { revision: 2, previousNotes: "a", notes: "b" }, createdAt: t2 },
    { action: "SESSION_OUTCOME_VALIDATED", actorName: "Bia Admin", reason: null, metadata: { version: 1, outcome: "HELD" }, createdAt: t2 },
    { action: "SESSION_INSTRUCTOR_ADDED", actorName: "Ana Admin", reason: "escala", metadata: { instructorUserId: INSTRUCTOR, role: "LEAD" }, createdAt: t1 },
    { action: "SESSION_INSTRUCTOR_REMOVED", actorName: "Ana Admin", reason: "escala", metadata: { instructorUserId: ADMIN }, createdAt: t1 },
  ];
  const timeline = buildTimeline(audit, names, { WEATHER: "Clima" });
  assert.equal(timeline.length, 3);
  assert.deepEqual(timeline.map((group) => group.events.length), [1, 1, 2]);
  const [notes, outcome, instructors] = timeline;
  assert.equal(notes.sequence, "observação, revisão 2");
  assert.equal(outcome.sequence, "fotografia v1");
  assert.equal(notes.simultaneous && outcome.simultaneous, true, "mesmo instante: ordem não determinada");
  assert.deepEqual([notes.events[0].action, outcome.events[0].action], ["SESSION_NOTES_UPDATED", "SESSION_OUTCOME_VALIDATED"], "empate mantém a ordem recebida");
  // Mesmo instante, sem identificador de operação: juntos só visualmente, nunca "mesma operação".
  assert.equal(instructors.relation, "SAME_INSTANT");
  assert.equal(instructors.simultaneous, false);
  assert.deepEqual(instructors.events.map((event) => event.detail), ["Igor Instrutor (responsável)", "Ana Admin"]);
  assert.equal(instructors.events[1].reason, "escala");
  assert.equal(notes.relation, "SINGLE");
});

test("linha do tempo: só batchId comprova uma operação; nome igual não é a mesma pessoa; lotes diferentes no mesmo instante ficam separados", () => {
  const names = new Map([[INSTRUCTOR, "Igor"], [ADMIN, "Ana"], [UID, "Uma"]]);
  const at = "2026-12-09T13:00:00.000000+00:00";
  const event = (action: string, actorName: string | null, metadata: Record<string, unknown>): DetailAuditEntry => ({ action, actorName, reason: null, metadata, createdAt: at });
  // Dois lotes distintos no mesmo instante, com o mesmo nome de autor: dois grupos, cada um comprovado pelo batchId.
  const batches = buildTimeline([
    event("SESSION_INSTRUCTOR_ADDED", "Marcelo", { instructorUserId: INSTRUCTOR, batchId: "b1" }),
    event("SESSION_INSTRUCTOR_ADDED", "Marcelo", { instructorUserId: ADMIN, batchId: "b2" }),
    event("SESSION_INSTRUCTOR_REMOVED", "Marcelo", { instructorUserId: UID, batchId: "b1" }),
  ], names, {});
  assert.deepEqual(batches.map((group) => [group.relation, group.events.length, group.simultaneous]), [["BATCH", 2, true], ["SINGLE", 1, true]]);
  // Mesmo instante, autores com nomes diferentes e sem batchId: um bloco visual, autor por evento, sem afirmar operação única.
  const mixed = buildTimeline([
    event("SESSION_INSTRUCTOR_ADDED", "Rudah", { instructorUserId: INSTRUCTOR }),
    event("SESSION_INSTRUCTOR_ADDED", "Marcelo", { instructorUserId: ADMIN }),
  ], names, {});
  assert.equal(mixed.length, 1);
  assert.deepEqual([mixed[0].relation, mixed[0].actorName], ["SAME_INSTANT", null]);
  assert.deepEqual(mixed[0].events.map((item) => item.actorName), ["Rudah", "Marcelo"]);
  // Um avulso e um de lote no mesmo instante não se misturam.
  const split = buildTimeline([
    event("SESSION_INSTRUCTOR_ADDED", "Rudah", { instructorUserId: INSTRUCTOR }),
    event("SESSION_INSTRUCTOR_ADDED", "Rudah", { instructorUserId: ADMIN, batchId: "b9" }),
  ], names, {});
  assert.deepEqual(split.map((group) => group.relation), ["SINGLE", "SINGLE"]);
  // A página só diz "mesma operação" para lote, e mostra o autor de cada evento quando diferem.
  const page = source("app/admin/historico/[sessionId]/page.tsx");
  assert.match(page, /group\.relation === "BATCH" \? " · mesma operação em lote"/);
  assert.match(page, /a auditoria não identifica se foram uma única operação/);
  assert.doesNotMatch(page, /sameOperation/);
});

// --- Retorno seguro -----------------------------------------------------------------

test("retorno à listagem: só caminhos do próprio histórico; nada de redirecionamento externo", () => {
  assert.equal(safeHistoryReturnPath("/admin/historico?periodo=tudo&pagina=3"), "/admin/historico?periodo=tudo&pagina=3");
  assert.equal(safeHistoryReturnPath("/admin/historico"), "/admin/historico");
  for (const evil of ["https://evil.example/admin/historico", "//evil.example", "/\\evil.example", "javascript:alert(1)", "/admin/historicox", "/admin/sessoes", "/admin/historico/../sessoes", "/admin/historico?x=<script>", "/admin/historico#x", 42, null, "/admin/historico?" + "a".repeat(1000)]) {
    assert.equal(safeHistoryReturnPath(evil), "/admin/historico", String(evil));
  }
  assert.equal(historyDetailHref(UID, "/admin/historico?pagina=2"), `/admin/historico/${UID}?voltar=%2Fadmin%2Fhistorico%3Fpagina%3D2`);
  assert.equal(historyDetailHref(UID, "https://evil.example"), `/admin/historico/${UID}`);
});

// --- Releitura da listagem, resultado desconhecido e validação depois de mudança -------

test("listagem: sem aritmética local — o editor termina e a página inteira é relida do banco na mesma URL", () => {
  const results = source("components/admin/history/history-results.tsx");
  const editor = source("components/admin/history/instructor-quick-edit.tsx");
  // Nenhuma conta de indicadores, nenhum corte de linhas no navegador.
  assert.doesNotMatch(results, /kpisAfterInstructorEdit|rowStillMatches|setRows|setKpis|summary\.total\s*-/);
  assert.match(results, /window\.location\.reload\(\)/, "releitura por documento, na mesma URL");
  assert.doesNotMatch(results + editor, /useRouter\(|from "next\/navigation"|\brouter\.(refresh|push|replace)\(\)?;/, "nada da navegação do Next (defeito da F2)");
  // Uma consulta do recorte, não uma por linha.
  assert.doesNotMatch(results, /fetch\(/);
  // O editor só avisa quando termina; conflito não toca a listagem.
  assert.doesNotMatch(editor, /onSaved|onRefreshed/);
  const conflictBranch = editor.slice(editor.indexOf("result.status === 409"), editor.indexOf("// Desconhecido"));
  assert.doesNotMatch(conflictBranch, /onSettled|setOpen\(false\)/, "conflito: editor continua aberto e a turma não sai do recorte");
  assert.match(editor, /if \(stale\) onSettled\(null\)/, "fechar depois de descobrir mudança relê a listagem");
  // Página além da última aponta para a última, e o aviso aparece em qualquer estado.
  const page = source("app/admin/historico/page.tsx");
  assert.match(page, /historyHref\(filters, \{ page: pages \}\)/);
  assert.match(page, /\{pages > 1 && !beyondLast \? \(/, "sem 'Página N de M' quando a página pedida não existe mais");
  assert.match(page, /\{canEditInstructors \? <HistoryRefreshNotice \/> : null\}/);
});

test("listagem: bilhete da releitura só vale na mesma URL, por segundos, e nunca carrega nada além de aviso e rolagem", () => {
  const url = "http://localhost/admin/historico?periodo=tudo&sem-instrutor=1&pagina=2";
  const note = (value: Record<string, unknown>) => JSON.stringify({ url, message: "Instrutores salvos.", scrollY: 640, at: 1_000, ...value });
  assert.deepEqual(readHistoryRefresh(note({}), url, 2_000), { url, message: "Instrutores salvos.", scrollY: 640, at: 1_000 });
  assert.equal(readHistoryRefresh(note({}), url.replace("pagina=2", "pagina=3"), 2_000), null, "outra URL");
  assert.equal(readHistoryRefresh(note({}), url, 1_000 + HISTORY_REFRESH_MAX_AGE_MS + 1), null, "velho demais");
  assert.equal(readHistoryRefresh(note({}), url, 500), null, "do futuro");
  assert.equal(readHistoryRefresh("{quebrado", url, 2_000), null);
  assert.equal(readHistoryRefresh(null, url, 2_000), null);
  assert.deepEqual(readHistoryRefresh(note({ message: "x".repeat(401), scrollY: -5 }), url, 2_000), { url, message: null, scrollY: 0, at: 1_000 });
});

test("resultado: só recusa explícita (4xx) diz 'nada gravado'; rede, 5xx, 408 e 2xx sem corpo são desconhecidos", async () => {
  assert.equal(classifyMutationResponse(null, null, "revision").kind, "unknown", "rede caiu");
  for (const status of [500, 502, 503, 504, 408]) assert.equal(classifyMutationResponse(status, { message: "x" }, "revision").kind, "unknown", String(status));
  assert.equal(classifyMutationResponse(200, null, "revision").kind, "unknown", "resposta cortada");
  assert.equal(classifyMutationResponse(200, { ok: true }, "revision").kind, "unknown", "corpo sem o campo esperado");
  assert.deepEqual(classifyMutationResponse(200, { revision: 2, changed: true }, "revision"), { kind: "ok", body: { revision: 2, changed: true } });
  assert.deepEqual(classifyMutationResponse(409, { code: "SESSION_INSTRUCTORS_CHANGED" }, "revision"), { kind: "refused", status: 409, body: { code: "SESSION_INSTRUCTORS_CHANGED" } });
  assert.deepEqual(classifyMutationResponse(403, null, "revision"), { kind: "refused", status: 403, body: {} });
  assert.match(UNKNOWN_RESULT_MESSAGE, /^Não foi possível confirmar o resultado da operação\. Confira o estado atual da turma antes de tentar novamente\.$/);
  // Uma única tentativa, mesmo quando a rede cai — nada de repetição automática.
  let calls = 0;
  const dropped = (async () => { calls += 1; throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
  assert.deepEqual(await sendHistoryMutation("/x", "PUT", {}, "revision", dropped), { kind: "unknown" });
  const cut = (async () => { calls += 1; return new Response("<html>", { status: 504 }); }) as unknown as typeof fetch;
  assert.deepEqual(await sendHistoryMutation("/x", "PUT", {}, "revision", cut), { kind: "unknown" });
  assert.equal(calls, 2);
  // As telas não afirmam mais que nada foi gravado quando a rede falha.
  for (const file of ["instructor-quick-edit.tsx", "outcome-panel.tsx", "notes-panel.tsx"]) {
    const text = source(`components/admin/history/${file}`);
    assert.doesNotMatch(text, /Nada foi (salvo|gravado); tente de novo/, file);
    assert.match(text, /sendHistoryMutation\(/, file);
    assert.match(text, /UNKNOWN_RESULT_MESSAGE/, file);
  }
});

test("validação: depois de uma mudança, só o estado novo do banco vale — números, evidências, status, situação e revisão", () => {
  const base = {
    sessionId: UID, revisions: { instructors: 0, outcome: 0, notes: 0 }, instructors: [], outcome: null, notHeldReason: null, adminNotes: null,
    sessionStatus: "CLOSED", evidence: { movedOutTotal: 0, movedOutAfterEnd: 0, standbyFromSession: 0, reservationsAwaitingReschedule: 0 }, dataChangedSinceValidation: false,
    live: { capacity: 10, confirmedReservations: 2, confirmedParticipants: 4, presentParticipants: 0, registeredAbsences: 0, participantsWithoutInfo: 4, reservationsAbsent: 0, reservationsWithoutInfo: 2, fingerprint: "f1" },
  } as const;
  const before = outcomeViewFromState(base as never);
  // Só números mudaram: continua na conferência, com a mesma escolha.
  const dataChanged = outcomeAfterChange(before, { ...base, live: { ...base.live, presentParticipants: 3, participantsWithoutInfo: 1, reservationsWithoutInfo: 1, fingerprint: "f2" } } as never, "HELD");
  assert.deepEqual([dataChanged.step, dataChanged.chosen, dataChanged.outcomeChanged, dataChanged.view.live.fingerprint], ["confirm", "HELD", false, "f2"]);
  // Avisos saem do estado novo: o antigo dizia "realizada sem presença", o novo não.
  const session = { ...SESSION, sessionStatus: "CLOSED" };
  assert.ok(outcomeWarnings({ live: before.live, evidence: before.evidence, session } as never, "HELD").includes("HELD_WITHOUT_POSITIVE_PRESENCE"));
  assert.ok(!outcomeWarnings({ live: dataChanged.view.live, evidence: dataChanged.view.evidence, session } as never, "HELD").includes("HELD_WITHOUT_POSITIVE_PRESENCE"));
  // Evidências novas também entram.
  const moved = outcomeAfterChange(before, { ...base, evidence: { ...base.evidence, movedOutAfterEnd: 1 }, live: { ...base.live, fingerprint: "f3" } } as never, "HELD");
  assert.ok(outcomeWarnings({ live: moved.view.live, evidence: moved.view.evidence, session } as never, "HELD").includes("RESERVATIONS_LEFT_THIS_SESSION"));
  // Outra pessoa validou: volta à escolha, com a situação e a revisão novas.
  const outcomeChanged = outcomeAfterChange(before, { ...base, outcome: "NOT_HELD", notHeldReason: "WEATHER", revisions: { ...base.revisions, outcome: 1 } } as never, "HELD");
  assert.deepEqual([outcomeChanged.step, outcomeChanged.chosen, outcomeChanged.outcomeChanged, outcomeChanged.view.outcome, outcomeChanged.view.revision], ["choose", "HELD", true, "NOT_HELD", 1]);
  // Turma cancelada no meio: "Realizada" é desfeita.
  const cancelled = outcomeAfterChange(before, { ...base, sessionStatus: "CANCELLED", live: { ...base.live, fingerprint: "f4" } } as never, "HELD");
  assert.deepEqual([cancelled.step, cancelled.chosen, cancelled.view.sessionStatus], ["choose", null, "CANCELLED"]);
  assert.equal(outcomeAfterChange(before, { ...base, sessionStatus: "CANCELLED" } as never, "NOT_HELD").chosen, "NOT_HELD");
  // O painel usa só esse estado (nada de avisos com `detail.evidence` antigo).
  const panel = source("components/admin/history/outcome-panel.tsx");
  assert.match(panel, /evidence: view\.evidence/);
  assert.doesNotMatch(panel, /outcomeWarnings\([^;]*detail\.evidence/, "avisos nunca com as evidências lidas antes");
  assert.match(panel, /outcomeAfterChange\(view, state, outcome\)/);
  assert.match(panel, /setConfirmed\(false\)/);
});

test("edição: o que muda (vinculados, removidos, papel) é calculado antes de salvar; motivo só com remoção", () => {
  const current = [{ userId: ADMIN, displayName: "A", isActive: true, role: null }, { userId: INSTRUCTOR, displayName: "I", isActive: false, role: "LEAD" as const }];
  assert.deepEqual(instructorChanges(current, [{ userId: ADMIN, role: null }, { userId: INSTRUCTOR, role: "LEAD" }]), { added: [], removed: [], roleChanged: [] });
  assert.deepEqual(instructorChanges(current, [{ userId: ADMIN, role: "ASSISTANT" }, { userId: INSTRUCTOR, role: "LEAD" }, { userId: UID, role: null }]), { added: [UID], removed: [], roleChanged: [ADMIN] });
  assert.deepEqual(instructorChanges(current, [{ userId: INSTRUCTOR, role: "LEAD" }]), { added: [], removed: [ADMIN], roleChanged: [] });
});

// --- Banco (PGlite): RPCs reais da F1 pelas funções das rotas ---------------------------

const db = await fullDatabase();
const fx = await rescheduleFixtures(async (sql, params = []) => (await db.query(sql, params)).rows as Row[]);
const { rows, one, call } = fx;
const pglite = createPgliteAdmin(db);
// Como o supabase-js: argumentos JSON viajam como JSON.
const rpc: HistoryRpc = (name, args) => pglite.client.rpc(name, Object.fromEntries(Object.entries(args).map(([key, value]) => [key, Array.isArray(value) ? JSON.stringify(value) : value])));

await rows(
  `insert into auth.users (id, email) values ($1::uuid, 'op3@teste.local'), ($2::uuid, 'i2@teste.local'), ($3::uuid, 'adm-off@teste.local'), ($4::uuid, 'later@teste.local') on conflict do nothing`,
  [OPERATOR, SECOND_INSTRUCTOR, INACTIVE_ADMIN, LATER_DISABLED],
);
await rows(
  `insert into public.admin_users (user_id, display_name, role, is_active) values
     ($1::uuid, 'Olga Operadora', 'OPERATOR', true), ($2::uuid, 'Bruno Segundo', 'INSTRUCTOR', true),
     ($3::uuid, 'Admin Desligado', 'ADMIN', false), ($4::uuid, 'Lia Desativada Depois', 'INSTRUCTOR', true)
   on conflict do nothing`,
  [OPERATOR, SECOND_INSTRUCTOR, INACTIVE_ADMIN, LATER_DISABLED],
);

const deps = (userId: string, role: string, env: Record<string, string> = ON): HistoryHandlerDeps => ({ rpc, actor: { userId, role }, env });
const asAdmin = deps(ADMIN, "ADMIN");

const experienceId = (await one(
  `insert into public.experiences
   select (jsonb_populate_record(null::public.experiences,
     to_jsonb(e) || jsonb_build_object('id', gen_random_uuid(), 'slug', 'historico-f3-teste', 'title', 'Remada Fictícia F3'))).*
   from public.experiences e where e.slug = 'imersao-paranoa'
   returning id`,
)).id as string;

async function endedSession(quantities: number[], startsAt = "now() - interval '2 days'") {
  const session = await fx.makeSession(experienceId, { price: fx.uniquePrice(), capacity: 20 });
  const bookings = [];
  for (const quantity of quantities) bookings.push(await fx.reserve(session, quantity));
  await rows(`update public.sessions set starts_at = ${startsAt} where id = $1::uuid`, [session]);
  return { session, bookings };
}

const checkin = (reservation: string, count: number, session: string) =>
  call(`public.admin_register_checkin($1::uuid, $2::uuid, $3, 'MANUAL', $4::uuid, true)`, [ADMIN, reservation, count, session]);
const counts = async (session: string) => (await one(
  `select (select count(*)::int from public.session_instructors where session_id = $1::uuid) as links,
          (select count(*)::int from public.session_operational_snapshots where session_id = $1::uuid) as snapshots,
          (select count(*)::int from public.admin_audit_log where entity_id = $1::uuid and action like 'SESSION_%' and action <> 'SESSION_CREATED') as audit`,
  [session],
)) as { links: number; snapshots: number; audit: number };

test("banco: elegíveis vêm do banco (ADMIN e INSTRUCTOR ativos); OPERATOR e flags desligadas não chegam à RPC", async () => {
  const result = await handleEligibleInstructors(asAdmin);
  assert.equal(result.status, 200);
  const list = result.body.instructors as { userId: string; staffRole: string }[];
  const ids = list.map((item) => item.userId);
  assert.ok(ids.includes(INSTRUCTOR) && ids.includes(SECOND_INSTRUCTOR) && ids.includes(ADMIN));
  assert.ok(!ids.includes(OPERATOR) && !ids.includes(INACTIVE_ADMIN));
  assert.deepEqual(Object.keys(list[0]).sort(), ["displayName", "staffRole", "userId"], "sem e-mail");
  const before = pglite.calls.rpc.length;
  assert.equal((await handleEligibleInstructors(deps(OPERATOR, "OPERATOR"))).status, 403);
  assert.equal((await handleEligibleInstructors(deps(ADMIN, "ADMIN", {}))).status, 404);
  assert.equal(pglite.calls.rpc.length, before, "porta fecha antes do banco");
});

test("banco: identidade falsificada — papel ADMIN alegado por quem não é ADMIN ativo é recusado pelo banco", async () => {
  const { session } = await endedSession([1]);
  for (const userId of [OPERATOR, INSTRUCTOR, INACTIVE_ADMIN, "c0000000-0000-4000-8000-00000000dead"]) {
    const forged = deps(userId, "ADMIN");
    const result = await handleInstructorsSet(forged, session, { expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] });
    assert.equal(result.status, 403, userId);
    assert.equal((await handleNotesUpdate(forged, session, { expectedRevision: 0, notes: "x" })).status, 403);
    assert.equal((await handleEligibleInstructors(forged)).status, 403);
  }
  assert.deepEqual(await counts(session), { links: 0, snapshots: 0, audit: 0 }, "nada gravado");
});

test("banco: vincular um, vários, trocar papel, remover com motivo; recusa remoção sem motivo; histórico preservado e auditado", async () => {
  const { session } = await endedSession([2]);
  let result = await handleInstructorsSet(asAdmin, session, { expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] });
  assert.deepEqual([result.status, result.body], [200, { revision: 1, changed: true }]);
  result = await handleInstructorsSet(asAdmin, session, { expectedRevision: 1, instructors: [{ userId: INSTRUCTOR, role: "LEAD" }, { userId: SECOND_INSTRUCTOR }, { userId: ADMIN, role: "ASSISTANT" }] });
  assert.deepEqual(result.body, { revision: 2, changed: true });
  // Mesma lista: nada muda, nem a revisão.
  result = await handleInstructorsSet(asAdmin, session, { expectedRevision: 2, instructors: [{ userId: INSTRUCTOR, role: "LEAD" }, { userId: SECOND_INSTRUCTOR }, { userId: ADMIN, role: "ASSISTANT" }] });
  assert.deepEqual(result.body, { revision: 2, changed: false });
  // Remover sem motivo: recusado, nada muda.
  result = await handleInstructorsSet(asAdmin, session, { expectedRevision: 2, instructors: [{ userId: INSTRUCTOR, role: "LEAD" }] });
  assert.equal(result.status, 422);
  assert.equal(result.body.code, "REMOVAL_REASON_REQUIRED");
  // Com motivo: remoção lógica.
  result = await handleInstructorsSet(asAdmin, session, { expectedRevision: 2, instructors: [{ userId: INSTRUCTOR, role: "LEAD" }], reason: "Escala trocada no dia" });
  assert.deepEqual(result.body, { revision: 3, changed: true });
  const detail = await fetchSessionHistoryDetail(rpc, ADMIN, session);
  assert.equal(detail.instructors.length, 3, "vínculos removidos continuam no histórico");
  const removedLinks = detail.instructors.filter((link) => link.removedAt);
  assert.deepEqual(removedLinks.map((link) => link.userId).sort(), [ADMIN, SECOND_INSTRUCTOR].sort());
  assert.ok(removedLinks.every((link) => link.removalReason === "Escala trocada no dia" && link.removedByName));
  // Duplicado nunca chega ao banco.
  assert.equal((await handleInstructorsSet(asAdmin, session, { expectedRevision: 3, instructors: [{ userId: INSTRUCTOR }, { userId: INSTRUCTOR }] })).status, 400);
  assert.equal((await one(`select count(*)::int as n from public.session_instructors where session_id = $1::uuid and removed_at is null`, [session])).n, 1);
  const audit = (await rows(`select action from public.admin_audit_log where entity_id = $1::uuid and action like 'SESSION_INSTRUCTOR%' order by action`, [session])).map((r) => r.action);
  assert.deepEqual(audit, ["SESSION_INSTRUCTOR_ADDED", "SESSION_INSTRUCTOR_ADDED", "SESSION_INSTRUCTOR_ADDED", "SESSION_INSTRUCTOR_REMOVED", "SESSION_INSTRUCTOR_REMOVED", "SESSION_INSTRUCTOR_ROLE_CHANGED"], "cada mudança auditada");
  // A listagem mostra a revisão (para a edição rápida) e o nome atual.
  const page = await fetchSessionHistoryPage(rpc, ADMIN, { filters: { scope: "ALL", experienceId }, limit: 100, offset: 0 });
  const listed = page.rows.find((item) => item.sessionId === session)!;
  assert.equal(listed.instructorsRevision, 3);
  assert.deepEqual(listed.instructors.map((item) => [item.userId, item.role]), [[INSTRUCTOR, "LEAD"]]);
});

test("banco: instrutor desativado depois continua vinculado e não impede editar os demais; novo vínculo exige conta ativa", async () => {
  const { session } = await endedSession([1]);
  await handleInstructorsSet(asAdmin, session, { expectedRevision: 0, instructors: [{ userId: LATER_DISABLED }] });
  await rows(`update public.admin_users set is_active = false where user_id = $1::uuid`, [LATER_DISABLED]);
  const state = (await handleWriteState(asAdmin, session)).body.state as { instructors: { userId: string; isActive: boolean }[]; revisions: { instructors: number } };
  assert.deepEqual(state.instructors.map((item) => [item.userId, item.isActive]), [[LATER_DISABLED, false]]);
  // Mantém a desativada e acrescenta outra pessoa.
  const result = await handleInstructorsSet(asAdmin, session, { expectedRevision: state.revisions.instructors, instructors: [{ userId: LATER_DISABLED, role: "ASSISTANT" }, { userId: SECOND_INSTRUCTOR }] });
  assert.deepEqual(result.body, { revision: 2, changed: true });
  // A desativada não está entre os elegíveis (o filtro de elegíveis não substitui o vínculo preservado).
  const eligible = (await handleEligibleInstructors(asAdmin)).body.instructors as { userId: string }[];
  assert.ok(!eligible.some((item) => item.userId === LATER_DISABLED));
  // Vincular uma conta desativada do zero é recusado.
  const other = await endedSession([1]);
  const refused = await handleInstructorsSet(asAdmin, other.session, { expectedRevision: 0, instructors: [{ userId: LATER_DISABLED }] });
  assert.equal(refused.body.code, "INSTRUCTOR_NOT_ELIGIBLE");
  await rows(`update public.admin_users set is_active = true where user_id = $1::uuid`, [LATER_DISABLED]);
});

test("banco: conflito de revisão não sobrescreve — devolve 409 com o estado atual (sem dado de cliente) para revisar", async () => {
  const { session } = await endedSession([3]);
  await handleInstructorsSet(asAdmin, session, { expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] });
  // Outro admin, com a revisão antiga, tenta pôr outra pessoa.
  const stale = await handleInstructorsSet(asAdmin, session, { expectedRevision: 0, instructors: [{ userId: SECOND_INSTRUCTOR }] });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "SESSION_INSTRUCTORS_CHANGED");
  const state = stale.body.state as { revisions: { instructors: number }; instructors: { userId: string }[] };
  assert.equal(state.revisions.instructors, 1);
  assert.deepEqual(state.instructors.map((item) => item.userId), [INSTRUCTOR]);
  assert.doesNotMatch(JSON.stringify(stale.body), /Cliente|holder|phone|\+55|@/, "estado sem dado de cliente");
  // Revendo e tentando de novo com a revisão nova: grava.
  assert.equal((await handleInstructorsSet(asAdmin, session, { expectedRevision: 1, instructors: [{ userId: INSTRUCTOR }, { userId: SECOND_INSTRUCTOR }] })).status, 200);
});

test("banco: elegibilidade por papel — ADMIN e INSTRUCTOR ativos recebem vínculo; OPERATOR e desativados não; vínculo antigo sobrevive a desativação e troca de papel", async () => {
  const PEOPLE = {
    ADMIN_ON: "c0000000-0000-4000-8000-0000000000e1",
    INSTRUCTOR_ON: "c0000000-0000-4000-8000-0000000000e2",
    OPERATOR_ON: "c0000000-0000-4000-8000-0000000000e3",
    ADMIN_OFF: "c0000000-0000-4000-8000-0000000000e4",
    INSTRUCTOR_OFF: "c0000000-0000-4000-8000-0000000000e5",
    OPERATOR_OFF: "c0000000-0000-4000-8000-0000000000e6",
  };
  const roles: [string, string, boolean][] = [
    [PEOPLE.ADMIN_ON, "ADMIN", true], [PEOPLE.INSTRUCTOR_ON, "INSTRUCTOR", true], [PEOPLE.OPERATOR_ON, "OPERATOR", true],
    [PEOPLE.ADMIN_OFF, "ADMIN", false], [PEOPLE.INSTRUCTOR_OFF, "INSTRUCTOR", false], [PEOPLE.OPERATOR_OFF, "OPERATOR", false],
  ];
  for (const [userId, role, active] of roles) {
    await rows(`insert into auth.users (id, email) values ($1::uuid, $2) on conflict do nothing`, [userId, `${userId.slice(-2)}@papel.teste`]);
    await rows(`insert into public.admin_users (user_id, display_name, role, is_active) values ($1::uuid, $2, $3, $4) on conflict (user_id) do update set role = excluded.role, is_active = excluded.is_active`,
      [userId, `Pessoa ${role} ${active ? "ativa" : "inativa"}`, role, active]);
  }
  // 1. Lista de elegíveis = contrato da F1: `is_active and role in ('ADMIN', 'INSTRUCTOR')`.
  const eligible = (await handleEligibleInstructors(asAdmin)).body.instructors as { userId: string; staffRole: string }[];
  const has = (userId: string) => eligible.some((item) => item.userId === userId);
  assert.deepEqual(Object.fromEntries(Object.entries(PEOPLE).map(([key, userId]) => [key, has(userId)])), {
    ADMIN_ON: true, INSTRUCTOR_ON: true, OPERATOR_ON: false, ADMIN_OFF: false, INSTRUCTOR_OFF: false, OPERATOR_OFF: false,
  });
  assert.ok(eligible.every((item) => item.staffRole === "ADMIN" || item.staffRole === "INSTRUCTOR"), "nunca OPERATOR");
  // 2. Novo vínculo: o banco aceita ADMIN e INSTRUCTOR ativos e recusa os demais, mesmo forçando pelo corpo.
  for (const [key, userId] of Object.entries(PEOPLE)) {
    const { session } = await endedSession([1]);
    const result = await handleInstructorsSet(asAdmin, session, { expectedRevision: 0, instructors: [{ userId }] });
    const expected = key === "ADMIN_ON" || key === "INSTRUCTOR_ON";
    assert.equal(result.status, expected ? 200 : 422, key);
    if (!expected) assert.equal(result.body.code, "INSTRUCTOR_NOT_ELIGIBLE", key);
    assert.equal((await counts(session)).links, expected ? 1 : 0, key);
  }
  // 3. Vínculos antigos sobrevivem: admin vinculado vira OPERATOR, instrutor vinculado é desativado.
  const { session } = await endedSession([1]);
  await handleInstructorsSet(asAdmin, session, { expectedRevision: 0, instructors: [{ userId: PEOPLE.ADMIN_ON, role: "LEAD" }, { userId: PEOPLE.INSTRUCTOR_ON }] });
  await rows(`update public.admin_users set role = 'OPERATOR' where user_id = $1::uuid`, [PEOPLE.ADMIN_ON]);
  await rows(`update public.admin_users set is_active = false where user_id = $1::uuid`, [PEOPLE.INSTRUCTOR_ON]);
  let state = (await handleWriteState(asAdmin, session)).body.state as { instructors: { userId: string; isActive: boolean }[]; revisions: { instructors: number } };
  assert.deepEqual(state.instructors.map((item) => item.userId).sort(), [PEOPLE.ADMIN_ON, PEOPLE.INSTRUCTOR_ON].sort(), "nenhum vínculo some sozinho");
  // Mantê-los e mudar só o papel de um continua possível; nada é removido por causa do papel novo.
  const kept = await handleInstructorsSet(asAdmin, session, { expectedRevision: state.revisions.instructors, instructors: [{ userId: PEOPLE.ADMIN_ON, role: "ASSISTANT" }, { userId: PEOPLE.INSTRUCTOR_ON }] });
  assert.equal(kept.status, 200);
  state = (await handleWriteState(asAdmin, session)).body.state as typeof state;
  assert.equal(state.instructors.length, 2);
  // Removidos, não podem voltar (novo vínculo exige elegibilidade).
  await handleInstructorsSet(asAdmin, session, { expectedRevision: state.revisions.instructors, instructors: [], reason: "Escala refeita" });
  state = (await handleWriteState(asAdmin, session)).body.state as typeof state;
  const back = await handleInstructorsSet(asAdmin, session, { expectedRevision: state.revisions.instructors, instructors: [{ userId: PEOPLE.ADMIN_ON }] });
  assert.equal(back.body.code, "INSTRUCTOR_NOT_ELIGIBLE");
  // 4. Só ADMIN ativo edita: OPERATOR, INSTRUCTOR e ADMIN desativado são recusados no servidor e no banco.
  for (const [userId, role] of [[PEOPLE.OPERATOR_ON, "OPERATOR"], [PEOPLE.INSTRUCTOR_OFF, "INSTRUCTOR"], [PEOPLE.ADMIN_OFF, "ADMIN"]] as const) {
    const result = await handleInstructorsSet(deps(userId, role), session, { expectedRevision: state.revisions.instructors, instructors: [] });
    assert.equal(result.status, 403, `${role} ${userId}`);
  }
  const direct = await rpc("admin_session_instructors_set", { p_actor_id: PEOPLE.OPERATOR_ON, p_session_id: session, p_expected_revision: state.revisions.instructors, p_instructors: [], p_reason: null });
  assert.match(String(direct.error?.message), /ADMIN_FORBIDDEN/);
  await rows(`update public.admin_users set is_active = false where user_id = any($1::uuid[])`, [[PEOPLE.ADMIN_ON]]);
});

test("banco: dois administradores, filtro 'sem instrutor' — conflito devolve o estado atual, o rascunho decide e só depois a turma sai do recorte", async () => {
  const OTHER_ADMIN = "c0000000-0000-4000-8000-0000000000e9";
  await rows(`insert into auth.users (id, email) values ($1::uuid, 'adm2@teste.local') on conflict do nothing`, [OTHER_ADMIN]);
  await rows(`insert into public.admin_users (user_id, display_name, role, is_active) values ($1::uuid, 'Segunda Admin', 'ADMIN', true) on conflict do nothing`, [OTHER_ADMIN]);
  const asOther = deps(OTHER_ADMIN, "ADMIN");
  const { session } = await endedSession([2]);
  const page = (filters: Record<string, unknown>) => fetchSessionHistoryPage(rpc, ADMIN, { filters: { scope: "ALL", experienceId, ...filters }, limit: 100, offset: 0 });
  // 1. Os dois abrem a turma sem instrutor (revisão 0, vinda da listagem).
  const opened = (await page({ withoutInstructor: true })).rows.find((item) => item.sessionId === session)!;
  assert.equal(opened.instructorsRevision, 0);
  // 2–3. A segunda escolhe outra responsável e salva primeiro.
  assert.equal((await handleInstructorsSet(asOther, session, { expectedRevision: 0, instructors: [{ userId: SECOND_INSTRUCTOR, role: "LEAD" }] })).status, 200);
  // 4–5. A primeira salva com a revisão antiga: conflito, nada sobrescrito.
  const stale = await handleInstructorsSet(asAdmin, session, { expectedRevision: 0, instructors: [{ userId: INSTRUCTOR, role: "LEAD" }] });
  assert.equal(stale.status, 409);
  const state = stale.body.state as { revisions: { instructors: number }; instructors: { userId: string; role: string | null }[] };
  // 6. Estado atual para a tela: quem a outra pessoa vinculou, com a revisão nova.
  assert.deepEqual(state.instructors.map((item) => [item.userId, item.role]), [[SECOND_INSTRUCTOR, "LEAD"]]);
  assert.equal(state.revisions.instructors, 1);
  const linked = await one(`select array_agg(instructor_user_id::text) as ids from public.session_instructors where session_id = $1::uuid and removed_at is null`, [session]);
  assert.deepEqual(linked.ids, [SECOND_INSTRUCTOR], "a atribuição da outra pessoa ficou intacta");
  // Manter o próprio rascunho por cima da escolha da outra pessoa é uma remoção: exige motivo explícito.
  const silent = await handleInstructorsSet(asAdmin, session, { expectedRevision: state.revisions.instructors, instructors: [{ userId: INSTRUCTOR, role: "LEAD" }] });
  assert.equal(silent.body.code, "REMOVAL_REASON_REQUIRED");
  // A nova decisão explícita grava com a revisão nova.
  const decided = await handleInstructorsSet(asAdmin, session, { expectedRevision: state.revisions.instructors, instructors: [{ userId: INSTRUCTOR, role: "LEAD" }, { userId: SECOND_INSTRUCTOR }] });
  assert.deepEqual(decided.body, { revision: 2, changed: true });
  // Só agora a releitura do banco tira a turma do recorte "sem instrutor".
  assert.ok(!(await page({ withoutInstructor: true })).rows.some((item) => item.sessionId === session));
  // Mesmo cenário filtrando por instrutor: a remoção feita por outra pessoa tira a turma do recorte de quem saiu.
  const byInstructor = async () => (await page({ instructorId: SECOND_INSTRUCTOR })).rows.some((item) => item.sessionId === session);
  assert.equal(await byInstructor(), true);
  assert.equal((await handleInstructorsSet(asOther, session, { expectedRevision: 2, instructors: [{ userId: INSTRUCTOR, role: "LEAD" }], reason: "Bruno cobriu outra turma" })).status, 200);
  const late = await handleInstructorsSet(asAdmin, session, { expectedRevision: 2, instructors: [{ userId: INSTRUCTOR, role: "LEAD" }, { userId: SECOND_INSTRUCTOR, role: "ASSISTANT" }] });
  assert.equal(late.status, 409);
  assert.deepEqual((late.body.state as typeof state).instructors.map((item) => item.userId), [INSTRUCTOR]);
  assert.equal(await byInstructor(), false, "o recorte por instrutor reflete o banco");
});

test("banco: paginação autoritativa — editar turmas em sequência no filtro 'sem instrutor' relê total, páginas, linhas e indicadores do banco", async () => {
  // Experiência só deste teste, com 5 turmas encerradas sem instrutor.
  const isolated = (await one(
    `insert into public.experiences
     select (jsonb_populate_record(null::public.experiences,
       to_jsonb(e) || jsonb_build_object('id', gen_random_uuid(), 'slug', 'historico-f3-paginacao', 'title', 'Remada Paginação F3'))).*
     from public.experiences e where e.slug = 'imersao-paranoa'
     returning id`,
  )).id as string;
  const sessions: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const session = await fx.makeSession(isolated, { price: fx.uniquePrice(), capacity: 10 });
    await fx.reserve(session, 1 + (i % 2));
    await rows(`update public.sessions set starts_at = now() - make_interval(days => $2) where id = $1::uuid`, [session, 3 + i]);
    sessions.push(session);
  }
  const PAGE = 2;
  const read = (pageNumber: number) => fetchSessionHistoryPage(rpc, ADMIN, { filters: { scope: "ALL", experienceId: isolated, withoutInstructor: true }, limit: PAGE, offset: (pageNumber - 1) * PAGE });
  const pagesOf = (total: number) => Math.max(1, Math.ceil(total / PAGE));
  const link = async (session: string) => {
    const state = (await handleWriteState(asAdmin, session)).body.state as { revisions: { instructors: number } };
    assert.equal((await handleInstructorsSet(asAdmin, session, { expectedRevision: state.revisions.instructors, instructors: [{ userId: INSTRUCTOR }] })).status, 200);
  };
  const consistent = (page: Awaited<ReturnType<typeof read>>) => {
    assert.equal(page.kpis.sessions, page.total, "indicadores e total do mesmo recorte");
    assert.equal(page.kpis.withoutInstructor, page.total, "todas sem instrutor");
    for (const value of [page.kpis.confirmedParticipants, page.kpis.capacity, page.kpis.withoutInstructor]) assert.ok(value >= 0, "nunca negativo");
  };
  let first = await read(1);
  assert.deepEqual([first.total, pagesOf(first.total), first.rows.length], [5, 3, 2]);
  consistent(first);
  // Edita em sequência as duas turmas da página 1: a página não fica vazia — as seguintes sobem.
  for (const row of [...first.rows]) await link(row.sessionId);
  first = await read(1);
  assert.deepEqual([first.total, pagesOf(first.total), first.rows.length], [3, 2, 2]);
  consistent(first);
  assert.equal(first.kpis.confirmedParticipants, first.rows.reduce((sum, row) => sum + row.live.confirmedParticipants, 0) + (await read(2)).rows.reduce((sum, row) => sum + row.live.confirmedParticipants, 0), "soma exata, sem desconto duplicado");
  // Última turma da última página: a página 2 deixa de existir e o total de páginas cai.
  const lastPage = await read(2);
  assert.equal(lastPage.rows.length, 1);
  await link(lastPage.rows[0].sessionId);
  const beyond = await read(2);
  assert.deepEqual([beyond.total, pagesOf(beyond.total), beyond.rows.length], [2, 1, 0], "página além da última: o servidor mostra 'Ir para a última página'");
  consistent(beyond);
  // Esvazia o recorte: total zero, nada negativo.
  for (const row of (await read(1)).rows) await link(row.sessionId);
  const empty = await read(1);
  assert.deepEqual([empty.total, empty.rows.length, empty.kpis.withoutInstructor, empty.kpis.confirmedParticipants], [0, 0, 0, 0]);
  // Sem o filtro, as 5 continuam lá — nenhuma turma sumiu do histórico.
  const all = await fetchSessionHistoryPage(rpc, ADMIN, { filters: { scope: "ALL", experienceId: isolated }, limit: 10, offset: 0 });
  assert.deepEqual([all.total, all.kpis.withoutInstructor], [5, 0]);
  assert.deepEqual(all.rows.map((row) => row.sessionId).sort(), [...sessions].sort());
});

test("banco: resposta perdida depois do commit — repetir com a revisão/impressão antigas é conflito; nada duplicado em vínculos, fotografias ou observações", async () => {
  const { session, bookings } = await endedSession([2]);
  await checkin(bookings[0].id, 2, session);
  // Instrutores: a gravação é confirmada, mas a resposta "se perde" (o navegador só vê falha de rede).
  assert.equal((await handleInstructorsSet(asAdmin, session, { expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] })).status, 200);
  const afterFirst = await counts(session);
  // A tela consulta o estado: revisão nova, lista igual ao rascunho → "o estado atual já corresponde à sua escolha".
  const state = (await handleWriteState(asAdmin, session)).body.state as { revisions: { instructors: number; outcome: number; notes: number }; instructors: { userId: string }[]; live: { fingerprint: string } };
  assert.deepEqual([state.revisions.instructors, state.instructors.map((item) => item.userId)], [1, [INSTRUCTOR]]);
  // Se a pessoa repetir manualmente com a revisão antiga: conflito, nenhum vínculo a mais.
  assert.equal((await handleInstructorsSet(asAdmin, session, { expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] })).status, 409);
  // Com a revisão nova e a mesma lista: nada muda.
  assert.deepEqual((await handleInstructorsSet(asAdmin, session, { expectedRevision: 1, instructors: [{ userId: INSTRUCTOR }] })).body, { revision: 1, changed: false });
  assert.deepEqual(await counts(session), afterFirst);
  // Validação: confirmada, resposta perdida, repetição idêntica é recusada — uma fotografia só.
  const body = { outcome: "HELD", notHeldReason: null, expectedRevision: state.revisions.outcome, expectedFingerprint: state.live.fingerprint, revisionReason: null };
  assert.equal((await handleOutcomeRecord(asAdmin, session, body)).status, 200);
  const repeat = await handleOutcomeRecord(asAdmin, session, body);
  assert.equal(repeat.status, 409);
  assert.equal(repeat.body.code, "SESSION_OUTCOME_CHANGED");
  assert.equal((repeat.body.state as { outcome: string; revisions: { outcome: number } }).outcome, "HELD", "o estado atual mostra a validação que entrou");
  assert.equal((await counts(session)).snapshots, 1);
  // Observações: idem.
  assert.equal((await handleNotesUpdate(asAdmin, session, { expectedRevision: 0, notes: "Mar calmo." })).status, 200);
  assert.equal((await handleNotesUpdate(asAdmin, session, { expectedRevision: 0, notes: "Mar calmo." })).status, 409);
  assert.equal((await one(`select count(*)::int as n from public.admin_audit_log where entity_id = $1::uuid and action = 'SESSION_NOTES_UPDATED'`, [session])).n, 1);
});

test("banco: requisição perdida antes do commit — o estado consultado não mudou e a mesma ação, repetida pela pessoa, grava uma vez só", async () => {
  const { session } = await endedSession([1]);
  // Nada chegou ao banco: o estado consultado continua na revisão 0, sem vínculo.
  const state = (await handleWriteState(asAdmin, session)).body.state as { revisions: { instructors: number; outcome: number }; live: { fingerprint: string } };
  assert.deepEqual([state.revisions.instructors, (await counts(session)).links], [0, 0]);
  assert.equal((await handleInstructorsSet(asAdmin, session, { expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] })).status, 200);
  assert.equal((await counts(session)).links, 1);
  const outcome = { outcome: "NOT_HELD", notHeldReason: "WEATHER", expectedRevision: 0, expectedFingerprint: state.live.fingerprint, revisionReason: null };
  assert.equal((await handleOutcomeRecord(asAdmin, session, outcome)).status, 200);
  assert.equal((await counts(session)).snapshots, 1);
});

test("banco: SESSION_DATA_CHANGED e SESSION_OUTCOME_CHANGED trazem o estado novo inteiro — evidências e status comercial incluídos, sem dado de cliente", async () => {
  const { session, bookings } = await endedSession([2, 1]);
  const state0 = (await handleWriteState(asAdmin, session)).body.state as Record<string, unknown> & { live: { fingerprint: string }; revisions: { outcome: number } };
  assert.deepEqual(Object.keys(state0).sort(), ["adminNotes", "dataChangedSinceValidation", "evidence", "instructors", "live", "notHeldReason", "outcome", "revisions", "sessionId", "sessionStatus"]);
  await checkin(bookings[0].id, 2, session);
  const changed = await handleOutcomeRecord(asAdmin, session, { outcome: "HELD", notHeldReason: null, expectedRevision: 0, expectedFingerprint: state0.live.fingerprint, revisionReason: null });
  assert.equal(changed.body.code, "SESSION_DATA_CHANGED");
  const fresh = changed.body.state as typeof state0 & { live: { presentParticipants: number }; evidence: Record<string, number>; sessionStatus: string };
  assert.equal(fresh.live.presentParticipants, 2);
  assert.notEqual(fresh.live.fingerprint, state0.live.fingerprint);
  assert.equal(typeof fresh.sessionStatus, "string");
  assert.deepEqual(Object.keys(fresh.evidence).sort(), ["movedOutAfterEnd", "movedOutTotal", "reservationsAwaitingReschedule", "standbyFromSession"]);
  // Na tela: continua na conferência, com os números novos e sem o aviso antigo de "sem presença".
  const view = outcomeAfterChange(outcomeViewFromState(state0 as never), fresh as never, "HELD");
  assert.deepEqual([view.step, view.view.live.presentParticipants], ["confirm", 2]);
  // Outra pessoa valida primeiro: OUTCOME_CHANGED traz situação e revisão novas; a tela volta à escolha.
  assert.equal((await handleOutcomeRecord(asAdmin, session, { outcome: "HELD", notHeldReason: null, expectedRevision: 0, expectedFingerprint: fresh.live.fingerprint, revisionReason: null })).status, 200);
  const raced = await handleOutcomeRecord(asAdmin, session, { outcome: "NOT_HELD", notHeldReason: "WEATHER", expectedRevision: 0, expectedFingerprint: fresh.live.fingerprint, revisionReason: null });
  assert.equal(raced.body.code, "SESSION_OUTCOME_CHANGED");
  const after = outcomeAfterChange(view.view, raced.body.state as never, "NOT_HELD");
  assert.deepEqual([after.step, after.view.outcome, after.view.revision, after.outcomeChanged], ["choose", "HELD", 1, true]);
  assert.doesNotMatch(JSON.stringify(raced.body), /holder|phone|\+55|@/, "estado sem dado de cliente");
});

test("banco: OPERATOR lê o detalhe com nome e telefone completos, mas nenhuma escrita do histórico passa — nem pela rota, nem direto no banco", async () => {
  const { session } = await endedSession([2]);
  const detail = await fetchSessionHistoryDetail(rpc, OPERATOR, session);
  assert.ok(detail.participants.length > 0);
  assert.ok(detail.participants.every((item) => item.holderName && item.holderPhone && !/\*/.test(item.holderPhone)), "telefone completo, sem máscara");
  const asOperator = deps(OPERATOR, "OPERATOR");
  const before = await counts(session);
  assert.equal((await handleInstructorsSet(asOperator, session, { expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] })).status, 403);
  assert.equal((await handleOutcomeRecord(asOperator, session, { outcome: "HELD", notHeldReason: null, expectedRevision: 0, expectedFingerprint: detail.live.fingerprint, revisionReason: null })).status, 403);
  assert.equal((await handleNotesUpdate(asOperator, session, { expectedRevision: 0, notes: "x" })).status, 403);
  assert.equal((await handleWriteState(asOperator, session)).status, 403);
  assert.equal((await handleEligibleInstructors(asOperator)).status, 403);
  for (const [name, args] of [
    ["admin_session_instructors_set", { p_actor_id: OPERATOR, p_session_id: session, p_expected_revision: 0, p_instructors: [], p_reason: null }],
    ["admin_session_notes_update", { p_actor_id: OPERATOR, p_session_id: session, p_expected_revision: 0, p_notes: "x" }],
    ["admin_session_outcome_record", { p_actor_id: OPERATOR, p_session_id: session, p_outcome: "HELD", p_not_held_reason: null, p_expected_revision: 0, p_expected_fingerprint: detail.live.fingerprint, p_revision_reason: null }],
  ] as const) {
    const result = await rpc(name, args as never);
    assert.match(String(result.error?.message), /ADMIN_FORBIDDEN/, name);
  }
  assert.deepEqual(await counts(session), before);
});

test("banco: detalhe traz titular com telefone completo, acompanhantes só contados e presença sem converter falta de registro", async () => {
  const { session, bookings } = await endedSession([4, 4, 4, 1]);
  await checkin(bookings[0].id, 4, session);
  await checkin(bookings[1].id, 2, session);
  await checkin(bookings[2].id, 0, session);
  const detail = await fetchSessionHistoryDetail(rpc, OPERATOR, session); // OPERATOR lê
  assert.equal(detail.participants.length, 4);
  const byId = new Map(detail.participants.map((p) => [p.reservationId, p]));
  assert.deepEqual(bookings.map((b) => presenceLabel(byId.get(b.id)!)), ["4/4", "2/4", "0/4", "Sem registro"]);
  assert.deepEqual(bookings.map((b) => byId.get(b.id)!.presence), ["FULL", "PARTIAL", "ABSENT", "NO_INFO"]);
  for (const booking of bookings) {
    const p = byId.get(booking.id)!;
    assert.equal(p.holderName, booking.name);
    const phone = parseContactPhone(p.holderPhone);
    assert.ok(phone.valid, "telefone gravado é válido");
    assert.match(phone.e164, /^\+55619\d{8}$/);
    assert.equal(p.companionsWithoutData, booking.quantity - 1, "acompanhantes só contados");
  }
  assert.deepEqual(detail.live, { ...detail.live, confirmedParticipants: 13, presentParticipants: 6, registeredAbsences: 6, participantsWithoutInfo: 1 });
  const serialized = JSON.stringify(detail);
  assert.doesNotMatch(serialized, /@teste\.local|"cpf"|"email"/, "sem e-mail nem CPF");
  // Um telefone por reserva (o do titular), nunca repetido para acompanhantes.
  assert.equal(detail.participants.filter((p) => p.holderPhone).length, 4);
  // INSTRUCTOR não lê o detalhe.
  await assert.rejects(fetchSessionHistoryDetail(rpc, INSTRUCTOR, session), /ADMIN_FORBIDDEN/);
  await assert.rejects(fetchSessionHistoryDetail(rpc, INACTIVE_ADMIN, session), /ADMIN_FORBIDDEN/);
});

test("banco: validação — antes do fim é recusada; realizada grava fotografia v1 com os números aprovados; retroativa marcada", async () => {
  const future = await fx.makeSession(experienceId, { price: fx.uniquePrice(), capacity: 8 });
  const futureDetail = await fetchSessionHistoryDetail(rpc, ADMIN, future);
  const early = await handleOutcomeRecord(asAdmin, future, { outcome: "HELD", expectedRevision: 0, expectedFingerprint: futureDetail.live.fingerprint });
  assert.equal(early.status, 409);
  assert.equal(early.body.code, "SESSION_NOT_ENDED");

  const { session, bookings } = await endedSession([2, 3]);
  await checkin(bookings[0].id, 2, session);
  const before = await fetchSessionHistoryDetail(rpc, ADMIN, session);
  const result = await handleOutcomeRecord(asAdmin, session, { outcome: "HELD", expectedRevision: before.revisions.outcome, expectedFingerprint: before.live.fingerprint });
  assert.deepEqual([result.status, result.body.version], [200, 1]);
  const after = await fetchSessionHistoryDetail(rpc, ADMIN, session);
  assert.equal(after.record.outcome, "HELD");
  const [snapshot] = after.snapshots;
  assert.equal(snapshot.retroactive, true, "turma de dois dias atrás");
  assert.deepEqual(
    [snapshot.capacityAtValidation, snapshot.confirmedParticipants, snapshot.presentParticipants, snapshot.participantsWithoutInfo, snapshot.fingerprint],
    [before.live.capacity, before.live.confirmedParticipants, before.live.presentParticipants, before.live.participantsWithoutInfo, before.live.fingerprint],
  );
  assert.equal(snapshot.capacityAtCreation, null, "capacidade original só com registro de criação");
  // Divergência: presença muda depois da validação.
  await checkin(bookings[1].id, 1, session);
  const diverged = await fetchSessionHistoryDetail(rpc, ADMIN, session);
  assert.equal(diverged.dataChangedSinceValidation, true);
  assert.equal(diverged.snapshots[0].presentParticipants, 2, "a fotografia não muda");
  assert.equal(diverged.live.presentParticipants, 3);
  assert.equal(diverged.snapshots[0].items?.find((item) => item.reservationId === bookings[1].id)?.changedSinceValidation, true);
});

test("banco: não realizada exige motivo; revisão exige motivo, cria v2 e preserva v1; nunca apaga fotografia", async () => {
  const { session } = await endedSession([]);
  let detail = await fetchSessionHistoryDetail(rpc, ADMIN, session);
  const fp = detail.live.fingerprint;
  assert.equal((await handleOutcomeRecord(asAdmin, session, { outcome: "NOT_HELD", expectedRevision: 0, expectedFingerprint: fp })).status, 400);
  // Primeira validação não aceita motivo de revisão.
  const unexpected = await handleOutcomeRecord(asAdmin, session, { outcome: "NOT_HELD", notHeldReason: "WEATHER", expectedRevision: 0, expectedFingerprint: fp, revisionReason: "sem sentido" });
  assert.equal(unexpected.body.code, "REVISION_REASON_NOT_EXPECTED");
  assert.equal((await handleOutcomeRecord(asAdmin, session, { outcome: "NOT_HELD", notHeldReason: "WEATHER", expectedRevision: 0, expectedFingerprint: fp })).status, 200);
  // Revisão sem motivo: recusada.
  const noReason = await handleOutcomeRecord(asAdmin, session, { outcome: "NOT_HELD", notHeldReason: "NO_PARTICIPANTS", expectedRevision: 1, expectedFingerprint: fp });
  assert.equal(noReason.body.code, "REVISION_REASON_REQUIRED");
  const revised = await handleOutcomeRecord(asAdmin, session, { outcome: "NOT_HELD", notHeldReason: "NO_PARTICIPANTS", expectedRevision: 1, expectedFingerprint: fp, revisionReason: "Ninguém compareceu; clima estava bom" });
  assert.deepEqual([revised.status, revised.body.version], [200, 2]);
  detail = await fetchSessionHistoryDetail(rpc, ADMIN, session);
  assert.deepEqual(detail.snapshots.map((s) => [s.version, s.isCurrent, s.notHeldReason, s.revisionReason]), [
    [1, false, "WEATHER", null],
    [2, true, "NO_PARTICIPANTS", "Ninguém compareceu; clima estava bom"],
  ]);
  assert.equal(detail.snapshots[1].supersedesSnapshotId, detail.snapshots[0].snapshotId);
  const actions = detail.audit.map((entry) => entry.action);
  assert.ok(actions.includes("SESSION_OUTCOME_VALIDATED") && actions.includes("SESSION_OUTCOME_REVISED"));
  await assert.rejects(db.query(`delete from public.session_operational_snapshots where session_id = $1::uuid`, [session]), /SNAPSHOT_IMMUTABLE/);
});

test("banco: dados mudaram desde a prévia → 409 SESSION_DATA_CHANGED, nada gravado, estado novo para nova confirmação", async () => {
  const { session, bookings } = await endedSession([2, 2]);
  const seen = await fetchSessionHistoryDetail(rpc, ADMIN, session);
  await checkin(bookings[0].id, 2, session); // muda enquanto o admin revisava
  const before = await counts(session);
  const stale = await handleOutcomeRecord(asAdmin, session, { outcome: "HELD", expectedRevision: seen.revisions.outcome, expectedFingerprint: seen.live.fingerprint });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "SESSION_DATA_CHANGED");
  const state = stale.body.state as { live: { fingerprint: string; presentParticipants: number } };
  assert.notEqual(state.live.fingerprint, seen.live.fingerprint);
  assert.equal(state.live.presentParticipants, 2);
  assert.deepEqual(await counts(session), before, "nenhuma fotografia nem auditoria");
  // Confirmando os números novos, grava.
  const ok = await handleOutcomeRecord(asAdmin, session, { outcome: "HELD", expectedRevision: 0, expectedFingerprint: state.live.fingerprint });
  assert.equal(ok.status, 200);
  // Outro admin com a revisão antiga: SESSION_OUTCOME_CHANGED (não sobrescreve).
  const late = await handleOutcomeRecord(asAdmin, session, { outcome: "NOT_HELD", notHeldReason: "WEATHER", expectedRevision: 0, expectedFingerprint: state.live.fingerprint });
  assert.equal(late.body.code, "SESSION_OUTCOME_CHANGED");
  assert.equal((late.body.state as { outcome: string }).outcome, "HELD");
});

test("banco: observações — criar, editar, limpar, conflito, dado pessoal recusado; cada mudança auditada com revisão", async () => {
  const { session } = await endedSession([1]);
  const note = (expectedRevision: number, notes: string | null) => handleNotesUpdate(asAdmin, session, { expectedRevision, notes });
  assert.deepEqual((await note(0, "Vento forte na volta")).body, { revision: 1, changed: true });
  assert.deepEqual((await note(1, "Vento forte na volta; remo extra usado")).body, { revision: 2, changed: true });
  const conflict = await note(1, "texto antigo");
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "SESSION_NOTES_CHANGED");
  assert.equal((conflict.body.state as { adminNotes: string }).adminNotes, "Vento forte na volta; remo extra usado");
  const personal = await note(2, "Ligar para 61 99999-8888");
  assert.equal(personal.body.code, "NOTES_CONTAIN_PERSONAL_DATA");
  assert.equal((await note(2, "x".repeat(2001))).status, 400);
  assert.deepEqual((await note(2, "")).body, { revision: 3, changed: true });
  const detail = await fetchSessionHistoryDetail(rpc, ADMIN, session);
  assert.equal(detail.record.adminNotes, null);
  const timeline = buildTimeline(detail.audit, new Map(), {});
  assert.deepEqual(timeline.filter((g) => g.events[0].action === "SESSION_NOTES_UPDATED").map((g) => [g.sequence, g.events[0].detail]), [
    ["observação, revisão 3", "Observação apagada"],
    ["observação, revisão 2", "Texto alterado"],
    ["observação, revisão 1", "Observação adicionada"],
  ]);
  // Observações e validação: só na página de detalhe (flag de detalhamento).
  const writeOnly = { SESSION_HISTORY_ADMIN_ENABLED: "true", SESSION_HISTORY_WRITE_ENABLED: "true" };
  assert.equal((await handleNotesUpdate(deps(ADMIN, "ADMIN", writeOnly), session, { expectedRevision: 3, notes: "x" })).status, 404);
  assert.equal((await handleOutcomeRecord(deps(ADMIN, "ADMIN", writeOnly), session, { outcome: "HELD", expectedRevision: 0, expectedFingerprint: detail.live.fingerprint })).status, 404);
  assert.equal((await handleInstructorsSet(deps(ADMIN, "ADMIN", writeOnly), session, { expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] })).status, 200, "edição rápida sem detalhamento");
});

test("banco: toda escrita deixa auditoria; leitura não grava nada (sem alterações não auditadas)", async () => {
  const { session } = await endedSession([1]);
  const before = await counts(session);
  await handleWriteState(asAdmin, session);
  await fetchSessionHistoryDetail(rpc, OPERATOR, session);
  await handleEligibleInstructors(asAdmin);
  assert.deepEqual(await counts(session), before, "leituras não escrevem");
  await handleInstructorsSet(asAdmin, session, { expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] });
  await handleNotesUpdate(asAdmin, session, { expectedRevision: 0, notes: "ok" });
  const d = await fetchSessionHistoryDetail(rpc, ADMIN, session);
  await handleOutcomeRecord(asAdmin, session, { outcome: "HELD", expectedRevision: 0, expectedFingerprint: d.live.fingerprint });
  const after = await counts(session);
  assert.equal(after.audit - before.audit, 3, "uma auditoria por mudança");
  assert.equal(after.snapshots, 1);
  // A coluna de quem atualizou é sempre o ator da sessão.
  assert.equal((await one(`select updated_by::text as who from public.session_operational_records where session_id = $1::uuid`, [session])).who, ADMIN);
});

test("adaptador SQL dos testes de concorrência: mesmo resultado e mesmo erro que o cliente do painel", async () => {
  const viaSql = sqlRpc(db) as HistoryRpc;
  const { session } = await endedSession([1]);
  const sqlDeps: HistoryHandlerDeps = { rpc: viaSql, actor: { userId: ADMIN, role: "ADMIN" }, env: ON };
  assert.deepEqual((await handleInstructorsSet(sqlDeps, session, { expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] })).body, { revision: 1, changed: true });
  const stale = await handleInstructorsSet(sqlDeps, session, { expectedRevision: 0, instructors: [], reason: "teste de conflito" });
  assert.equal(stale.body.code, "SESSION_INSTRUCTORS_CHANGED");
  assert.deepEqual(await fetchSessionHistoryDetail(viaSql, ADMIN, session), await fetchSessionHistoryDetail(rpc, ADMIN, session));
});

// --- Contratos de código --------------------------------------------------------------

const F3_FILES = [
  "lib/admin/session-history-detail.ts", "lib/admin/session-history-handlers.ts", "lib/admin/session-history-route.ts", "lib/admin/contact-phone.ts",
  "app/admin/historico/[sessionId]/page.tsx", ...walk("app/api/admin/session-history"), ...walk("components/admin/history"),
];

test("código: rotas com flag principal, origem nas escritas, sessão de ADMIN/OPERATOR e ator só do servidor; sem cache", () => {
  const route = source("lib/admin/session-history-route.ts");
  const flag = route.indexOf("isSessionHistoryAdminEnabledForApi()");
  const origin = route.indexOf("isSameOriginRequest(request)");
  const auth = route.indexOf("await authorizeAdminApi()");
  assert.ok(flag > 0 && origin > flag && auth > origin, "flag → origem → sessão");
  assert.match(route, /const \{ userId, role \} = authorization\.context\.profile;/);
  assert.match(route, /"cache-control": "no-store"/);
  for (const file of walk("app/api/admin/session-history")) {
    const text = source(file);
    assert.match(text, /runHistoryRoute\(request, \{ write: (true|false) \}/, file);
    if (/export async function (PUT|POST)/.test(text)) assert.match(text, /write: true/, `${file}: escrita confere a origem`);
    assert.doesNotMatch(text, /actorId|p_actor_id|searchParams/, `${file}: ator nunca da requisição`);
  }
  const page = source("app/admin/historico/[sessionId]/page.tsx");
  assert.ok(page.indexOf("await requireAdmin()") < page.indexOf("if (!isSessionHistoryDetailEnabled()) notFound();"));
  assert.match(page, /export const dynamic = "force-dynamic";/);
  assert.match(page, /export const fetchCache = "force-no-store";/);
  assert.match(page, /isSessionHistoryWriteEnabled\(\) && canWriteSessionHistory\(context\.profile\.role\)/);
});

test("código: nenhum log nas peças da F3; dados de cliente só na página de detalhe", () => {
  for (const file of F3_FILES) assert.doesNotMatch(source(file), /console\.(log|info|warn|error|debug)/, `${file}: sem log`);
  // Listagem, editor, rotas de escrita e estado nunca tocam nome/telefone de cliente.
  for (const file of ["app/admin/historico/page.tsx", "components/admin/history/history-results.tsx", "components/admin/history/instructor-quick-edit.tsx", "lib/admin/session-history-handlers.ts", ...walk("app/api/admin/session-history")]) {
    assert.doesNotMatch(source(file), /holderName|holderPhone|\bparticipants\b/, file);
  }
  // O estado das escritas é montado campo a campo, sem participantes.
  const detailLib = source("lib/admin/session-history-detail.ts");
  const stateFn = detailLib.slice(detailLib.indexOf("export function historyWriteState"), detailLib.indexOf("/** Vínculos ativos"));
  assert.doesNotMatch(stateFn, /\bparticipants\b|holder/);
  // O painel de validação recebe só sessão, números, evidências e registro (sem participantes).
  assert.match(source("app/admin/historico/[sessionId]/page.tsx"), /<OutcomePanel detail=\{\{ session: s, live, evidence: detail\.evidence, record: detail\.record, revisions: detail\.revisions \}\}/);
  // Nada de exportação, CRM ou disparo.
  // A F4-C só lê o CSV escolhido pelo ADMIN: continua proibida de gerar arquivo.
  const reader = "components/admin/history/sheet-recovery.tsx";
  for (const file of F3_FILES) {
    if (file !== reader) assert.doesNotMatch(source(file), /text\/csv|\.csv/, file);
    assert.doesNotMatch(source(file), /sendMessage|api\.whatsapp\.com|graph\.facebook|createObjectURL|new Blob|\bdownload=/, file);
  }
});

test("código: .env.example documenta as duas flags novas, comentadas (desligadas)", () => {
  const env = source(".env.example");
  assert.match(env, /^# SESSION_HISTORY_DETAIL_ENABLED=true$/m);
  assert.match(env, /^# SESSION_HISTORY_WRITE_ENABLED=true$/m);
  assert.doesNotMatch(env, /^SESSION_HISTORY_(DETAIL|WRITE)_ENABLED=/m);
});
