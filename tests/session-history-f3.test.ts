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
  type HistoryKpis,
  type HistoryRow,
} from "../lib/admin/session-history.ts";
import { fetchSessionHistoryDetail, fetchSessionHistoryPage, type HistoryRpc } from "../lib/admin/session-history-data.ts";
import {
  HistoryRpcError,
  buildTimeline,
  historyDetailHref,
  historyMutationError,
  instructorChanges,
  isRetroactiveValidation,
  kpisAfterInstructorEdit,
  outcomeWarnings,
  parseInstructorsSetBody,
  parseNotesBody,
  parseOutcomeBody,
  presenceLabel,
  rowStillMatches,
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
  assert.equal(instructors.sameOperation, true);
  assert.equal(instructors.simultaneous, false);
  assert.deepEqual(instructors.events.map((event) => event.detail), ["Igor Instrutor (responsável)", "Ana Admin"]);
  assert.equal(instructors.events[1].reason, "escala");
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

// --- Atualização local da listagem ----------------------------------------------------

function row(overrides: Partial<HistoryRow> = {}): HistoryRow {
  return {
    sessionId: UID, startsAt: SESSION.startsAt, endsAt: SESSION.endsAt, durationMinutes: 90, experienceId: UID, experienceTitle: "Remada", baseId: null, baseName: null,
    sessionStatus: "CLOSED", capacity: 10, situation: "ENDED_WITH_PRESENCE", outcome: null, notHeldReason: null, validatedAt: null, snapshotVersion: null,
    dataChangedSinceValidation: false, live: { confirmedReservations: 2, confirmedParticipants: 5, presentParticipants: 3, registeredAbsences: 1, participantsWithoutInfo: 1 },
    instructors: [], hasNotes: false, instructorsRevision: 0, ...overrides,
  };
}

const KPIS: HistoryKpis = {
  sessions: 3, bySituation: { HELD: 1, NOT_HELD: 0, ENDED_WITH_PRESENCE: 2, ENDED_PENDING: 0, CANCELLED: 0, IN_PROGRESS: 0, SCHEDULED: 0 },
  withoutInstructor: 2, validated: 1, confirmedReservations: 6, confirmedParticipants: 15, presentParticipants: 9, registeredAbsences: 3, participantsWithoutInfo: 3, capacity: 30, occupancyPercent: 50,
};

test("listagem: vincular atualiza 'sem instrutor'; com o filtro 'sem instrutor' a turma sai do recorte e os totais descontam os números dela", () => {
  const person = [{ userId: INSTRUCTOR, displayName: "Igor", isActive: true, role: null }];
  assert.equal(rowStillMatches(person, { withoutInstructor: false, instructorId: null }), true);
  assert.equal(rowStillMatches(person, { withoutInstructor: true, instructorId: null }), false);
  assert.equal(rowStillMatches(person, { withoutInstructor: false, instructorId: ADMIN }), false);
  assert.equal(rowStillMatches(person, { withoutInstructor: false, instructorId: INSTRUCTOR }), true);

  const kept = kpisAfterInstructorEdit(KPIS, row(), person, true);
  assert.deepEqual({ ...kept, withoutInstructor: 2 }, KPIS, "só 'sem instrutor' muda");
  assert.equal(kept.withoutInstructor, 1);
  assert.equal(kpisAfterInstructorEdit(KPIS, row({ instructors: person }), [], true).withoutInstructor, 3, "remover todos volta a 'sem instrutor'");

  const left = kpisAfterInstructorEdit(KPIS, row(), person, false);
  assert.deepEqual(left, {
    sessions: 2, bySituation: { ...KPIS.bySituation, ENDED_WITH_PRESENCE: 1 }, withoutInstructor: 1, validated: 1,
    confirmedReservations: 4, confirmedParticipants: 10, presentParticipants: 6, registeredAbsences: 2, participantsWithoutInfo: 2, capacity: 20, occupancyPercent: 50,
  });
  assert.equal(kpisAfterInstructorEdit({ ...KPIS, sessions: 1, capacity: 10, confirmedParticipants: 5 }, row(), person, false).occupancyPercent, null, "sem capacidade: —");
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
  for (const file of F3_FILES) assert.doesNotMatch(source(file), /text\/csv|\.csv|sendMessage|api\.whatsapp\.com|graph\.facebook/, file);
});

test("código: .env.example documenta as duas flags novas, comentadas (desligadas)", () => {
  const env = source(".env.example");
  assert.match(env, /^# SESSION_HISTORY_DETAIL_ENABLED=true$/m);
  assert.match(env, /^# SESSION_HISTORY_WRITE_ENABLED=true$/m);
  assert.doesNotMatch(env, /^SESSION_HISTORY_(DETAIL|WRITE)_ENABLED=/m);
});
