/**
 * Histórico de Experiências — F2 (painel de listagem, só leitura).
 *
 * Três camadas:
 * - regras puras de `lib/admin/session-history.ts` (flag, filtros da URL,
 *   datas de Brasília, contrato da resposta, indicadores, mensagens);
 * - a camada de dados (`session-history-data.ts`) de ponta a ponta contra a RPC
 *   real da F1 num Postgres em memória (PGlite), dentro de transação somente
 *   leitura, com papéis, situações, presença e paginação;
 * - contratos de código-fonte: portas da rota, menu atrás da flag, nada de
 *   escrita, nada de dado pessoal, nada de tabela do histórico lida direto.
 *
 * Nenhum teste fala com o Supabase de produção. Todos os nomes são fictícios.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { adminMutationError, isSessionHistoryDeleteRestriction } from "../lib/admin/mutation-errors.ts";
import {
  DEFAULT_HISTORY_FILTERS,
  HISTORY_SITUATION_LABELS,
  HISTORY_SITUATION_PARAMS,
  HISTORY_SITUATIONS,
  formatHistoryDuration,
  formatHistoryPercent,
  historyDateRange,
  historyHasFilters,
  historyHref,
  historyIndicators,
  historyLoadError,
  historyMaxPage,
  historyOffset,
  historyPageCount,
  historyPeriodLabel,
  historyRpcFilters,
  historyToday,
  isSessionHistoryAdminEnabled,
  parseHistoryFilters,
  parseHistoryInstructorOptions,
  parseHistoryPage,
  type HistoryFilterOptions,
  type HistoryFilters,
  type HistoryKpis,
} from "../lib/admin/session-history.ts";
import { fetchHistoryInstructorOptions, fetchSessionHistoryPage, type HistoryRpc } from "../lib/admin/session-history-data.ts";
import { fullDatabase } from "./support/full-database.ts";
import { createPgliteAdmin } from "./support/pglite-admin.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, STRANGER, type Row } from "./support/reschedule-email-fixtures.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const source = (path: string) => readFileSync(join(ROOT, path), "utf8");

const OPERATOR = "c0000000-0000-4000-8000-0000000000b1";
const INACTIVE_INSTRUCTOR = "c0000000-0000-4000-8000-0000000000b2";
const INACTIVE_ADMIN = "c0000000-0000-4000-8000-0000000000b3";

const BASE_A = { slug: "lago-norte", id: "a0000000-0000-4000-8000-000000000001" };
const EXP_A = "e0000000-0000-4000-8000-000000000001";
const PERSON_A = "f0000000-0000-4000-8000-000000000001";
const OPTIONS: HistoryFilterOptions = { bases: [BASE_A], experienceIds: [EXP_A], instructorIds: [PERSON_A] };

// --- Flag ----------------------------------------------------------------------

test("flag: desligada por padrão; só 'true' (sem diferenciar maiúsculas e espaços) liga", () => {
  assert.equal(isSessionHistoryAdminEnabled({}), false);
  for (const value of ["", "false", "1", "yes", "on", "verdadeiro", "truee"]) {
    assert.equal(isSessionHistoryAdminEnabled({ SESSION_HISTORY_ADMIN_ENABLED: value }), false, value);
  }
  for (const value of ["true", "TRUE", " True "]) {
    assert.equal(isSessionHistoryAdminEnabled({ SESSION_HISTORY_ADMIN_ENABLED: value }), true, value);
  }
  // Outras flags não ligam o histórico.
  assert.equal(isSessionHistoryAdminEnabled({ STANDBY_ADMIN_ENABLED: "true", COUPONS_ADMIN_ENABLED: "true" }), false);
});

// --- Filtros da URL --------------------------------------------------------------

test("filtros: padrão é últimos 30 dias, só encerradas, página 1 de 25", () => {
  const { filters, notices } = parseHistoryFilters({}, OPTIONS);
  assert.deepEqual(filters, { ...DEFAULT_HISTORY_FILTERS });
  assert.equal(filters.period, "LAST_30");
  assert.equal(filters.scope, "ENDED");
  assert.equal(filters.pageSize, 25);
  assert.deepEqual(notices, []);
  assert.equal(historyHasFilters(filters), false);
  assert.equal(historyHref(filters), "/admin/historico");
});

test("filtros: todos os parâmetros válidos são lidos e voltam iguais pela URL", () => {
  const params = {
    escopo: "todas", periodo: "mes", mes: "2026-08", base: BASE_A.slug, experiencia: EXP_A.toUpperCase(),
    instrutor: PERSON_A, situacao: "com-presenca", "sem-instrutor": "1", "por-pagina": "50", pagina: "3",
  };
  const { filters, notices } = parseHistoryFilters(params, OPTIONS);
  assert.deepEqual(notices, []);
  assert.deepEqual(filters, {
    scope: "ALL", period: "MONTH", month: "2026-08", from: "", to: "", base: BASE_A.slug, experienceId: EXP_A,
    instructorId: PERSON_A, situation: "ENDED_WITH_PRESENCE", withoutInstructor: true, page: 3, pageSize: 50,
  });
  const href = historyHref(filters, { page: 3 });
  const roundTrip = parseHistoryFilters(Object.fromEntries(new URL(href, "https://x.test").searchParams), OPTIONS);
  assert.deepEqual(roundTrip.filters, filters, "voltar/avançar/atualizar reconstroem o mesmo estado");
  assert.equal(historyHasFilters(filters), true);
});

test("filtros: mudar qualquer filtro volta à página 1; paginar preserva os filtros", () => {
  const { filters } = parseHistoryFilters({ periodo: "tudo", base: BASE_A.slug, pagina: "4" }, OPTIONS);
  assert.equal(filters.page, 4);
  const changed = new URL(historyHref(filters, { situation: "HELD" }), "https://x.test").searchParams;
  assert.equal(changed.get("pagina"), null);
  assert.equal(changed.get("situacao"), "realizada");
  assert.equal(changed.get("base"), BASE_A.slug);
  const next = new URL(historyHref(filters, { page: 5 }), "https://x.test").searchParams;
  assert.equal(next.get("pagina"), "5");
  assert.equal(next.get("periodo"), "tudo");
  assert.equal(next.get("base"), BASE_A.slug);
});

test("filtros: valores inválidos ou inexistentes são descartados no servidor, com aviso", () => {
  const cases: Array<[Record<string, string>, Partial<HistoryFilters>, string]> = [
    [{ periodo: "semana" }, { period: "LAST_30" }, "INVALID_PERIOD"],
    [{ periodo: "mes", mes: "2026-13" }, { period: "LAST_30", month: "" }, "INVALID_PERIOD"],
    [{ periodo: "mes" }, { period: "LAST_30" }, "INVALID_PERIOD"],
    [{ periodo: "personalizado", de: "2026-02-30" }, { period: "LAST_30", from: "" }, "INVALID_PERIOD"],
    [{ periodo: "personalizado", de: "2026-12-10", ate: "2026-12-01" }, { period: "LAST_30" }, "INVALID_PERIOD"],
    [{ periodo: "personalizado" }, { period: "LAST_30" }, "INVALID_PERIOD"],
    [{ periodo: "personalizado", de: "08/12/2026" }, { period: "LAST_30" }, "INVALID_PERIOD"],
    [{ escopo: "futuras" }, { scope: "ENDED" }, "INVALID_OPTION"],
    [{ base: "base-que-nao-existe" }, { base: "" }, "INVALID_OPTION"],
    [{ experiencia: "e0000000-0000-4000-8000-00000000ffff" }, { experienceId: "" }, "INVALID_OPTION"],
    [{ experiencia: "'; drop table sessions; --" }, { experienceId: "" }, "INVALID_OPTION"],
    [{ instrutor: "f0000000-0000-4000-8000-00000000ffff" }, { instructorId: "" }, "INVALID_OPTION"],
    [{ situacao: "HELD" }, { situation: "" }, "INVALID_OPTION"],
    [{ "sem-instrutor": "sim" }, { withoutInstructor: false }, "INVALID_OPTION"],
    [{ "por-pagina": "1000" }, { pageSize: 25 }, "INVALID_OPTION"],
    [{ pagina: "-2" }, { page: 1 }, "INVALID_OPTION"],
    [{ pagina: "abc" }, { page: 1 }, "INVALID_OPTION"],
  ];
  for (const [params, expected, notice] of cases) {
    const { filters, notices } = parseHistoryFilters(params, OPTIONS);
    for (const [key, value] of Object.entries(expected)) assert.equal(filters[key as keyof HistoryFilters], value, `${JSON.stringify(params)} → ${key}`);
    assert.ok(notices.includes(notice as never), `${JSON.stringify(params)} → ${notice}`);
  }
  // Instrutor com a lista indisponível: o filtro é ignorado.
  const unavailable = parseHistoryFilters({ instrutor: PERSON_A }, { ...OPTIONS, instructorIds: null });
  assert.equal(unavailable.filters.instructorId, "");
  // Parâmetro estranho (ex.: alguém colando um nome na URL) não entra em nada.
  const stray = parseHistoryFilters({ nome: "Maria Fictícia", telefone: "+5561999990000", ator: ADMIN }, OPTIONS);
  assert.deepEqual(stray.filters, { ...DEFAULT_HISTORY_FILTERS });
  assert.equal(historyHref(stray.filters), "/admin/historico");
});

test("filtros: página além do limite do banco vai para a última permitida", () => {
  for (const size of [25, 50, 100]) {
    const max = historyMaxPage(size);
    assert.ok((max - 1) * size <= 100000 && max * size > 100000);
    const { filters, notices } = parseHistoryFilters({ "por-pagina": String(size), pagina: String(max + 10) }, OPTIONS);
    assert.equal(filters.page, max);
    assert.ok(notices.includes("PAGE_LIMIT"));
    assert.ok(historyOffset(filters) <= 100000);
  }
  assert.equal(historyOffset({ page: 3, pageSize: 25 }), 50);
  assert.equal(historyPageCount(0, 25), 1);
  assert.equal(historyPageCount(51, 25), 3);
});

test("datas: 'hoje' e os últimos 30 dias são pelo calendário de Brasília, inclusive perto da meia-noite", () => {
  // 02:30 UTC de 15/03 = 23:30 de 14/03 em Brasília.
  const lateNight = new Date("2025-03-15T02:30:00Z");
  assert.equal(historyToday(lateNight), "2025-03-14");
  assert.deepEqual(historyDateRange({ period: "LAST_30", month: "", from: "", to: "" }, lateNight), { from: "2025-02-13", to: "2025-03-14", month: null });
  // 03:00 UTC = meia-noite em Brasília: já é o dia seguinte.
  assert.equal(historyToday(new Date("2025-03-15T03:00:00Z")), "2025-03-15");
  // Virada de ano.
  assert.deepEqual(historyDateRange({ period: "LAST_30", month: "", from: "", to: "" }, new Date("2026-01-10T12:00:00Z")), { from: "2025-12-12", to: "2026-01-10", month: null });
  assert.deepEqual(historyRpcFilters({ ...DEFAULT_HISTORY_FILTERS }, null, lateNight), { scope: "ENDED", from: "2025-02-13", to: "2025-03-14" });
  assert.equal(historyPeriodLabel({ ...DEFAULT_HISTORY_FILTERS }, lateNight), "13/02/2025 a 14/03/2025");
  assert.equal(historyPeriodLabel({ ...DEFAULT_HISTORY_FILTERS, period: "MONTH", month: "2026-08" }), "agosto de 2026");
  assert.equal(historyPeriodLabel({ ...DEFAULT_HISTORY_FILTERS, period: "ALL" }), "todo o histórico");
});

test("filtros para a RPC: só as chaves do contrato, nunca o ator nem dado pessoal", () => {
  const filters: HistoryFilters = {
    scope: "ALL", period: "CUSTOM", month: "", from: "2026-08-01", to: "", base: BASE_A.slug, experienceId: EXP_A,
    instructorId: PERSON_A, situation: "NOT_HELD", withoutInstructor: true, page: 2, pageSize: 50,
  };
  const rpc = historyRpcFilters(filters, BASE_A.id);
  assert.deepEqual(rpc, { scope: "ALL", from: "2026-08-01", baseId: BASE_A.id, experienceId: EXP_A, instructorId: PERSON_A, situation: "NOT_HELD", withoutInstructor: true });
  const allowed = new Set(["scope", "from", "to", "month", "baseId", "experienceId", "instructorId", "situation", "withoutInstructor"]);
  for (const key of Object.keys(rpc)) assert.ok(allowed.has(key), key);
  assert.deepEqual(historyRpcFilters({ ...filters, period: "ALL", situation: "", withoutInstructor: false, instructorId: "", experienceId: "" }, null), { scope: "ALL" });
  assert.deepEqual(historyRpcFilters({ ...filters, period: "MONTH", month: "2026-08" }, null).month, "2026-08");
});

test("situações: os 7 valores do banco têm rótulo e parâmetro próprios, sem colisão", () => {
  assert.equal(HISTORY_SITUATIONS.length, 7);
  const labels = HISTORY_SITUATIONS.map((s) => HISTORY_SITUATION_LABELS[s]);
  assert.equal(new Set(labels).size, 7);
  assert.deepEqual(new Set(Object.values(HISTORY_SITUATION_PARAMS)), new Set(HISTORY_SITUATIONS));
  assert.notEqual(HISTORY_SITUATION_LABELS.ENDED_PENDING, HISTORY_SITUATION_LABELS.HELD, "aguardando validação nunca aparece como realizada");
});

// --- Contrato da resposta e indicadores -------------------------------------------

const zeroSituations = { HELD: 0, NOT_HELD: 0, CANCELLED: 0, SCHEDULED: 0, IN_PROGRESS: 0, ENDED_WITH_PRESENCE: 0, ENDED_PENDING: 0 };

function kpis(overrides: Partial<HistoryKpis> = {}): HistoryKpis {
  return {
    sessions: 0, bySituation: { ...zeroSituations }, withoutInstructor: 0, validated: 0, confirmedReservations: 0, confirmedParticipants: 0,
    presentParticipants: 0, registeredAbsences: 0, participantsWithoutInfo: 0, capacity: 0, occupancyPercent: null, ...overrides,
  };
}

function rowFixture(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "d0000000-0000-4000-8000-000000000001", startsAt: "2026-08-15T12:00:00+00:00", endsAt: "2026-08-15T13:30:00+00:00",
    durationMinutes: 90, experienceId: EXP_A, experienceTitle: "Experiência Fictícia", baseId: BASE_A.id, baseName: "Base Fictícia",
    sessionStatus: "CLOSED", capacity: 10, situation: "HELD", outcome: "HELD", notHeldReason: null, validatedAt: "2026-08-15T15:00:00+00:00",
    snapshotVersion: 1, dataChangedSinceValidation: false,
    live: { confirmedReservations: 2, confirmedParticipants: 5, presentParticipants: 3, registeredAbsences: 1, participantsWithoutInfo: 1 },
    instructors: [{ userId: PERSON_A, displayName: "Pessoa Fictícia", isActive: false, role: "LEAD", source: "MANUAL" }],
    hasNotes: false, revisions: 1, ...overrides,
  };
}

function pageFixture(overrides: Record<string, unknown> = {}) {
  return {
    total: 1, limit: 25, offset: 0,
    kpis: { ...kpis({ sessions: 1, bySituation: { HELD: 1 } as never, confirmedReservations: 2, confirmedParticipants: 5, presentParticipants: 3, registeredAbsences: 1, participantsWithoutInfo: 1, capacity: 10, occupancyPercent: 50 }), heldMinutes: 90 },
    rows: [rowFixture()], ...overrides,
  };
}

test("contrato: resposta válida é lida; só campos conhecidos passam (nenhum dado de cliente chega à tela)", () => {
  const leaky = pageFixture({
    rows: [rowFixture({ fullName: "Cliente Fictício", phone: "+5561999990000", email: "x@teste.local", cpf: "12345678909", participants: [{ name: "Y" }] })],
    customers: ["Z"],
  });
  const page = parseHistoryPage(leaky, { limit: 25, offset: 0 });
  assert.equal(page.rows.length, 1);
  assert.equal(page.kpis.bySituation.HELD, 1);
  assert.equal(page.kpis.bySituation.ENDED_PENDING, 0, "situação ausente no banco vira zero");
  const serialized = JSON.stringify(page);
  for (const forbidden of ["Cliente Fictício", "+5561999990000", "x@teste.local", "12345678909", "\"participants\":", "\"customers\":", "\"source\":", "\"revisions\":"]) {
    assert.ok(!serialized.includes(forbidden), forbidden);
  }
  assert.equal(page.rows[0].instructors[0].isActive, false);
});

test("contrato: resposta fora do formato ou com somas que não fecham é recusada inteira", () => {
  const bad: Array<[unknown, { limit: number; offset: number }]> = [
    [null, { limit: 25, offset: 0 }],
    [pageFixture({ rows: "x" }), { limit: 25, offset: 0 }],
    [pageFixture(), { limit: 50, offset: 0 }],
    [pageFixture(), { limit: 25, offset: 25 }],
    [pageFixture({ total: 2 }), { limit: 25, offset: 0 }],
    [pageFixture({ rows: [rowFixture({ situation: "REALIZADA" })] }), { limit: 25, offset: 0 }],
    [pageFixture({ rows: [rowFixture({ live: { confirmedReservations: 1, confirmedParticipants: 5, presentParticipants: 3, registeredAbsences: 0, participantsWithoutInfo: 1 } })] }), { limit: 25, offset: 0 }],
    [pageFixture({ rows: [rowFixture({ capacity: -1 })] }), { limit: 25, offset: 0 }],
    [pageFixture({ rows: [rowFixture({ sessionId: "nao-e-uuid" })] }), { limit: 25, offset: 0 }],
    [pageFixture({ rows: [rowFixture({ instructors: [{ userId: PERSON_A, displayName: "P", isActive: true, role: "CHEFE" }] })] }), { limit: 25, offset: 0 }],
    [{ ...pageFixture(), kpis: { ...pageFixture().kpis, presentParticipants: 4 } }, { limit: 25, offset: 0 }],
    [{ ...pageFixture(), kpis: { ...pageFixture().kpis, occupancyPercent: "50" } }, { limit: 25, offset: 0 }],
    [pageFixture({ limit: 1, rows: [rowFixture(), rowFixture()] }), { limit: 1, offset: 0 }],
  ];
  for (const [value, expected] of bad) {
    assert.throws(() => parseHistoryPage(value, expected), /HISTORY_MALFORMED_RESPONSE/, JSON.stringify(value)?.slice(0, 120));
  }
});

test("indicadores: denominadores explícitos; sem base aparece '—', nunca 0%", () => {
  const empty = historyIndicators(kpis());
  assert.equal(empty.attendancePercent, null);
  assert.equal(empty.presenceCoveragePercent, null);
  assert.equal(empty.occupancyPercent, null);
  assert.equal(formatHistoryPercent(empty.attendancePercent), "—");

  // Só "sem informação": comparecimento desconhecido, não 0%.
  const noInfo = historyIndicators(kpis({ sessions: 1, bySituation: { ...zeroSituations, ENDED_PENDING: 1 }, confirmedParticipants: 6, participantsWithoutInfo: 6, capacity: 10, occupancyPercent: 60 }));
  assert.equal(noInfo.registeredAbsences, 0, "sem informação nunca vira ausência");
  assert.equal(noInfo.participantsWithoutInfo, 6);
  assert.equal(noInfo.attendancePercent, null);
  assert.equal(noInfo.presenceCoveragePercent, 0);
  assert.equal(noInfo.pendingValidation, 1);
  assert.equal(noInfo.held, 0, "nada é classificado como realizado sozinho");

  // Parcial: 3 presentes, 1 ausência, 2 sem informação.
  const partial = historyIndicators(kpis({
    sessions: 4, bySituation: { ...zeroSituations, HELD: 1, NOT_HELD: 1, ENDED_WITH_PRESENCE: 1, CANCELLED: 1 },
    confirmedParticipants: 6, presentParticipants: 3, registeredAbsences: 1, participantsWithoutInfo: 2, capacity: 40, occupancyPercent: 15,
  }));
  assert.equal(partial.ended, 3, "encerradas = realizadas + não realizadas + aguardando; cancelada à parte");
  assert.equal(partial.cancelled, 1);
  assert.equal(partial.knownPresence, 4);
  assert.equal(partial.attendancePercent, 75, "presentes ÷ (presentes + ausências)");
  assert.equal(partial.presenceCoveragePercent, 66.7);
  assert.equal(partial.occupancyPercent, 15, "ocupação vem do banco, sem recálculo");
  assert.equal(formatHistoryPercent(66.7), "66,7%");
  assert.equal(formatHistoryPercent(0), "0%", "zero real continua zero");
  assert.equal(formatHistoryDuration(90), "1 h 30 min");
  assert.equal(formatHistoryDuration(45), "45 min");
  assert.equal(formatHistoryDuration(120), "2 h");
});

test("erros de leitura: mensagens próprias, nunca o texto cru do banco", () => {
  const cases: Array<[string, RegExp]> = [
    ["PGRST202: Could not find the function public.admin_session_history_list", /ainda não está disponível/],
    ["ADMIN_FORBIDDEN", /acesso administrativo não está ativo/],
    ["HISTORY_INVALID_FILTERS", /filtros/],
    ["HISTORY_INVALID_PAGE", /filtros/],
    ["HISTORY_MALFORMED_RESPONSE: rows", /resposta inesperada/],
    ["connection terminated: secret host db.internal password=xyz", /Não foi possível carregar/],
  ];
  for (const [message, pattern] of cases) {
    const result = historyLoadError(new Error(message));
    assert.match(`${result.title} ${result.description}`, pattern, message);
    assert.ok(!`${result.title} ${result.description}`.includes("password"), "sem vazar detalhe técnico");
  }
});

test("opções de instrutor: ADMIN e INSTRUCTOR, ativos e desativados; OPERATOR fora; sem e-mail", () => {
  const options = parseHistoryInstructorOptions([
    { user_id: PERSON_A, display_name: "Zeca Fictício", role: "INSTRUCTOR", is_active: false },
    { user_id: ADMIN, display_name: "Ana Fictícia", role: "ADMIN", is_active: true },
    { user_id: OPERATOR, display_name: "Operador", role: "OPERATOR", is_active: true },
    { user_id: INSTRUCTOR, display_name: "  ", role: "INSTRUCTOR", is_active: true, email: "nao@deve.aparecer" },
  ]);
  assert.deepEqual(options.map((o) => [o.displayName, o.isActive]), [["Ana Fictícia", true], ["Sem nome", true], ["Zeca Fictício", false]]);
  assert.ok(!JSON.stringify(options).includes("@"));
  assert.throws(() => parseHistoryInstructorOptions({}), /HISTORY_MALFORMED_RESPONSE/);
});

// --- Exclusão de turma com histórico ---------------------------------------------

test("exclusão: recusa da FK do histórico vira 409 explicado; outras falhas seguem como antes", () => {
  for (const table of ["session_instructors", "session_operational_records", "session_operational_snapshots"]) {
    for (const kind of ["RESTRICT setting of foreign key constraint", "foreign key constraint"]) {
      const message = `update or delete on table "sessions" violates ${kind} "${table}_session_id_fkey" on table "${table}"`;
      assert.equal(isSessionHistoryDeleteRestriction(message), true, message);
      const result = adminMutationError(new Error(message));
      assert.equal(result.status, 409);
      assert.match(result.message, /Histórico de Experiências/);
      assert.match(result.message, /Fechada ou Cancelada/);
    }
  }
  // Outras FKs: o mesmo erro genérico de antes.
  for (const message of [
    `update or delete on table "sessions" violates foreign key constraint "reservations_session_id_fkey" on table "reservations"`,
    `update or delete on table "sessions" violates RESTRICT setting of foreign key constraint "x_fkey" on table "session_operational_snapshot_items"`,
    `update or delete on table "experiences" violates foreign key constraint "x" on table "session_instructors"`,
    `update or delete on table "admin_users" violates foreign key constraint "session_instructors_instructor_user_id_fkey" on table "session_instructors"`,
  ]) {
    assert.equal(isSessionHistoryDeleteRestriction(message), false, message);
    assert.deepEqual(adminMutationError(new Error(message)), { status: 500, message: "Não foi possível concluir a operação." });
  }
  // Regressão das mensagens existentes.
  assert.equal(adminMutationError(new Error("SESSION_HAS_RESERVATIONS")).status, 409);
  assert.equal(adminMutationError(new Error("ADMIN_FORBIDDEN")).status, 403);
  assert.equal(adminMutationError(new Error("qualquer coisa")).status, 500);
});

// --- Banco (PGlite): RPC real da F1 -------------------------------------------------

const db = await fullDatabase();
const fx = await rescheduleFixtures(async (sql, params = []) => (await db.query(sql, params)).rows as Row[]);
const { rows, one, call } = fx;
const admin = createPgliteAdmin(db);
const rpc: HistoryRpc = (name, args) => admin.client.rpc(name, args);

await rows(
  `insert into auth.users (id, email) values ($1::uuid, 'op@teste.local'), ($2::uuid, 'inativo@teste.local'), ($3::uuid, 'admin-inativo@teste.local')
   on conflict do nothing`,
  [OPERATOR, INACTIVE_INSTRUCTOR, INACTIVE_ADMIN],
);
await rows(
  `insert into public.admin_users (user_id, display_name, role, is_active) values
     ($1::uuid, 'Operadora Fictícia', 'OPERATOR', true), ($2::uuid, 'Instrutor Desativado Fictício', 'INSTRUCTOR', true),
     ($3::uuid, 'Admin Desativado Fictício', 'ADMIN', false)
   on conflict do nothing`,
  [OPERATOR, INACTIVE_INSTRUCTOR, INACTIVE_ADMIN],
);

/** Experiência só destes testes: as turmas históricas que as migrations semeiam ficam fora. */
const experienceId = (await one(
  `insert into public.experiences
   select (jsonb_populate_record(null::public.experiences,
     to_jsonb(e) || jsonb_build_object('id', gen_random_uuid(), 'slug', 'historico-f2-teste', 'title', 'Remada Fictícia F2'))).*
   from public.experiences e where e.slug = 'imersao-paranoa'
   returning id`,
)).id as string;
const baseId = fx.IMERSAO.base_id as string;

async function sessionAt(startsAt: string, options: { quantities?: number[]; capacity?: number } = {}) {
  const session = await fx.makeSession(experienceId, { price: fx.uniquePrice(), capacity: options.capacity ?? 10 });
  const bookings = [];
  for (const quantity of options.quantities ?? []) bookings.push(await fx.reserve(session, quantity));
  await rows(`update public.sessions set starts_at = $2::timestamptz where id = $1::uuid`, [session, startsAt]);
  return { session, bookings };
}

function checkin(reservationId: string, count: number, session: string) {
  return call(`public.admin_register_checkin($1::uuid, $2::uuid, $3, 'MANUAL', $4::uuid, true)`, [ADMIN, reservationId, count, session]);
}

function setInstructors(session: string, expected: number, instructors: unknown[]) {
  return call(`public.admin_session_instructors_set($1::uuid, $2::uuid, $3, $4::jsonb, null)`, [ADMIN, session, expected, JSON.stringify(instructors)]);
}

async function validate(session: string, outcome: string, notHeldReason: string | null = null) {
  const result = await call(`public.admin_session_outcome_batch($1::uuid, $2::jsonb, true, null)`, [ADMIN, JSON.stringify([{ sessionId: session }])]);
  const seen = result.items[0];
  return call(`public.admin_session_outcome_record($1::uuid, $2::uuid, $3, $4, $5, $6, null)`, [ADMIN, session, outcome, notHeldReason, seen.currentRevision, seen.currentFingerprint]);
}

/** O que a página faz: filtros da URL → RPC → contrato. */
function load(params: Record<string, string>, actor = ADMIN, now = new Date()) {
  const { filters } = parseHistoryFilters({ experiencia: experienceId, ...params }, { bases: [{ slug: "lago-norte", id: baseId }], experienceIds: [experienceId], instructorIds: [ADMIN, INSTRUCTOR, INACTIVE_INSTRUCTOR] });
  return fetchSessionHistoryPage(rpc, actor, { filters: historyRpcFilters(filters, filters.base ? baseId : null, now), limit: filters.pageSize, offset: historyOffset(filters) });
}

// Março de 2025: um recorte só destes testes.
const held = await sessionAt("2025-03-10T13:00:00Z", { quantities: [2, 3] });
await checkin(held.bookings[0].id, 2, held.session);
await checkin(held.bookings[1].id, 2, held.session); // 1 ausência registrada
await setInstructors(held.session, 0, [{ userId: INSTRUCTOR, role: "LEAD" }, { userId: INACTIVE_INSTRUCTOR, role: "ASSISTANT" }]);
await validate(held.session, "HELD");
await rows(`update public.admin_users set is_active = false where user_id = $1::uuid`, [INACTIVE_INSTRUCTOR]);

const notHeld = await sessionAt("2025-03-11T13:00:00Z");
await validate(notHeld.session, "NOT_HELD", "WEATHER");

const withPresence = await sessionAt("2025-03-12T13:00:00Z", { quantities: [4, 1] });
await checkin(withPresence.bookings[0].id, 3, withPresence.session); // parcial; a outra reserva fica sem informação
await setInstructors(withPresence.session, 0, [{ userId: ADMIN }]);

const pending = await sessionAt("2025-03-13T13:00:00Z", { quantities: [2] }); // só "sem informação"

// 02:30 UTC de 15/03 = 23:30 de 14/03 em Brasília.
const lateNight = await sessionAt("2025-03-15T02:30:00Z");

const cancelled = await sessionAt("2025-03-16T13:00:00Z");
await rows(`update public.sessions set status = 'CANCELLED' where id = $1::uuid`, [cancelled.session]);

// Divergência: presença muda depois da validação.
const diverged = await sessionAt("2025-03-17T13:00:00Z", { quantities: [1, 1] });
await checkin(diverged.bookings[0].id, 1, diverged.session);
await validate(diverged.session, "HELD");
await checkin(diverged.bookings[1].id, 1, diverged.session);

const MARCH = { periodo: "mes", mes: "2025-03" };
const ALL_MARCH = [held, notHeld, withPresence, pending, lateNight, cancelled, diverged].map((item) => item.session);

test("banco: lista do recorte inteiro, ordem do mais recente, situações e presença como o banco calcula", async () => {
  const page = await load(MARCH);
  assert.equal(page.total, 7);
  assert.deepEqual(page.rows.map((r) => r.sessionId), [...ALL_MARCH].reverse(), "mais recente primeiro");
  const by = new Map(page.rows.map((r) => [r.sessionId, r]));
  assert.equal(by.get(held.session)?.situation, "HELD");
  assert.equal(by.get(notHeld.session)?.situation, "NOT_HELD");
  assert.equal(by.get(notHeld.session)?.notHeldReason, "WEATHER");
  assert.equal(by.get(withPresence.session)?.situation, "ENDED_WITH_PRESENCE");
  assert.equal(by.get(pending.session)?.situation, "ENDED_PENDING");
  assert.equal(by.get(cancelled.session)?.situation, "CANCELLED");
  assert.equal(by.get(held.session)?.experienceTitle, "Remada Fictícia F2", "nome vem do banco");
  assert.equal(by.get(held.session)?.baseName, fx.IMERSAO.base_name);

  assert.deepEqual(by.get(held.session)?.live, { confirmedReservations: 2, confirmedParticipants: 5, presentParticipants: 4, registeredAbsences: 1, participantsWithoutInfo: 0 });
  assert.deepEqual(by.get(withPresence.session)?.live, { confirmedReservations: 2, confirmedParticipants: 5, presentParticipants: 3, registeredAbsences: 1, participantsWithoutInfo: 1 }, "presença parcial");
  assert.deepEqual(by.get(pending.session)?.live, { confirmedReservations: 1, confirmedParticipants: 2, presentParticipants: 0, registeredAbsences: 0, participantsWithoutInfo: 2 }, "sem informação não é ausência");

  const instructors = by.get(held.session)?.instructors ?? [];
  assert.deepEqual(instructors.map((i) => [i.userId, i.role, i.isActive]).sort(), [[INACTIVE_INSTRUCTOR, "ASSISTANT", false], [INSTRUCTOR, "LEAD", true]].sort(), "desativado continua no vínculo");
  assert.equal(by.get(pending.session)?.instructors.length, 0);

  assert.equal(by.get(diverged.session)?.dataChangedSinceValidation, true, "divergência da fotografia validada");
  assert.equal(by.get(held.session)?.dataChangedSinceValidation, false);

  const k = historyIndicators(page.kpis);
  assert.equal(k.ended, 6, "6 encerradas + 1 cancelada");
  assert.equal(k.held, 2);
  assert.equal(k.notHeld, 1);
  assert.equal(k.pendingWithPresence, 1);
  assert.equal(k.pendingWithoutPresence, 2);
  assert.equal(k.cancelled, 1);
  assert.equal(k.withoutInstructor, 5);
  assert.equal(k.confirmedParticipants, 14);
  assert.equal(k.presentParticipants, 9);
  assert.equal(k.registeredAbsences, 2);
  assert.equal(k.participantsWithoutInfo, 3);
  assert.equal(k.attendancePercent, 81.8, "9 ÷ 11 com presença registrada");
  assert.equal(page.kpis.capacity, 70, "capacidade de todas as turmas do recorte, inclusive cancelada");
  assert.equal(page.kpis.occupancyPercent, 20);
});

test("banco: KPIs são do recorte inteiro e iguais em todas as páginas; páginas sem repetição", async () => {
  const pages = [];
  for (let offset = 0; offset < 7; offset += 3) {
    const { filters } = parseHistoryFilters({ experiencia: experienceId, ...MARCH }, { bases: [], experienceIds: [experienceId], instructorIds: [] });
    pages.push(await fetchSessionHistoryPage(rpc, ADMIN, { filters: historyRpcFilters(filters, null), limit: 3, offset }));
  }
  const ids = pages.flatMap((p) => p.rows.map((r) => r.sessionId));
  assert.deepEqual(ids, [...ALL_MARCH].reverse());
  for (const page of pages) assert.deepEqual(page.kpis, pages[0].kpis);
  assert.deepEqual(pages.map((p) => p.rows.length), [3, 3, 1]);
});

test("banco: filtros de situação, sem instrutor, instrutor (inclusive desativado) e base", async () => {
  assert.deepEqual((await load({ ...MARCH, situacao: "realizada" })).rows.map((r) => r.sessionId).sort(), [held.session, diverged.session].sort());
  assert.deepEqual((await load({ ...MARCH, situacao: "aguardando" })).rows.map((r) => r.sessionId).sort(), [pending.session, lateNight.session].sort());
  assert.deepEqual((await load({ ...MARCH, situacao: "com-presenca" })).rows.map((r) => r.sessionId), [withPresence.session]);
  assert.equal((await load({ ...MARCH, "sem-instrutor": "1" })).total, 5);
  assert.deepEqual((await load({ ...MARCH, instrutor: INACTIVE_INSTRUCTOR })).rows.map((r) => r.sessionId), [held.session], "desativado com vínculo é encontrável");
  assert.equal((await load({ ...MARCH, base: "lago-norte" })).total, 7);
});

test("banco: dias e meses pelo calendário de Brasília; o histórico antigo é alcançável", async () => {
  const day14 = await load({ periodo: "personalizado", de: "2025-03-14", ate: "2025-03-14" });
  assert.deepEqual(day14.rows.map((r) => r.sessionId), [lateNight.session], "23:30 de 14/03 em Brasília é dia 14");
  assert.equal((await load({ periodo: "personalizado", de: "2025-03-15", ate: "2025-03-15" })).total, 0);
  assert.equal((await load({ periodo: "mes", mes: "2025-02" })).total, 0);
  // Últimos 30 dias calculados no fuso de Brasília às 23:59 de 14/03.
  const last30 = await load({}, ADMIN, new Date("2025-03-15T02:59:00Z"));
  assert.deepEqual(last30.rows.map((r) => r.sessionId), [lateNight.session, pending.session, withPresence.session, notHeld.session, held.session]);
  // "Todo o histórico" traz tudo, inclusive o mais antigo, sem teto de data.
  const all = await load({ periodo: "tudo" });
  for (const id of ALL_MARCH) assert.ok(all.rows.some((r) => r.sessionId === id));
  const seededAugust = await fetchSessionHistoryPage(rpc, ADMIN, { filters: { scope: "ENDED", month: "2026-08" }, limit: 100, offset: 0 });
  assert.ok(seededAugust.total >= 0, "agosto de 2026 é consultável");
});

test("banco: turma agendada e em andamento só aparecem com 'todas'; nada vira realizada sozinho", async () => {
  const scheduled = await fx.makeSession(experienceId, { price: fx.uniquePrice(), startsIn: "3 days" });
  const running = await fx.makeSession(experienceId, { price: fx.uniquePrice() });
  const booking = await fx.reserve(running, 2);
  await rows(`update public.sessions set starts_at = now() - interval '30 minutes' where id = $1::uuid`, [running]);
  await checkin(booking.id, 2, running);
  const ended = await load({ periodo: "tudo" });
  assert.ok(!ended.rows.some((r) => r.sessionId === scheduled || r.sessionId === running), "padrão: só encerradas");
  const everything = await load({ periodo: "tudo", escopo: "todas", "por-pagina": "100" });
  const by = new Map(everything.rows.map((r) => [r.sessionId, r]));
  assert.equal(by.get(scheduled)?.situation, "SCHEDULED");
  assert.equal(by.get(running)?.situation, "IN_PROGRESS", "check-in não classifica como realizada");
});

test("banco: recorte vazio devolve zeros e percentuais desconhecidos ('—')", async () => {
  const page = await load({ periodo: "mes", mes: "2024-01" });
  assert.equal(page.total, 0);
  assert.deepEqual(page.rows, []);
  const k = historyIndicators(page.kpis);
  assert.equal(k.ended, 0);
  assert.equal(formatHistoryPercent(k.attendancePercent), "—");
  assert.equal(formatHistoryPercent(k.occupancyPercent), "—");
});

test("papéis: ADMIN e OPERATOR leem; INSTRUCTOR, desconhecido e admin desativado são recusados pela RPC", async () => {
  const asAdmin = await load(MARCH, ADMIN);
  const asOperator = await load(MARCH, OPERATOR);
  assert.deepEqual(asOperator, asAdmin, "OPERATOR vê o mesmo, só leitura");
  for (const actor of [INSTRUCTOR, STRANGER, INACTIVE_ADMIN, "00000000-0000-4000-8000-000000000000"]) {
    await assert.rejects(load(MARCH, actor), (error: Error) => {
      assert.match(error.message, /ADMIN_FORBIDDEN/);
      assert.match(historyLoadError(error).title, /acesso administrativo/);
      return true;
    }, actor);
  }
});

test("limitação documentada: instrutor que vira OPERATOR some das opções do filtro, mas o vínculo continua na lista", async () => {
  const PROMOTED = "c0000000-0000-4000-8000-0000000000b4";
  await rows(`insert into auth.users (id, email) values ($1::uuid, 'promovido@teste.local') on conflict do nothing`, [PROMOTED]);
  await rows(`insert into public.admin_users (user_id, display_name, role, is_active) values ($1::uuid, 'Instrutora Promovida Fictícia', 'INSTRUCTOR', true) on conflict do nothing`, [PROMOTED]);
  const { session } = await sessionAt("2025-06-03T13:00:00Z");
  await setInstructors(session, 0, [{ userId: PROMOTED }]);
  await rows(`update public.admin_users set role = 'OPERATOR' where user_id = $1::uuid`, [PROMOTED]);

  const options = await fetchHistoryInstructorOptions(admin.client as never);
  assert.ok(!options.some((o) => o.userId === PROMOTED), "fora das opções: a fonte é o papel atual em admin_users");
  const page = await load({ periodo: "mes", mes: "2025-06" });
  assert.deepEqual(page.rows.find((r) => r.sessionId === session)?.instructors.map((i) => i.displayName), ["Instrutora Promovida Fictícia"], "o vínculo continua visível");
  // O id na URL é descartado (não está nas opções), mas a RPC ainda filtraria pelo vínculo.
  const direct = await fetchSessionHistoryPage(rpc, ADMIN, { filters: { scope: "ENDED", month: "2025-06", instructorId: PROMOTED }, limit: 25, offset: 0 });
  assert.deepEqual(direct.rows.map((r) => r.sessionId), [session]);
});

test("só leitura: lista e opções rodam em transação somente leitura, sem escrita, trava ou expiração", async () => {
  const session = await fx.makeSession(experienceId, { price: fx.uniquePrice() });
  const pre = await call(`public.create_pre_reservation($1::uuid, 'Pre Ficticia', '11122233344', '+5561988887777', 'pre@teste.local', 1, null, gen_random_uuid())`, [session]);
  await rows(`update public.reservations set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where id = $1::uuid`, [pre.reservationId]);
  const before = await one(`select (select count(*)::int from public.admin_audit_log) as audit, (select count(*)::int from public.session_instructors) as links,
    (select count(*)::int from public.session_operational_records) as records, (select count(*)::int from public.session_operational_snapshots) as snaps`);

  await db.exec("begin transaction read only");
  try {
    await load({ periodo: "tudo", escopo: "todas", "por-pagina": "100" });
    await load(MARCH, OPERATOR);
    const options = await fetchHistoryInstructorOptions(admin.client as never);
    assert.ok(options.some((o) => o.userId === INACTIVE_INSTRUCTOR && !o.isActive), "desativado aparece nas opções");
    assert.ok(!options.some((o) => o.userId === OPERATOR), "OPERATOR não é instrutor");
    assert.equal(await call(`pg_current_xact_id_if_assigned()`), null, "nenhuma escrita");
    assert.equal(await call(`(select count(*)::int from pg_locks where pid = pg_backend_pid() and locktype = 'advisory')`), 0);
  } finally {
    await db.exec("rollback");
  }
  const after = await one(`select (select count(*)::int from public.admin_audit_log) as audit, (select count(*)::int from public.session_instructors) as links,
    (select count(*)::int from public.session_operational_records) as records, (select count(*)::int from public.session_operational_snapshots) as snaps`);
  assert.deepEqual(after, before);
  const status = await one(`select status::text as s from public.reservations where id = $1::uuid`, [pre.reservationId]);
  assert.equal(status.s, "PRE_RESERVED", "a leitura não chama expire_pre_reservations");
});

test("camada de dados: chama só a RPC de leitura com o ator recebido; erro do banco vira exceção tratável", async () => {
  const seen: Array<{ name: string; args: Record<string, unknown> }> = [];
  const spy: HistoryRpc = (name, args) => {
    seen.push({ name, args });
    return Promise.resolve({ data: null, error: { message: "HISTORY_INVALID_FILTERS", code: "P0001" } });
  };
  await assert.rejects(fetchSessionHistoryPage(spy, OPERATOR, { filters: { scope: "ENDED" }, limit: 25, offset: 0 }), /HISTORY_INVALID_FILTERS/);
  assert.deepEqual(seen, [{ name: "admin_session_history_list", args: { p_actor_id: OPERATOR, p_filters: { scope: "ENDED" }, p_limit: 25, p_offset: 0 } }]);

  admin.failRpc("admin_session_history_list", { code: "PGRST202", message: "PGRST202 Could not find the function public.admin_session_history_list" });
  await assert.rejects(load(MARCH), (error: Error) => {
    assert.match(historyLoadError(error).title, /ainda não está disponível/);
    return true;
  });
  const malformed: HistoryRpc = () => Promise.resolve({ data: { total: 1 }, error: null });
  await assert.rejects(fetchSessionHistoryPage(malformed, ADMIN, { filters: {}, limit: 25, offset: 0 }), /HISTORY_MALFORMED_RESPONSE/);
  admin.failFrom("admin_users", { message: "falha simulada" });
  await assert.rejects(fetchHistoryInstructorOptions(admin.client as never), /falha simulada/);
});

test("exclusão no banco: turma com histórico é recusada e o painel explica; sem histórico apaga; com reservas arquiva", async () => {
  const linked = await fx.makeSession(experienceId, { price: fx.uniquePrice() });
  await setInstructors(linked, 0, [{ userId: INSTRUCTOR }]);
  const failure = await admin.client.rpc("admin_delete_session", { p_actor_id: ADMIN, p_session_id: linked });
  assert.ok(failure.error, "a FK RESTRICT recusa");
  const mapped = adminMutationError(new Error(failure.error.message));
  assert.equal(mapped.status, 409);
  assert.match(mapped.message, /Histórico de Experiências/);
  assert.equal((await rows(`select 1 from public.sessions where id = $1::uuid`, [linked])).length, 1, "nada apagado");
  assert.equal((await rows(`select 1 from public.session_instructors where session_id = $1::uuid`, [linked])).length, 1, "histórico preservado");

  const plain = await fx.makeSession(experienceId, { price: fx.uniquePrice() });
  const deleted = await admin.client.rpc("admin_delete_session", { p_actor_id: ADMIN, p_session_id: plain });
  assert.equal(deleted.error, null);
  assert.equal((await rows(`select 1 from public.sessions where id = $1::uuid`, [plain])).length, 0, "sem histórico continua sendo apagada");

  // Turma encerrada com histórico: a saída sugerida (editar e mudar o status) funciona, pelo mesmo caminho do painel.
  const endedWithHistory = await sessionAt("2025-05-02T13:00:00Z");
  await setInstructors(endedWithHistory.session, 0, [{ userId: INSTRUCTOR }]);
  const refused = await admin.client.rpc("admin_delete_session", { p_actor_id: ADMIN, p_session_id: endedWithHistory.session });
  assert.equal(adminMutationError(new Error(refused.error?.message)).status, 409);
  const current = await one(`select experience_id, starts_at, duration_minutes, price_cents, capacity from public.sessions where id = $1::uuid`, [endedWithHistory.session]);
  for (const status of ["CANCELLED", "CLOSED"]) {
    const updated = await admin.client.rpc("admin_update_session", {
      p_actor_id: ADMIN, p_session_id: endedWithHistory.session, p_experience_id: current.experience_id, p_starts_at: current.starts_at,
      p_duration_minutes: current.duration_minutes, p_price_cents: current.price_cents, p_capacity: current.capacity, p_status: status, p_internal_notes: null,
    });
    assert.equal(updated.error, null, `turma encerrada pode virar ${status}`);
    assert.equal((await one(`select status::text as s from public.sessions where id = $1::uuid`, [endedWithHistory.session])).s, status);
  }
  assert.equal((await rows(`select 1 from public.session_instructors where session_id = $1::uuid and removed_at is null`, [endedWithHistory.session])).length, 1, "vínculo intacto");

  const booked = await fx.makeSession(experienceId, { price: fx.uniquePrice() });
  await fx.reserve(booked, 1);
  const archived = await admin.client.rpc("admin_delete_session", { p_actor_id: ADMIN, p_session_id: booked });
  assert.equal(archived.error, null);
  assert.equal((await rows(`select 1 from public.sessions where id = $1::uuid`, [booked])).length, 1, "com reservas continua sendo arquivada");
});

test("volume: 3.000 turmas e 6.000 reservas — uma chamada por página, tempo medido", async (t) => {
  const vol = await fullDatabase();
  const vfx = await rescheduleFixtures(async (sql, params = []) => (await vol.query(sql, params)).rows as Row[]);
  const template = await vfx.makeSession(vfx.IMERSAO.id, { price: vfx.uniquePrice(), capacity: 20 });
  const sample = await vfx.reserve(template, 2);
  const N = 3000;
  await vol.query(
    `insert into public.sessions (experience_id, starts_at, duration_minutes, price_cents, capacity, status)
     select $1::uuid, timestamptz '2025-01-01 12:00+00' + (g * interval '3 hours'), 90, 9900 + g, 12, 'CLOSED'
     from generate_series(1, $2::int) g`,
    [vfx.IMERSAO.id, N],
  );
  // Duas reservas confirmadas por turma, clonadas de uma real (com e sem check-in).
  const columns = ((await vol.query(
    `select string_agg(quote_ident(column_name), ', ' order by ordinal_position) as list from information_schema.columns
     where table_schema = 'public' and table_name = 'reservations' and is_generated = 'NEVER'`,
  )).rows[0] as { list: string }).list;
  await vol.query(
    `insert into public.reservations (${columns})
     select ${columns.split(", ").map((c) => `(c.rec).${c}`).join(", ")}
     from (
       select jsonb_populate_record(null::public.reservations, to_jsonb(r) || jsonb_build_object(
         'id', gen_random_uuid(), 'session_id', s.id, 'public_code', 'VOL' || lpad((row_number() over ())::text, 8, '0') || k,
         'idempotency_key', gen_random_uuid(), 'checkin_token', null,
         'checked_in_count', case when k = 1 then 2 else null end)) as rec
       from public.reservations r
       cross join (select id from public.sessions where price_cents between 9901 and 9900 + $2::int) s
       cross join generate_series(1, 2) k
       where r.id = $1::uuid
     ) c`,
    [sample.id, N],
  );
  const vrpc: HistoryRpc = (name, args) => createPgliteAdmin(vol).client.rpc(name, args);
  const timings: number[] = [];
  let first;
  for (const offset of [0, 1500, 2900]) {
    const started = performance.now();
    const page = await fetchSessionHistoryPage(vrpc, ADMIN, { filters: { scope: "ENDED" }, limit: 100, offset });
    timings.push(Math.round(performance.now() - started));
    first ??= page;
    assert.equal(page.rows.length, 100);
  }
  assert.ok(first && first.total >= N);
  assert.ok(first.kpis.confirmedParticipants >= N * 4);
  t.diagnostic(`PGlite, ${first.total} turmas encerradas: páginas 100 em ${timings.join(" / ")} ms (início, meio, fim)`);
  assert.ok(Math.max(...timings) < 20_000, "folga generosa: PGlite é bem mais lento que o Postgres de produção");
  await vol.close();
});

// --- Contratos de código-fonte ------------------------------------------------------

function walk(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = join(dir, name);
    return statSync(join(ROOT, path)).isDirectory() ? walk(path) : [path];
  });
}

/** O código sem comentários: comentário que explica o que não se faz não conta. */
function code(path: string) {
  return source(path).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
}

const PAGE = "app/admin/historico/page.tsx";
const HISTORY_FILES = [PAGE, "lib/admin/session-history.ts", "lib/admin/session-history-data.ts", ...walk("components/admin/history")];

test("rota: exige sessão de ADMIN/OPERATOR antes da flag; flag desligada responde 404", () => {
  const page = source(PAGE);
  const auth = page.indexOf("await requireAdmin()");
  const flag = page.indexOf("if (!isSessionHistoryAdminEnabled()) notFound();");
  assert.ok(auth > 0 && flag > auth, "requireAdmin, depois a flag");
  assert.ok(page.indexOf("await searchParams") > flag, "nada é lido antes das portas");
  assert.match(page, /const actorId = context\.profile\.userId;/, "ator vem da sessão do servidor");
  assert.match(page, /export const dynamic = "force-dynamic";/, "sem cache compartilhado");
  assert.match(source("app/admin/layout.tsx"), /export const dynamic = "force-dynamic";/);
  assert.doesNotMatch(page, /params\.(ator|actor|userId)|p_actor_id/, "nunca da URL");
  // requireAdmin manda instrutor para a área dele e quem não tem acesso ativo para o login.
  const authSource = source("lib/admin/auth.ts");
  assert.match(authSource, /if \(staff\) redirect\(`\$\{INSTRUCTOR_HOME\}\?acesso=negado`\);\s*redirect\("\/login"\);/);
  assert.match(authSource, /if \(!membership\?\.is_active \|\| !isStaffRole\(membership\.role\)\)/);
});

test("menu: item depois da Lista de Presença, só com a flag; o layout passa a flag do servidor", () => {
  const shell = source("components/admin/admin-shell.tsx");
  assert.match(shell, /item\.href === "\/admin\/presenca" && historyEnabled\s*\?\s*\[item, \{ href: "\/admin\/historico", label: "Histórico de Experiências", icon: History, document: true \}\]/);
  assert.match(shell, /historyEnabled = false/, "desligado por padrão");
  assert.match(source("app/admin/layout.tsx"), /historyEnabled=\{isSessionHistoryAdminEnabled\(\)\}/);
  assert.match(source(".env.example"), /# SESSION_HISTORY_ADMIN_ENABLED=true/, "documentada e comentada");
});

test("acesso só pelas RPCs da F1: nenhuma tabela do histórico, nenhum lote, service role só no servidor (F3)", () => {
  const data = code("lib/admin/session-history-data.ts");
  // F2 só lia a lista; a F3 acrescenta detalhe, elegíveis e as três escritas avulsas — e nada de lote.
  assert.deepEqual(
    [...data.matchAll(/(?:rpc|call)\((?:rpc, )?"([a-z_]+)"/g)].map((m) => m[1]),
    ["admin_session_history_list", "admin_session_history_detail", "admin_session_history_eligible_instructors", "admin_session_instructors_set", "admin_session_outcome_record", "admin_session_notes_update"],
  );
  assert.match(data, /from\("admin_users"\)\.select\("user_id, display_name, role, is_active"\)/);
  assert.doesNotMatch(data, /email/);
  for (const file of [...HISTORY_FILES, "lib/admin/session-history-detail.ts", "lib/admin/session-history-handlers.ts", "lib/admin/session-history-route.ts", ...walk("app/api/admin/session-history"), "app/admin/historico/[sessionId]/page.tsx"]) {
    const text = code(file);
    assert.doesNotMatch(text, /\.(insert|update|upsert|delete)\(/, `${file}: sem escrita direta em tabela`);
    assert.doesNotMatch(text, /from\("session_(instructors|operational_records|operational_snapshots|operational_snapshot_items)"\)/, `${file}: sem tabela direta`);
    assert.doesNotMatch(text, /admin_session_(instructors_batch|outcome_batch)|expire_pre_reservations/, `${file}: nenhum lote nem expiração`);
    assert.doesNotMatch(text, /SUPABASE_SERVICE_ROLE|service_role/i, `${file}: segredo não aparece`);
  }
  for (const file of walk("components/admin/history")) {
    const text = source(file);
    if (text.startsWith('"use client"')) {
      assert.doesNotMatch(text, /session-history-data|session-history-handlers|supabase/, `${file}: componente de cliente não importa o servidor`);
    }
  }
  assert.doesNotMatch(source(PAGE), /^"use client"/);
});

test("tela: lista sem botão próprio, links só para o detalhe, sem dado de cliente (F3)", () => {
  const list = source("components/admin/history/history-list.tsx");
  const indicators = source("components/admin/history/history-indicators.tsx");
  assert.doesNotMatch(indicators, /<button|<Link|href=/, "indicadores só exibem");
  assert.doesNotMatch(list, /<button|<Link/, "a lista não tem botão; o editor vem de fora (instructorActions)");
  for (const match of list.matchAll(/href=\{([^}]+)\}/g)) assert.equal(match[1], "detailHref(row)", "link só para o detalhe");
  for (const text of [list, indicators, source("components/admin/history/history-results.tsx"), source("components/admin/history/instructor-quick-edit.tsx")]) {
    assert.doesNotMatch(text, /fullName|holderName|holderPhone|phone|email|cpf|telefone/i);
  }
  const page = source(PAGE);
  for (const match of page.matchAll(/href=\{([^}]+)\}/g)) {
    assert.match(match[1], /SESSION_HISTORY_PATH|INSTRUCTOR_REPORT_PATH|SESSION_HISTORY_(BATCH|RECOVERY)_PATH|historyHref\(/, `link só para a própria lista: ${match[1]}`);
  }
  const filters = source("components/admin/history/history-filters.tsx");
  assert.equal((filters.match(/<button/g) ?? []).length, 1, "só o botão de aplicar filtros");
  assert.match(filters, /method="get"/);
});
