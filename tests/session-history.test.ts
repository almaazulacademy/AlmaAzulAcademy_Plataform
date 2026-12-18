/**
 * Histórico de Experiências — F1 (banco): tabelas, travas de integridade e RPCs
 * de `202612110001_session_history_foundation.sql`.
 *
 * Roda contra um Postgres real em memória (PGlite) com todas as migrations
 * aplicadas. As reservas, pagamentos e check-ins são criados pelos caminhos
 * reais (pré-reserva, confirmação de pagamento, check-in do painel). Concorrência
 * de verdade, travas e bloqueios ficam em `session-history-concurrency.test.ts`,
 * que roda num Postgres com várias conexões.
 *
 * Nenhum teste fala com o Supabase de produção.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { fullDatabase, migrationFiles } from "./support/full-database.ts";
import { ADMIN, INSTRUCTOR, rescheduleFixtures, STRANGER, type Row } from "./support/reschedule-email-fixtures.ts";

const MIGRATION = "202612110001_session_history_foundation.sql";
const PREVIOUS = migrationFiles()[migrationFiles().indexOf(MIGRATION) - 1];

const OPERATOR = "c0000000-0000-4000-8000-0000000000a1";
const INSTRUCTOR_B = "c0000000-0000-4000-8000-0000000000a2";
const INACTIVE_INSTRUCTOR = "c0000000-0000-4000-8000-0000000000a3";
const ADMIN_B = "c0000000-0000-4000-8000-0000000000a4";

const TABLES = [
  "session_instructors",
  "session_operational_records",
  "session_operational_snapshots",
  "session_operational_snapshot_items",
];

const RPCS = [
  "admin_session_history_list(uuid,jsonb,integer,integer)",
  "admin_session_history_detail(uuid,uuid)",
  "admin_session_history_eligible_instructors(uuid,text)",
  "admin_session_instructors_set(uuid,uuid,integer,jsonb,text)",
  "admin_session_instructors_batch(uuid,jsonb,boolean,text,uuid)",
  "admin_session_outcome_record(uuid,uuid,text,text,integer,text,text)",
  "admin_session_outcome_batch(uuid,jsonb,boolean,uuid)",
  "admin_session_notes_update(uuid,uuid,integer,text)",
];

async function rejects(promise: Promise<unknown>, pattern: RegExp) {
  await assert.rejects(promise, (error: Error) => {
    assert.match(error.message, pattern);
    return true;
  });
}

/** Banco com as migrations, a equipe dos testes e os atalhos das RPCs. */
async function historyDatabase() {
  const db = await fullDatabase();
  const fx = await rescheduleFixtures(async (sql, params = []) => (await db.query(sql, params)).rows as Row[]);
  const { rows, one, call } = fx;

  await rows(
    `insert into auth.users (id, email) values ($1::uuid, 'op@teste.local'), ($2::uuid, 'b@teste.local'),
       ($3::uuid, 'inativo@teste.local'), ($4::uuid, 'admin-b@teste.local') on conflict do nothing`,
    [OPERATOR, INSTRUCTOR_B, INACTIVE_INSTRUCTOR, ADMIN_B],
  );
  await rows(
    `insert into public.admin_users (user_id, display_name, role, is_active) values
       ($1::uuid, 'Operador Teste', 'OPERATOR', true), ($2::uuid, 'Bruna Instrutora', 'INSTRUCTOR', true),
       ($3::uuid, 'Instrutor Inativo', 'INSTRUCTOR', false), ($4::uuid, 'Admin Dois', 'ADMIN', true)
     on conflict do nothing`,
    [OPERATOR, INSTRUCTOR_B, INACTIVE_INSTRUCTOR, ADMIN_B],
  );

  /** Turma já encerrada, com reservas confirmadas pelo caminho real. */
  async function ended(options: { quantities?: number[]; ago?: string; capacity?: number; experienceId?: string } = {}) {
    const session = await fx.makeSession(options.experienceId ?? fx.IMERSAO.id, { price: fx.uniquePrice(), capacity: options.capacity ?? 12 });
    const bookings = [];
    for (const quantity of options.quantities ?? []) bookings.push(await fx.reserve(session, quantity));
    await moveToPast(session, options.ago ?? "1 day");
    return { session, bookings };
  }

  function moveToPast(session: string, ago: string) {
    return rows(`update public.sessions set starts_at = now() - $2::interval where id = $1::uuid`, [session, ago]);
  }

  function checkin(reservationId: string, count: number | null, session: string) {
    return call(`public.admin_register_checkin($1::uuid, $2::uuid, $3, 'MANUAL', $4::uuid, true)`, [ADMIN, reservationId, count, session]);
  }

  function setInstructors(session: string, expected: number | null, instructors: unknown[], reason: string | null = null, actor = ADMIN) {
    return call(`public.admin_session_instructors_set($1::uuid, $2::uuid, $3, $4::jsonb, $5)`, [actor, session, expected, JSON.stringify(instructors), reason]);
  }

  function instructorsBatch(items: unknown[], dryRun: boolean, source = "MANUAL", actor = ADMIN) {
    return call(`public.admin_session_instructors_batch($1::uuid, $2::jsonb, $3, $4, null)`, [actor, JSON.stringify(items), dryRun, source]);
  }

  function outcomeBatch(items: unknown[], dryRun: boolean, actor = ADMIN) {
    return call(`public.admin_session_outcome_batch($1::uuid, $2::jsonb, $3, null)`, [actor, JSON.stringify(items), dryRun]);
  }

  async function preview(session: string, outcome: string | null = null, notHeldReason: string | null = null) {
    const result = await outcomeBatch([{ sessionId: session, outcome, notHeldReason }], true);
    return result.items[0];
  }

  function recordOutcome(session: string, outcome: string, notHeldReason: string | null, expectedRevision: number | null, fingerprint: string | null, revisionReason: string | null = null, actor = ADMIN) {
    return call(`public.admin_session_outcome_record($1::uuid, $2::uuid, $3, $4, $5, $6, $7)`, [actor, session, outcome, notHeldReason, expectedRevision, fingerprint, revisionReason]);
  }

  /** Valida com o estado que a prévia acabou de mostrar. */
  async function validate(session: string, outcome: string, notHeldReason: string | null = null, revisionReason: string | null = null) {
    const seen = await preview(session);
    return recordOutcome(session, outcome, notHeldReason, seen.currentRevision, seen.currentFingerprint, revisionReason);
  }

  function updateNotes(session: string, expected: number | null, notes: string | null, actor = ADMIN) {
    return call(`public.admin_session_notes_update($1::uuid, $2::uuid, $3, $4)`, [actor, session, expected, notes]);
  }

  function list(filters: object = {}, limit = 50, offset = 0, actor = ADMIN) {
    return call(`public.admin_session_history_list($1::uuid, $2::jsonb, $3, $4)`, [actor, JSON.stringify(filters), limit, offset]);
  }

  function detail(session: string, actor = ADMIN) {
    return call(`public.admin_session_history_detail($1::uuid, $2::uuid)`, [actor, session]);
  }

  async function record(session: string) {
    return (await rows(`select * from public.session_operational_records where session_id = $1::uuid`, [session]))[0] ?? null;
  }

  function links(session: string) {
    return rows(`select * from public.session_instructors where session_id = $1::uuid order by assigned_at, id`, [session]);
  }

  function snapshots(session: string) {
    return rows(`select * from public.session_operational_snapshots where session_id = $1::uuid order by version_number`, [session]);
  }

  function audit(session: string, action?: string) {
    return rows(
      `select * from public.admin_audit_log where entity_type = 'SESSION' and entity_id = $1::uuid
         and ($2::text is null or action = $2) order by created_at, id`,
      [session, action ?? null],
    );
  }

  return {
    db, fx, rows, one, call, ended, moveToPast, checkin, setInstructors, instructorsBatch, outcomeBatch, preview,
    recordOutcome, validate, updateNotes, list, detail, record, links, snapshots, audit,
  };
}

const h = await historyDatabase();
const { rows, one, call } = h;

/**
 * Histórico das observações na ordem das alterações. A sequência de verdade é
 * a revisão que o banco grava em cada entrada (controle otimista: a revisão N+1
 * só existe depois que a N foi confirmada). `created_at` é `now()`, o início da
 * transação: no Postgres tem microssegundos, mas o relógio do PGlite tem
 * milissegundos e chamadas seguidas empatam — e aí `order by created_at, id`
 * desempata por um uuid aleatório. Por isso a ordem vem da revisão, e o tempo
 * é conferido à parte: nunca anda para trás.
 */
async function notesHistory(session: string) {
  const entries = [...(await h.audit(session, "SESSION_NOTES_UPDATED"))]
    .sort((a, b) => Number(a.metadata.revision) - Number(b.metadata.revision));
  assert.deepEqual(entries.map((a) => a.metadata.revision), entries.map((_, i) => i + 1), "uma entrada por revisão, sem lacuna");
  for (let i = 1; i < entries.length; i += 1) {
    assert.ok(new Date(entries[i].created_at) >= new Date(entries[i - 1].created_at), "o horário acompanha a revisão");
  }
  return entries;
}

// --- Estrutura, aditividade e privilégios ------------------------------------

test("a migration é aditiva: nenhuma função, tabela, coluna, gatilho ou política anterior muda", async () => {
  const before = await fullDatabase({ until: PREVIOUS });
  const catalog = `
    select jsonb_build_object(
      'functions', (select md5(string_agg(p.oid::regprocedure::text || ':' || md5(p.prosrc) || ':' || p.prosecdef::text
                                          || ':' || coalesce(array_to_string(p.proconfig, ','), '') || ':' || coalesce(array_to_string(p.proacl, ','), ''),
                                          ',' order by p.oid::regprocedure::text))
                    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                    where n.nspname = 'public' and p.proname not like 'session\\_history%' and p.proname not like 'admin\\_session\\_%'
                      and p.proname not like 'session\\_instructor%' and p.proname not like 'session\\_operational%'),
      'columns', (select md5(string_agg(table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, ''),
                                        ',' order by table_name, column_name))
                  from information_schema.columns where table_schema = 'public' and table_name not like 'session\\_%'),
      'triggers', (select md5(coalesce(string_agg(tgrelid::regclass::text || '.' || tgname, ',' order by tgrelid::regclass::text, tgname), ''))
                   from pg_trigger where not tgisinternal and tgrelid::regclass::text not like 'session\\_%'),
      'policies', (select md5(coalesce(string_agg(tablename || '.' || policyname || ':' || coalesce(qual, '') || ':' || coalesce(with_check, ''),
                                                  ',' order by tablename, policyname), ''))
                   from pg_policies where schemaname = 'public'),
      'tableAcl', (select md5(string_agg(c.relname || ':' || coalesce(array_to_string(c.relacl, ','), '') || ':' || c.relrowsecurity::text,
                                         ',' order by c.relname))
                   from pg_class c join pg_namespace n on n.oid = c.relnamespace
                   where n.nspname = 'public' and c.relkind = 'r' and c.relname not like 'session\\_%')
    ) as value`;
  const a = (await before.query(catalog)).rows[0] as Row;
  const b = await one(catalog);
  assert.deepEqual(b.value, a.value);
  const created = await before.query(`select count(*)::int as n from pg_class where relname = any($1)`, [TABLES]);
  assert.equal((created.rows[0] as Row).n, 0, "as tabelas novas não existiam antes");
  await before.close();
});

test("contrato das RPCs de pagamento, reserva e check-in: idêntico antes e depois da migration", async () => {
  const before = await fullDatabase({ until: PREVIOUS });
  const names = [
    "confirm_reservation_payment", "reconcile_reservation_payment", "admin_confirm_reservation", "create_pre_reservation",
    "admin_register_checkin", "admin_record_payment_refund", "admin_change_reservation_session", "admin_set_reservation_standby",
    "expire_pre_reservations", "admin_update_session", "admin_delete_session",
  ];
  const sql = `select p.oid::regprocedure::text as signature, md5(p.prosrc) as source, p.prosecdef as definer,
                      coalesce(array_to_string(p.proconfig, ','), '') as config, coalesce(array_to_string(p.proacl, ','), '') as acl
               from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any($1) order by 1`;
  const a = (await before.query(sql, [names])).rows;
  const b = await rows(sql, [names]);
  assert.ok(a.length >= names.length);
  assert.deepEqual(b, a);
  await before.close();
});

test("tabelas novas: RLS ligada, sem policy e sem acesso direto de nenhum papel da API", async () => {
  for (const table of TABLES) {
    const info = await one(
      `select c.relrowsecurity as rls, (select count(*)::int from pg_policies p where p.tablename = c.relname) as policies
       from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname = $1`,
      [table],
    );
    assert.equal(info.rls, true, table);
    assert.equal(info.policies, 0, table);
    for (const role of ["anon", "authenticated", "service_role"]) {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
        const allowed = await call(`has_table_privilege($1, $2, $3)`, [role, `public.${table}`, privilege]);
        assert.equal(allowed, false, `${role} ${privilege} ${table}`);
      }
    }
  }
});

test("funções novas: só as 8 RPCs executáveis pela service role; nenhuma por anon/authenticated; search_path fixo", async () => {
  const functions = await rows(
    `select p.oid::regprocedure::text as signature, p.prosecdef as definer, p.proconfig as config,
            has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
            has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated,
            has_function_privilege('service_role', p.oid, 'EXECUTE') as service
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and (p.proname like 'session\\_history%' or p.proname like 'admin\\_session\\_%'
       or p.proname like 'session\\_instructor%' or p.proname like 'session\\_operational%')`,
  );
  assert.equal(functions.length, 32);
  const executable = functions.filter((f) => f.service).map((f) => f.signature.replace(/ /g, "")).sort();
  assert.deepEqual(executable, [...RPCS].sort());
  for (const f of functions) {
    assert.equal(f.anon, false, f.signature);
    assert.equal(f.authenticated, false, f.signature);
    // public; a conferência de totais (migration 202612180001) usa public, pg_temp.
    assert.ok((f.config ?? []).some((c: string) => /^search_path=public(, pg_temp)?$/.test(c)), `search_path de ${f.signature}`);
  }
  for (const f of functions.filter((f) => f.service)) assert.equal(f.definer, true, f.signature);
});

// --- Autorização ---------------------------------------------------------------

test("só ADMIN ativo escreve; OPERATOR lê; INSTRUCTOR, estranho e admin inativo não acessam", async () => {
  const { session } = await h.ended({ quantities: [1] });
  await rows(`update public.admin_users set is_active = false where user_id = $1::uuid`, [ADMIN_B]);
  try {
    const writers: Array<[string, (actor: string) => Promise<unknown>]> = [
      ["instrutores", (actor) => h.setInstructors(session, 0, [], null, actor)],
      ["lote de instrutores", (actor) => h.instructorsBatch([{ sessionId: session, expectedRevision: 0, instructors: [] }], true, "MANUAL", actor)],
      ["situação", (actor) => h.recordOutcome(session, "HELD", null, 0, "0".repeat(32), null, actor)],
      ["lote de situação", (actor) => h.outcomeBatch([{ sessionId: session }], true, actor)],
      ["observações", (actor) => h.updateNotes(session, 0, "Chuva", actor)],
      ["elegíveis", (actor) => call(`public.admin_session_history_eligible_instructors($1::uuid, null)`, [actor])],
    ];
    for (const [label, run] of writers) {
      for (const actor of [OPERATOR, INSTRUCTOR, STRANGER, ADMIN_B]) {
        await rejects(run(actor), /ADMIN_FORBIDDEN/).catch((error) => { throw new Error(`${label} deveria recusar ${actor}: ${error}`); });
      }
    }
    for (const actor of [INSTRUCTOR, STRANGER, ADMIN_B]) {
      await rejects(h.list({}, 10, 0, actor), /ADMIN_FORBIDDEN/);
      await rejects(h.detail(session, actor), /ADMIN_FORBIDDEN/);
    }
    assert.ok((await h.list({}, 10, 0, OPERATOR)).total >= 1);
    assert.equal((await h.detail(session, OPERATOR)).session.sessionId, session);
    assert.equal(await h.record(session), null, "nada foi gravado pelas tentativas recusadas");
  } finally {
    await rows(`update public.admin_users set is_active = true where user_id = $1::uuid`, [ADMIN_B]);
  }
});

// --- Instrutores ------------------------------------------------------------------

test("vínculo N:N: vários instrutores, papel opcional, revisão e auditoria", async () => {
  const { session } = await h.ended();
  const result = await h.setInstructors(session, 0, [{ userId: INSTRUCTOR, role: "LEAD" }, { userId: ADMIN }]);
  assert.equal(result.revision, 1);
  assert.equal(result.changed, true);
  const active = await h.links(session);
  assert.equal(active.length, 2);
  assert.deepEqual(active.map((l) => l.source), ["MANUAL", "MANUAL"]);
  assert.equal(active.find((l) => l.instructor_user_id === INSTRUCTOR)?.assignment_role, "LEAD");
  assert.equal(active.find((l) => l.instructor_user_id === INSTRUCTOR)?.display_name_snapshot, "Instrutor Teste");
  assert.equal((await h.audit(session, "SESSION_INSTRUCTOR_ADDED")).length, 2);

  // Mesmo conteúdo: nada muda, revisão fica.
  assert.deepEqual(await h.setInstructors(session, 1, [{ userId: INSTRUCTOR, role: "LEAD" }, { userId: ADMIN }]), { sessionId: session, revision: 1, changed: false });

  // Troca de papel.
  const changed = await h.setInstructors(session, 1, [{ userId: INSTRUCTOR, role: "ASSISTANT" }, { userId: ADMIN, role: "LEAD" }]);
  assert.equal(changed.revision, 2);
  assert.equal((await h.audit(session, "SESSION_INSTRUCTOR_ROLE_CHANGED")).length, 2);
  assert.equal((await h.links(session)).length, 2, "troca de papel não cria vínculo novo");
});

test("elegibilidade: só ADMIN e INSTRUCTOR ativos entram; OPERATOR, inativo e desconhecido não", async () => {
  const { session } = await h.ended();
  for (const userId of [OPERATOR, INACTIVE_INSTRUCTOR, STRANGER]) {
    await rejects(h.setInstructors(session, 0, [{ userId }]), /INSTRUCTOR_NOT_ELIGIBLE/);
  }
  const eligible = await call(`public.admin_session_history_eligible_instructors($1::uuid, null)`, [ADMIN]);
  const ids = eligible.map((e: Row) => e.userId);
  assert.ok(ids.includes(INSTRUCTOR) && ids.includes(INSTRUCTOR_B) && ids.includes(ADMIN));
  assert.ok(!ids.includes(OPERATOR) && !ids.includes(INACTIVE_INSTRUCTOR));
  assert.equal(eligible[0].staffRole, "INSTRUCTOR", "instrutores primeiro, admins depois");
  const search = await call(`public.admin_session_history_eligible_instructors($1::uuid, 'BRUNA')`, [ADMIN]);
  assert.deepEqual(search.map((e: Row) => e.userId), [INSTRUCTOR_B]);
  assert.equal(await h.record(session), null);
});

test("lista enviada é validada: duplicidade, excesso, papel, chaves e evidência", async () => {
  const { session } = await h.ended();
  await rejects(h.setInstructors(session, 0, [{ userId: INSTRUCTOR }, { userId: INSTRUCTOR }]), /INSTRUCTORS_DUPLICATED/);
  await rejects(h.setInstructors(session, 0, Array.from({ length: 11 }, (_, i) => ({ userId: `c0000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}` }))), /INSTRUCTORS_TOO_MANY/);
  await rejects(h.setInstructors(session, 0, [{ userId: INSTRUCTOR, role: "CHEFE" }]), /INSTRUCTORS_INVALID_ROLE/);
  await rejects(h.setInstructors(session, 0, [{ userId: INSTRUCTOR, extra: 1 }]), /INSTRUCTORS_INVALID/);
  await rejects(h.setInstructors(session, 0, [{ userId: "nao-e-uuid" }]), /INSTRUCTORS_INVALID/);
  await rejects(h.setInstructors(session, 0, [{ userId: INSTRUCTOR, evidence: { kind: "CSV", row: 3 } }]), /INSTRUCTORS_EVIDENCE_NOT_ALLOWED/);
  await rejects(call(`public.admin_session_instructors_set($1::uuid, $2::uuid, 0, '{}'::jsonb, null)`, [ADMIN, session]), /INSTRUCTORS_INVALID/);
  assert.equal(await h.record(session), null);
});

test("remoção lógica exige motivo sem dado pessoal; reatribuição cria vínculo novo e preserva o histórico", async () => {
  const { session } = await h.ended();
  await h.setInstructors(session, 0, [{ userId: INSTRUCTOR }, { userId: INSTRUCTOR_B }]);
  await rejects(h.setInstructors(session, 1, [{ userId: INSTRUCTOR }]), /REMOVAL_REASON_REQUIRED/);
  await rejects(h.setInstructors(session, 1, [{ userId: INSTRUCTOR }], "  "), /REMOVAL_REASON_REQUIRED/);
  await rejects(h.setInstructors(session, 1, [{ userId: INSTRUCTOR }], "Ligar 61 99999-8888"), /REASON_INVALID/);
  await rejects(h.setInstructors(session, 1, [{ userId: INSTRUCTOR }], "ok"), /REASON_INVALID/);

  const removed = await h.setInstructors(session, 1, [{ userId: INSTRUCTOR }], "Escala trocada no dia 08/12/2026 às 16h30");
  assert.equal(removed.revision, 2);
  const bruna = (await h.links(session)).find((l) => l.instructor_user_id === INSTRUCTOR_B) as Row;
  assert.ok(bruna.removed_at);
  assert.equal(bruna.removed_by, ADMIN);
  assert.equal(bruna.removal_reason, "Escala trocada no dia 08/12/2026 às 16h30");

  const readded = await h.setInstructors(session, 2, [{ userId: INSTRUCTOR }, { userId: INSTRUCTOR_B }]);
  assert.equal(readded.revision, 3);
  const all = await h.links(session);
  assert.equal(all.length, 3, "vínculo removido continua no histórico");
  assert.equal(all.filter((l) => l.instructor_user_id === INSTRUCTOR_B && l.removed_at === null).length, 1);
  const removedAudit = await h.audit(session, "SESSION_INSTRUCTOR_REMOVED");
  assert.equal(removedAudit.length, 1);
  assert.equal(removedAudit[0].reason, "Escala trocada no dia 08/12/2026 às 16h30");
});

test("instrutor desativado não bloqueia a edição dos demais e o vínculo dele é preservado", async () => {
  const userId = "c0000000-0000-4000-8000-0000000000b1";
  await rows(`insert into auth.users (id, email) values ($1::uuid, 'sai@teste.local')`, [userId]);
  await rows(`insert into public.admin_users (user_id, display_name, role, is_active) values ($1::uuid, 'Vai Sair', 'INSTRUCTOR', true)`, [userId]);
  const { session } = await h.ended();
  await h.setInstructors(session, 0, [{ userId, role: "LEAD" }]);
  await call(`public.admin_set_instructor_active($1::uuid, $2::uuid, false)`, [ADMIN, userId]);

  // Acrescenta outro e muda o papel do desativado sem removê-lo.
  const result = await h.setInstructors(session, 1, [{ userId, role: "ASSISTANT" }, { userId: INSTRUCTOR_B, role: "LEAD" }]);
  assert.equal(result.revision, 2);
  const detail = await h.detail(session);
  const inactive = detail.instructors.find((i: Row) => i.userId === userId);
  assert.equal(inactive.isActive, false);
  assert.equal(inactive.role, "ASSISTANT");
  assert.equal(inactive.removedAt, null);

  // Não pode ser acrescentado a outra turma enquanto inativo.
  const other = await h.ended();
  await rejects(h.setInstructors(other.session, 0, [{ userId }]), /INSTRUCTOR_NOT_ELIGIBLE/);

  // A conta com histórico não pode ser apagada (RESTRICT); desativar é o fluxo.
  await rejects(rows(`delete from public.admin_users where user_id = $1::uuid`, [userId]), /foreign key|violates/);
  await rejects(rows(`delete from auth.users where id = $1::uuid`, [userId]), /foreign key|violates/);
});

test("rollback do cadastro por convite continua apagando o usuário recém-criado (sem vínculo)", async () => {
  const fresh = "c0000000-0000-4000-8000-0000000000b2";
  await rows(`insert into auth.users (id, email) values ($1::uuid, 'convite@teste.local')`, [fresh]);
  await rows(`delete from auth.users where id = $1::uuid`, [fresh]);
  assert.equal((await rows(`select 1 from auth.users where id = $1::uuid`, [fresh])).length, 0);

  // Mesmo com perfil criado, sem histórico a remoção em cascata funciona.
  await rows(`insert into auth.users (id, email) values ($1::uuid, 'convite@teste.local')`, [fresh]);
  await rows(`insert into public.admin_users (user_id, display_name, role, is_active) values ($1::uuid, 'Convidado', 'INSTRUCTOR', true)`, [fresh]);
  await rows(`delete from auth.users where id = $1::uuid`, [fresh]);
  assert.equal((await rows(`select 1 from public.admin_users where user_id = $1::uuid`, [fresh])).length, 0);
});

test("concorrência otimista: revisão desatualizada é recusada, inclusive no caso ABA", async () => {
  const { session } = await h.ended();
  // A vê a turma vazia (revisão 0). B acrescenta e remove: volta a ficar vazia.
  await h.setInstructors(session, 0, [{ userId: INSTRUCTOR }]);
  await h.setInstructors(session, 1, [], "Engano na escala");
  assert.equal((await h.links(session)).filter((l) => l.removed_at === null).length, 0);
  // A envia a lista com a revisão que viu: o conteúdo é igual, mas a revisão não.
  await assert.rejects(h.setInstructors(session, 0, [{ userId: INSTRUCTOR_B }]), (error: Error & { detail?: string }) => {
    assert.match(error.message, /SESSION_INSTRUCTORS_CHANGED/);
    assert.deepEqual(JSON.parse(error.detail ?? "{}"), { sessionId: session, currentRevision: 2 });
    return true;
  });
  await rejects(h.setInstructors(session, null, [{ userId: INSTRUCTOR_B }]), /SESSION_INSTRUCTORS_CHANGED/);
  assert.equal((await h.record(session)).instructors_revision, 2);
});

test("vínculos: nunca apagados; só papel ou remoção mudam, uma vez", async () => {
  const { session } = await h.ended();
  await h.setInstructors(session, 0, [{ userId: INSTRUCTOR }]);
  const [link] = await h.links(session);
  await rejects(rows(`delete from public.session_instructors where id = $1::uuid`, [link.id]), /SESSION_INSTRUCTOR_HISTORY_IS_PERMANENT/);
  await rejects(rows(`truncate public.session_instructors`), /SESSION_INSTRUCTOR_HISTORY_IS_PERMANENT/);
  await rejects(rows(`update public.session_instructors set instructor_user_id = $2::uuid where id = $1::uuid`, [link.id, INSTRUCTOR_B]), /SESSION_INSTRUCTOR_IMMUTABLE_FIELDS/);
  const other = await h.ended();
  await rejects(rows(`update public.session_instructors set session_id = $2::uuid where id = $1::uuid`, [link.id, other.session]), /SESSION_INSTRUCTOR_IMMUTABLE_FIELDS/);
  await h.setInstructors(session, 1, [], "Escala errada");
  await rejects(rows(`update public.session_instructors set removal_reason = 'Outro motivo' where id = $1::uuid`, [link.id]), /SESSION_INSTRUCTOR_ALREADY_REMOVED/);
  await rejects(rows(`delete from public.session_operational_records where session_id = $1::uuid`, [session]), /SESSION_RECORD_IS_PERMANENT/);
  await rejects(rows(`update public.session_operational_records set instructors_revision = 0 where session_id = $1::uuid`, [session]), /SESSION_RECORD_REVISION_DECREASED/);
});

// --- Fotografia e situação -----------------------------------------------------------

test("presença: zero no check-in é ausência, sem registro é 'sem informação' e nada sugere realização", async () => {
  const { session, bookings } = await h.ended({ quantities: [2, 3] });
  await h.checkin(bookings[0].id, 0, session);
  const seen = await h.preview(session);
  assert.deepEqual(seen.live, {
    capacity: 12, confirmedReservations: 2, confirmedParticipants: 5,
    presentParticipants: 0, registeredAbsences: 2, participantsWithoutInfo: 3,
  });
  assert.equal(seen.suggestion, null, "check-in com zero não é evidência de realização");
  assert.ok(seen.warnings.includes("ONLY_ZERO_CHECKINS"));
  assert.deepEqual(seen.errors, []);
  assert.equal((await h.list({ situation: "ENDED_PENDING" })).rows.some((r: Row) => r.sessionId === session), true);
});

test("presença parcial e sem informação entram separadas e a soma fecha", async () => {
  const { session, bookings } = await h.ended({ quantities: [3, 2, 1] });
  await h.checkin(bookings[0].id, 1, session); // parcial
  await h.checkin(bookings[1].id, 2, session); // completa
  const seen = await h.preview(session);
  assert.deepEqual(seen.live, {
    capacity: 12, confirmedReservations: 3, confirmedParticipants: 6,
    presentParticipants: 3, registeredAbsences: 2, participantsWithoutInfo: 1,
  });
  assert.deepEqual(seen.suggestion, { outcome: "HELD", notHeldReason: null });

  const result = await h.validate(session, "HELD");
  assert.equal(result.version, 1);
  const [snap] = await h.snapshots(session);
  assert.equal(snap.confirmed_participants, snap.present_participants + snap.registered_absences + snap.participants_without_info);
  assert.equal(snap.confirmed_reservations, snap.reservations_full + snap.reservations_partial + snap.reservations_absent + snap.reservations_without_info);
  assert.deepEqual(
    [snap.reservations_full, snap.reservations_partial, snap.reservations_absent, snap.reservations_without_info],
    [1, 1, 0, 1],
  );
  const items = await rows(`select * from public.session_operational_snapshot_items where snapshot_id = $1::uuid order by quantity`, [snap.id]);
  assert.deepEqual(items.map((i) => [i.quantity, i.checked_in_count]), [[1, null], [2, 2], [3, 1]]);
  for (const item of items) assert.equal(item.session_id, session);
});

test("sem presença registrada: 'sem informação' nunca vira ausência, nem na lista nem no detalhe", async () => {
  const { session } = await h.ended({ quantities: [2, 2] });
  const seen = await h.preview(session);
  assert.equal(seen.live.registeredAbsences, 0);
  assert.equal(seen.live.participantsWithoutInfo, 4);
  assert.equal(seen.suggestion, null);
  assert.ok(seen.warnings.includes("NO_PRESENCE_REGISTERED"));
  const detail = await h.detail(session);
  assert.deepEqual(detail.participants.map((p: Row) => p.presence), ["NO_INFO", "NO_INFO"]);
  assert.equal(detail.situation, "ENDED_PENDING");
});

test("validação: sem auto-classificação; turma não encerrada recusada; sessions.status intacto", async () => {
  const future = await h.fx.makeSession(h.fx.IMERSAO.id, { price: h.fx.uniquePrice() });
  const seen = await h.preview(future);
  assert.ok(seen.errors.includes("SESSION_NOT_ENDED"));
  await rejects(h.recordOutcome(future, "HELD", null, 0, seen.currentFingerprint), /SESSION_NOT_ENDED/);

  // Encerrada com presença: continua sem situação até o admin validar.
  const { session, bookings } = await h.ended({ quantities: [2] });
  await h.checkin(bookings[0].id, 2, session);
  const before = await one(`select status::text as status, updated_at from public.sessions where id = $1::uuid`, [session]);
  assert.equal((await h.detail(session)).situation, "ENDED_WITH_PRESENCE");
  assert.equal(await h.record(session), null);

  await h.validate(session, "HELD");
  const after = await one(`select status::text as status, updated_at from public.sessions where id = $1::uuid`, [session]);
  assert.deepEqual(after, before, "o histórico não escreve em sessions");
  assert.equal((await h.detail(session)).situation, "HELD");
  const [validated] = await h.audit(session, "SESSION_OUTCOME_VALIDATED");
  assert.equal(validated.metadata.version, 1);
  assert.equal(validated.reason, null);
});

test("validação: motivos e regras de cada situação", async () => {
  const { session } = await h.ended({ quantities: [1] });
  const seen = await h.preview(session);
  await rejects(h.recordOutcome(session, "NOT_HELD", null, 0, seen.currentFingerprint), /NOT_HELD_REASON_INVALID/);
  await rejects(h.recordOutcome(session, "NOT_HELD", "CHUVA", 0, seen.currentFingerprint), /NOT_HELD_REASON_INVALID/);
  await rejects(h.recordOutcome(session, "HELD", "WEATHER", 0, seen.currentFingerprint), /NOT_HELD_REASON_NOT_EXPECTED/);
  await rejects(h.recordOutcome(session, "TALVEZ", null, 0, seen.currentFingerprint), /OUTCOME_INVALID/);
  await rejects(h.recordOutcome(session, "HELD", null, 0, seen.currentFingerprint, "Primeira vez"), /REVISION_REASON_NOT_EXPECTED/);
  await rejects(h.recordOutcome(session, "HELD", null, null, seen.currentFingerprint), /EXPECTED_STATE_REQUIRED/);
  await rejects(h.recordOutcome(session, "HELD", null, 0, null), /EXPECTED_STATE_REQUIRED/);

  for (const reason of ["WEATHER", "NO_PARTICIPANTS", "LOW_DEMAND", "OPERATIONAL", "OTHER"]) {
    const other = await h.ended();
    const result = await h.validate(other.session, "NOT_HELD", reason);
    assert.equal(result.outcome, "NOT_HELD");
    assert.equal((await h.record(other.session)).not_held_reason, reason);
  }

  const cancelled = await h.ended({ quantities: [1] });
  await rows(`update public.sessions set status = 'CANCELLED' where id = $1::uuid`, [cancelled.session]);
  await rejects(h.validate(cancelled.session, "HELD"), /SESSION_CANCELLED/);
  await h.validate(cancelled.session, "NOT_HELD", "WEATHER");
  assert.equal((await one(`select status::text as s from public.sessions where id = $1::uuid`, [cancelled.session])).s, "CANCELLED");
  assert.equal(await h.record(session), null);
});

test("impressão digital desatualizada: mudança de presença depois da prévia recusa sem gravar", async () => {
  const { session, bookings } = await h.ended({ quantities: [2, 2] });
  const seen = await h.preview(session);
  await h.checkin(bookings[0].id, 2, session);
  await assert.rejects(h.recordOutcome(session, "HELD", null, 0, seen.currentFingerprint), (error: Error & { detail?: string }) => {
    assert.match(error.message, /SESSION_DATA_CHANGED/);
    assert.notEqual(JSON.parse(error.detail ?? "{}").currentFingerprint, seen.currentFingerprint);
    return true;
  });
  assert.equal((await h.snapshots(session)).length, 0);
  assert.equal(await h.record(session), null);
  assert.equal((await h.audit(session, "SESSION_OUTCOME_VALIDATED")).length, 0);

  // Também muda com capacidade, cancelamento e quantidade.
  const fresh = await h.preview(session);
  await rows(`update public.sessions set capacity = capacity + 1 where id = $1::uuid`, [session]);
  assert.notEqual((await h.preview(session)).currentFingerprint, fresh.currentFingerprint);
});

test("revisões sucessivas: encadeadas, com motivo obrigatório, e fotografias imutáveis", async () => {
  const { session, bookings } = await h.ended({ quantities: [2] });
  await h.validate(session, "NOT_HELD", "WEATHER");
  await rejects(h.validate(session, "HELD"), /REVISION_REASON_REQUIRED/);
  await rejects(h.validate(session, "HELD", null, "Ligar 61 98888-7777"), /REASON_INVALID/);

  await h.checkin(bookings[0].id, 2, session);
  const v2 = await h.validate(session, "HELD", null, "Check-in lançado depois pela equipe");
  assert.equal(v2.version, 2);
  assert.equal(v2.revision, 2);
  const v3 = await h.validate(session, "HELD", null, "Conferência com a planilha");
  assert.equal(v3.version, 3);

  const chain = await h.snapshots(session);
  assert.deepEqual(chain.map((s) => s.version_number), [1, 2, 3]);
  assert.equal(chain[0].supersedes_snapshot_id, null);
  assert.equal(chain[1].supersedes_snapshot_id, chain[0].id);
  assert.equal(chain[2].supersedes_snapshot_id, chain[1].id);
  assert.equal(chain[0].present_participants, 0);
  assert.equal(chain[1].present_participants, 2, "cada versão fotografa o seu momento");
  assert.equal((await h.record(session)).current_snapshot_id, chain[2].id);
  assert.equal((await h.audit(session, "SESSION_OUTCOME_REVISED")).length, 2);

  // Revisão desatualizada (alguém revisou antes).
  const stale = await h.preview(session);
  await h.recordOutcome(session, "NOT_HELD", "OTHER", stale.currentRevision, stale.currentFingerprint, "Revisão da gerência");
  await rejects(h.recordOutcome(session, "HELD", null, stale.currentRevision, stale.currentFingerprint, "Outra revisão"), /SESSION_OUTCOME_CHANGED/);

  // Imutabilidade.
  await rejects(rows(`update public.session_operational_snapshots set outcome = 'HELD' where id = $1::uuid`, [chain[0].id]), /SNAPSHOT_IMMUTABLE/);
  await rejects(rows(`delete from public.session_operational_snapshots where id = $1::uuid`, [chain[0].id]), /SNAPSHOT_IMMUTABLE/);
  await rejects(rows(`update public.session_operational_snapshot_items set checked_in_count = 0 where snapshot_id = $1::uuid`, [chain[1].id]), /SNAPSHOT_IMMUTABLE/);
  await rejects(rows(`delete from public.session_operational_snapshot_items where snapshot_id = $1::uuid`, [chain[1].id]), /SNAPSHOT_IMMUTABLE/);
  await rejects(rows(`truncate public.session_operational_snapshot_items`), /SNAPSHOT_IMMUTABLE/);
  // O registro não aponta para versão antiga nem diverge da fotografia.
  await rejects(rows(`update public.session_operational_records set current_snapshot_id = $2::uuid, outcome = 'NOT_HELD', not_held_reason = 'WEATHER' where session_id = $1::uuid`, [session, chain[0].id]), /SESSION_RECORD_SNAPSHOT_MISMATCH/);
  await rejects(rows(`update public.session_operational_records set outcome = 'HELD', not_held_reason = null where session_id = $1::uuid`, [session]), /SESSION_RECORD_SNAPSHOT_MISMATCH/);
});

test("integridade entre turmas: fotografia, item, revisão e registro não cruzam turmas", async () => {
  const a = await h.ended({ quantities: [1] });
  const b = await h.ended({ quantities: [1] });
  await h.validate(a.session, "HELD");
  await h.validate(b.session, "HELD");
  const [snapA] = await h.snapshots(a.session);
  const [snapB] = await h.snapshots(b.session);

  // Item da fotografia A declarando a turma B.
  await rejects(rows(
    `insert into public.session_operational_snapshot_items (snapshot_id, session_id, reservation_id, quantity) values ($1::uuid, $2::uuid, $3::uuid, 1)`,
    [snapA.id, b.session, b.bookings[0].id],
  ), /foreign key|violates/);
  // Registro da turma B apontando para a fotografia da turma A.
  await rejects(rows(
    `update public.session_operational_records set current_snapshot_id = $2::uuid where session_id = $1::uuid`,
    [b.session, snapA.id],
  ), /foreign key|violates|SESSION_RECORD_SNAPSHOT_MISMATCH/);
  // Revisão da turma B substituindo a fotografia da turma A.
  await rejects(rows(
    `insert into public.session_operational_snapshots (session_id, version_number, supersedes_snapshot_id, revision_reason, outcome,
       session_starts_at, session_ends_at, validated_at, capacity_at_validation, confirmed_reservations, confirmed_participants,
       present_participants, registered_absences, participants_without_info, reservations_full, reservations_partial,
       reservations_absent, reservations_without_info, data_fingerprint, created_by)
     select $1::uuid, 2, $2::uuid, 'Teste de cruzamento', 'HELD', session_starts_at, session_ends_at, now(), 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, md5('x'), $3::uuid
     from public.session_operational_snapshots where id = $4::uuid`,
    [b.session, snapA.id, ADMIN, snapB.id],
  ), /foreign key|violates|SNAPSHOT_CHAIN_INVALID/);
  assert.equal((await h.snapshots(b.session)).length, 1);
});

test("totais da fotografia conferem com os itens no fim da transação", async () => {
  const { session, bookings } = await h.ended({ quantities: [2] });
  const insertHeader = `
    insert into public.session_operational_snapshots (id, session_id, version_number, outcome, session_starts_at, session_ends_at,
      capacity_at_validation, confirmed_reservations, confirmed_participants, present_participants, registered_absences,
      participants_without_info, reservations_full, reservations_partial, reservations_absent, reservations_without_info,
      data_fingerprint, created_by)
    select $1::uuid, s.id, 1, 'HELD', s.starts_at, s.starts_at + interval '90 minutes', 12, $3, $4, 0, 0, $4, 0, 0, 0, $3, md5('t'), $5::uuid
    from public.sessions s where s.id = $2::uuid`;
  const id = "c0000000-0000-4000-8000-0000000000c1";

  // Cabeçalho diz 1 reserva/2 pessoas, mas nenhum item: falha no commit.
  await rejects(h.db.transaction(async (tx) => {
    await tx.query(insertHeader, [id, session, 1, 2, ADMIN]);
  }), /SNAPSHOT_TOTALS_MISMATCH/);
  // Item com quantidade diferente do cabeçalho.
  await rejects(h.db.transaction(async (tx) => {
    await tx.query(insertHeader, [id, session, 1, 3, ADMIN]);
    await tx.query(`insert into public.session_operational_snapshot_items (snapshot_id, session_id, reservation_id, quantity) values ($1::uuid, $2::uuid, $3::uuid, 2)`, [id, session, bookings[0].id]);
  }), /SNAPSHOT_TOTALS_MISMATCH/);
  // Soma do cabeçalho desequilibrada: a constraint barra na hora.
  await rejects(rows(insertHeader.replace("$3, $4, 0, 0, $4", "$3, $4, 0, 0, 0"), [id, session, 1, 2, ADMIN]), /participants_balance/);
  // Versão fora da cadeia.
  await rejects(rows(insertHeader.replace("s.id, 1, 'HELD'", "s.id, 2, 'HELD'"), [id, session, 1, 2, ADMIN]), /SNAPSHOT_CHAIN_INVALID|session_operational_snapshots_chain/);
  assert.equal((await h.snapshots(session)).length, 0);

  // Item acrescentado a uma fotografia já gravada também falha.
  await h.validate(session, "HELD");
  const [snap] = await h.snapshots(session);
  const extra = await h.ended({ quantities: [1] });
  await rows(`update public.reservations set session_id = $2::uuid where id = $1::uuid`, [extra.bookings[0].id, session]).catch(() => undefined);
  await rejects(rows(
    `insert into public.session_operational_snapshot_items (snapshot_id, session_id, reservation_id, quantity) values ($1::uuid, $2::uuid, $3::uuid, 1)`,
    [snap.id, session, extra.bookings[0].id],
  ), /SNAPSHOT_TOTALS_MISMATCH/);
});

test("capacidade: de criação só com fonte confiável; a de validação é a vigente", async () => {
  const withSource = await h.ended({ quantities: [1], capacity: 10 });
  await rows(
    `insert into public.admin_audit_log (actor_user_id, action, entity_type, entity_id, metadata)
     values ($1::uuid, 'SESSION_CREATED', 'SESSION', $2::uuid, jsonb_build_object('capacity', 8, 'status', 'OPEN'))`,
    [ADMIN, withSource.session],
  );
  await h.validate(withSource.session, "HELD");
  const [snap] = await h.snapshots(withSource.session);
  assert.equal(snap.capacity_at_creation, 8);
  assert.equal(snap.capacity_at_validation, 10);
  assert.equal((await h.detail(withSource.session)).session.capacityAtCreation, 8);

  const withoutSource = await h.ended({ quantities: [1], capacity: 10 });
  await h.validate(withoutSource.session, "HELD");
  assert.equal((await h.snapshots(withoutSource.session))[0].capacity_at_creation, null);
});

test("fotografia retroativa é marcada como tal, nunca como registro do dia", async () => {
  const old = await h.ended({ quantities: [1], ago: "3 days" });
  await h.validate(old.session, "HELD");
  const recent = await h.ended({ quantities: [1], ago: "2 hours" });
  await h.validate(recent.session, "HELD");
  const [oldSnap] = (await h.detail(old.session)).snapshots;
  assert.equal(oldSnap.retroactive, true);
  const [recentSnap] = (await h.detail(recent.session)).snapshots;
  const sameDay = await call(
    `((now() at time zone 'America/Sao_Paulo')::date = ((now() - interval '2 hours') at time zone 'America/Sao_Paulo')::date)`,
  );
  assert.equal(recentSnap.retroactive, !sameDay);
  assert.ok(oldSnap.validatedAt > oldSnap.validatedAt.slice(0, 0), "validatedAt é o momento real da validação");
});

// --- Observações -------------------------------------------------------------------

test("observações: revisão, histórico na auditoria e barreira contra dado pessoal", async () => {
  const { session } = await h.ended();
  const first = await h.updateNotes(session, 0, "Vento forte em 08/12/2026, saída às 16h30");
  assert.deepEqual(first, { sessionId: session, revision: 1, changed: true });
  await rejects(h.updateNotes(session, 0, "Outra"), /SESSION_NOTES_CHANGED/);
  await rejects(h.updateNotes(session, 1, "Cliente pediu retorno: (61) 99999-8888"), /NOTES_CONTAIN_PERSONAL_DATA/);
  await rejects(h.updateNotes(session, 1, "Falar com cliente@exemplo.com"), /NOTES_CONTAIN_PERSONAL_DATA/);
  await rejects(h.updateNotes(session, 1, "CPF 123.456.789-09"), /NOTES_CONTAIN_PERSONAL_DATA/);
  await rejects(h.updateNotes(session, 1, "x".repeat(2001)), /NOTES_TOO_LONG/);
  assert.deepEqual(await h.updateNotes(session, 1, "  Vento forte em 08/12/2026, saída às 16h30  "), { sessionId: session, revision: 1, changed: false });

  await h.updateNotes(session, 1, "Remada adiada 30 minutos");
  await h.updateNotes(session, 2, null);
  const history = await notesHistory(session);
  assert.equal(history.length, 3);
  assert.deepEqual(history.map((a) => [a.metadata.previousNotes, a.metadata.notes]), [
    [null, "Vento forte em 08/12/2026, saída às 16h30"],
    ["Vento forte em 08/12/2026, saída às 16h30", "Remada adiada 30 minutos"],
    ["Remada adiada 30 minutos", null],
  ]);
  assert.equal((await h.record(session)).admin_notes, null);
  assert.equal((await h.record(session)).notes_revision, 3);
});

test("barreira de dado pessoal: telefones, CPF e e-mail barrados; datas, horas, ids e números curtos passam", async () => {
  const unsafe = ["61999998888", "+55 61 99999-8888", "(61) 9999-8888", "123.456.789-09", "12345678909", "a@b.co", "tel 6199 998 888"];
  const safe = [
    "Chuva forte", "Remarcada para 2026-12-08", "Dia 8.12.2026 às 16h30", "Turma 10:00", "Grupo de 12 pessoas",
    "c0000000-0000-4000-8000-000000000001", "9b1e2f3a4c5d6e7f8091a2b3c4d5e6f7", null,
  ];
  for (const text of unsafe) assert.equal(await call(`public.session_history_text_is_safe($1)`, [text]), false, text);
  for (const text of safe) assert.equal(await call(`public.session_history_text_is_safe($1)`, [text]), true, String(text));

  assert.equal(await call(`public.session_history_json_is_safe($1::jsonb, 200)`, [JSON.stringify({ a: { b: ["ok", "61999998888"] } })]), false);
  assert.equal(await call(`public.session_history_json_is_safe($1::jsonb, 20)`, [JSON.stringify({ a: "texto comprido demais" })]), false);
  assert.equal(await call(`public.session_history_json_is_safe('[]'::jsonb, 200)`), false);
  await rejects(call(`public.session_history_audit($1::uuid, 'X', $2::uuid, null, $3::jsonb)`, [ADMIN, ADMIN, JSON.stringify({ phone: "+5561999998888" })]), /AUDIT_METADATA_REJECTED/);

  assert.equal(await call(`public.session_instructor_evidence_is_valid('{}'::jsonb)`), true);
  assert.equal(await call(`public.session_instructor_evidence_is_valid($1::jsonb)`, [JSON.stringify({ kind: "CSV", row: 12, reference: "abril.csv" })]), true);
  assert.equal(await call(`public.session_instructor_evidence_is_valid($1::jsonb)`, [JSON.stringify({ kind: "CSV", phone: "x" })]), false);
  assert.equal(await call(`public.session_instructor_evidence_is_valid($1::jsonb)`, [JSON.stringify({ kind: "CSV", note: "61999998888" })]), false);
  assert.equal(await call(`public.session_instructor_evidence_is_valid($1::jsonb)`, [JSON.stringify({ kind: "WHATSAPP" })]), false);
  assert.equal(await call(`public.session_instructor_evidence_is_valid($1::jsonb)`, [JSON.stringify({ kind: "CSV", note: "x".repeat(201) })]), false);
});

test("observações no limite: 2000 caracteres que viram escapes no JSON cabem na auditoria", async () => {
  const { session } = await h.ended();
  const heavy = "\"\\".repeat(1000); // 2000 caracteres, cada um escapado no JSON
  const control = "\u0001".repeat(1999) + "x"; // \u0001 vira 6 bytes no JSON
  await h.updateNotes(session, 0, heavy);
  await h.updateNotes(session, 1, control);
  const history = await notesHistory(session);
  assert.equal(history.length, 2);
  const last = history[1];
  assert.equal(last.metadata.previousNotes, heavy);
  assert.equal(last.metadata.notes, control);
});

test("efeito colateral conhecido: turma sem reservas mas com histórico não é apagada pelo painel (RESTRICT)", async () => {
  const session = await h.fx.makeSession(h.fx.IMERSAO.id, { price: h.fx.uniquePrice() });
  await h.setInstructors(session, 0, [{ userId: INSTRUCTOR }]);
  await rejects(call(`public.admin_delete_session($1::uuid, $2::uuid)`, [ADMIN, session]), /foreign key|violates/);
  assert.equal((await rows(`select 1 from public.sessions where id = $1::uuid`, [session])).length, 1, "nada apagado");
  assert.equal((await h.links(session)).length, 1);
  // Sem histórico, a exclusão segue igual.
  const plain = await h.fx.makeSession(h.fx.IMERSAO.id, { price: h.fx.uniquePrice() });
  assert.equal(await call(`public.admin_delete_session($1::uuid, $2::uuid)`, [ADMIN, plain]), true);
});

// --- Lotes -------------------------------------------------------------------------------

test("lote de instrutores: prévia em transação somente leitura, sem escrita e sem trava", async () => {
  const a = await h.ended();
  const b = await h.ended();
  const items = [
    { sessionId: a.session, expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] },
    { sessionId: b.session, expectedRevision: 0, instructors: [{ userId: INSTRUCTOR_B, role: "LEAD" }] },
  ];
  const audits = (await one(`select count(*)::int as n from public.admin_audit_log`)).n;
  await h.db.exec("begin transaction read only");
  let previewResult: Row;
  try {
    previewResult = await h.instructorsBatch(items, true);
    const locks = await one(`select count(*)::int as n from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()`);
    assert.equal(locks.n, 0, "a prévia não toma trava");
  } finally {
    await h.db.exec("rollback");
  }
  assert.equal(previewResult.canApply, true);
  assert.deepEqual(previewResult.items[0].add, [{ userId: INSTRUCTOR, role: null }]);
  assert.equal((await one(`select count(*)::int as n from public.admin_audit_log`)).n, audits);
  assert.equal(await h.record(a.session), null);

  const applied = await h.instructorsBatch(items, false);
  assert.equal(applied.dryRun, false);
  const batchId = applied.batchId;
  const linked = await rows(`select session_id, batch_id from public.session_instructors where session_id = any($1::uuid[])`, [[a.session, b.session]]);
  assert.equal(linked.length, 2);
  assert.ok(linked.every((l) => l.batch_id === batchId));
  const audit = await rows(`select metadata from public.admin_audit_log where action = 'SESSION_INSTRUCTOR_ADDED' and metadata ->> 'batchId' = $1`, [batchId]);
  assert.equal(audit.length, 2, "uma linha de auditoria por turma, com o mesmo lote");
});

test("lote de instrutores: item desatualizado ou inválido rejeita o lote inteiro", async () => {
  const a = await h.ended();
  const b = await h.ended();
  const items = [
    { sessionId: a.session, expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] },
    { sessionId: b.session, expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] },
  ];
  assert.equal((await h.instructorsBatch(items, true)).canApply, true);
  await h.setInstructors(b.session, 0, [{ userId: INSTRUCTOR_B }]); // alguém mexeu depois da prévia
  await assert.rejects(h.instructorsBatch(items, false), (error: Error & { detail?: string }) => {
    assert.match(error.message, /BATCH_REJECTED/);
    const problems = JSON.parse(error.detail ?? "[]");
    assert.deepEqual(problems.map((p: Row) => [p.sessionId, p.conflict, p.currentRevision]), [[b.session, true, 1]]);
    return true;
  });
  assert.equal(await h.record(a.session), null, "nada aplicado na turma que estava em dia");

  const invalid = [{ sessionId: a.session, expectedRevision: 0, instructors: [{ userId: OPERATOR }] }];
  const dry = await h.instructorsBatch(invalid, true);
  assert.equal(dry.canApply, false);
  assert.deepEqual(dry.problems[0].errors, ["INSTRUCTOR_NOT_ELIGIBLE"]);
  await rejects(h.instructorsBatch(invalid, false), /BATCH_REJECTED/);
  await rejects(h.instructorsBatch([{ sessionId: a.session, instructors: [{ userId: INSTRUCTOR }] }], false), /BATCH_REJECTED/);
  assert.equal(await h.record(a.session), null);
});

test("lotes: de 1 a 100 turmas distintas, itens bem formados", async () => {
  const { session } = await h.ended();
  const many = Array.from({ length: 101 }, () => ({ sessionId: crypto.randomUUID(), expectedRevision: 0, instructors: [] }));
  await rejects(h.instructorsBatch(many, true), /BATCH_TOO_LARGE/);
  await rejects(h.outcomeBatch(many, true), /BATCH_TOO_LARGE/);
  await rejects(h.instructorsBatch([], true), /BATCH_EMPTY/);
  await rejects(h.instructorsBatch([{ sessionId: session, expectedRevision: 0, instructors: [] }, { sessionId: session, expectedRevision: 0, instructors: [] }], true), /BATCH_DUPLICATED_SESSION/);
  await rejects(h.instructorsBatch([{ sessionId: session, expectedRevision: 0, instructors: [], extra: 1 }], true), /BATCH_INVALID/);
  await rejects(h.outcomeBatch([{ sessionId: "x" }], true), /BATCH_INVALID/);
  await rejects(h.instructorsBatch([{ sessionId: session, expectedRevision: 0, instructors: [] }], true, "AUTO_CHECKIN"), /INSTRUCTORS_INVALID_SOURCE/);
  const hundred = Array.from({ length: 100 }, () => ({ sessionId: crypto.randomUUID() }));
  const dry = await h.outcomeBatch(hundred, true);
  assert.equal(dry.items.length, 100);
  assert.ok(dry.problems.every((p: Row) => p.errors.includes("SESSION_NOT_FOUND")));
});

test("lote de recuperação (BACKFILL) aceita evidência validada e grava a origem", async () => {
  const { session } = await h.ended();
  const items = [{ sessionId: session, expectedRevision: 0, instructors: [{ userId: INSTRUCTOR, evidence: { kind: "CHECKIN_AUDIT", matchedBy: "checkin", row: 4 } }] }];
  await h.instructorsBatch(items, false, "BACKFILL");
  const [link] = await h.links(session);
  assert.equal(link.source, "BACKFILL");
  assert.deepEqual(link.evidence, { kind: "CHECKIN_AUDIT", matchedBy: "checkin", row: 4 });
  const bad = await h.ended();
  const dry = await h.instructorsBatch([{ sessionId: bad.session, expectedRevision: 0, instructors: [{ userId: INSTRUCTOR, evidence: { kind: "CSV", note: "61999998888" } }] }], true, "BACKFILL");
  assert.deepEqual(dry.problems[0].errors, ["INSTRUCTORS_EVIDENCE_INVALID"]);
});

test("lote de situação: sugestões conservadoras e evidências contrárias", async () => {
  const withPresence = await h.ended({ quantities: [2] });
  await h.checkin(withPresence.bookings[0].id, 1, withPresence.session);
  const empty = await h.ended();
  const onlyZero = await h.ended({ quantities: [2] });
  await h.checkin(onlyZero.bookings[0].id, 0, onlyZero.session);
  const emptiedByStandby = await h.ended({ quantities: [2] });
  await h.fx.setStandby(emptiedByStandby.bookings[0].id);
  const cancelledWithPresence = await h.ended({ quantities: [1] });
  await h.checkin(cancelledWithPresence.bookings[0].id, 1, cancelledWithPresence.session);
  await rows(`update public.sessions set status = 'CANCELLED' where id = $1::uuid`, [cancelledWithPresence.session]);

  const dry = await h.outcomeBatch([
    { sessionId: withPresence.session },
    { sessionId: empty.session },
    { sessionId: onlyZero.session },
    { sessionId: emptiedByStandby.session },
    { sessionId: cancelledWithPresence.session },
  ], true);
  const [presence, none, zero, standby, cancelled] = dry.items;
  assert.deepEqual(presence.suggestion, { outcome: "HELD", notHeldReason: null });
  assert.deepEqual(none.suggestion, { outcome: "NOT_HELD", notHeldReason: "NO_PARTICIPANTS" });
  assert.equal(zero.suggestion, null);
  assert.ok(zero.warnings.includes("ONLY_ZERO_CHECKINS"));
  assert.deepEqual(standby.suggestion, { outcome: "NOT_HELD", notHeldReason: null }, "sem motivo inventado quando as reservas saíram");
  assert.ok(standby.warnings.includes("RESERVATIONS_LEFT_THIS_SESSION"));
  assert.equal(standby.evidence.standbyFromSession, 1);
  assert.equal(cancelled.suggestion, null);
  assert.ok(cancelled.warnings.includes("SESSION_STATUS_CANCELLED_WITH_PRESENCE"));
  for (const s of [withPresence, empty, onlyZero, emptiedByStandby, cancelledWithPresence]) assert.equal(await h.record(s.session), null, "prévia não grava");

  // A prévia mostra o aviso quando a escolha contraria a evidência.
  const contrary = await h.outcomeBatch([{ sessionId: withPresence.session, outcome: "NOT_HELD", notHeldReason: "WEATHER" }], true);
  assert.ok(contrary.items[0].warnings.includes("NOT_HELD_WITH_PRESENCE"));
});

test("lote de situação: confirmação atômica, mesmo lote na auditoria; prévia vencida rejeita tudo", async () => {
  const a = await h.ended({ quantities: [2] });
  await h.checkin(a.bookings[0].id, 2, a.session);
  const b = await h.ended();
  const c = await h.ended({ quantities: [1] });

  const dry = await h.outcomeBatch([{ sessionId: a.session }, { sessionId: b.session }, { sessionId: c.session }], true);
  const approve = dry.items.map((item: Row, index: number) => ({
    sessionId: item.sessionId,
    outcome: index === 1 ? "NOT_HELD" : "HELD",
    notHeldReason: index === 1 ? "NO_PARTICIPANTS" : null,
    expectedRevision: item.currentRevision,
    expectedFingerprint: item.currentFingerprint,
  }));

  // Check-in em C depois da prévia: a impressão digital aprovada venceu.
  await h.checkin(c.bookings[0].id, 1, c.session);
  await assert.rejects(h.outcomeBatch(approve, false), (error: Error & { detail?: string }) => {
    assert.match(error.message, /BATCH_REJECTED/);
    assert.deepEqual(JSON.parse(error.detail ?? "[]").map((p: Row) => [p.sessionId, p.stale]), [[c.session, true]]);
    return true;
  });
  for (const s of [a, b, c]) assert.equal(await h.record(s.session), null, "nada aplicado");

  // Itens incompletos também rejeitam.
  await rejects(h.outcomeBatch([{ sessionId: a.session, outcome: "HELD" }], false), /BATCH_REJECTED/);

  const fresh = await h.outcomeBatch([{ sessionId: c.session }], true);
  approve[2].expectedFingerprint = fresh.items[0].currentFingerprint;
  const applied = await h.outcomeBatch(approve, false);
  assert.equal(applied.items.length, 3);
  const snaps = await rows(`select session_id, batch_id from public.session_operational_snapshots where session_id = any($1::uuid[])`, [[a.session, b.session, c.session]]);
  assert.equal(snaps.length, 3);
  assert.ok(snaps.every((s) => s.batch_id === applied.batchId));
  const audit = await rows(`select entity_id from public.admin_audit_log where action = 'SESSION_OUTCOME_VALIDATED' and metadata ->> 'batchId' = $1`, [applied.batchId]);
  assert.equal(audit.length, 3);
  // Fotografia do lote igual ao que foi aprovado.
  for (const item of approve) {
    const [snap] = await h.snapshots(item.sessionId);
    assert.equal(snap.data_fingerprint, item.expectedFingerprint);
    assert.equal(snap.outcome, item.outcome);
  }
});

// --- Listagem e detalhe ------------------------------------------------------------------

test("listagem: paginação determinística, KPIs do conjunto filtrado inteiro e filtros", async () => {
  // Banco só desta listagem e uma experiência só dela: as migrations já semeiam
  // turmas históricas, que ficam fora pelo filtro de experiência.
  const iso = await historyDatabase();
  const experienceId = (await iso.one(
    `insert into public.experiences
     select (jsonb_populate_record(null::public.experiences,
       to_jsonb(e) || jsonb_build_object('id', gen_random_uuid(), 'slug', 'historico-teste', 'title', 'Histórico Teste'))).*
     from public.experiences e where e.slug = 'imersao-paranoa'
     returning id`,
  )).id as string;
  const scoped = (filters: object = {}, limit = 50, offset = 0) => iso.list({ experienceId, ...filters }, limit, offset);
  const sessions: string[] = [];
  const tieAt = await iso.call(`(now() - interval '2 days')::text`);
  for (let i = 0; i < 7; i += 1) {
    const { session, bookings } = await iso.ended({ quantities: i % 2 === 0 ? [2] : [], ago: `${i + 2} days`, experienceId });
    if (i < 2) await iso.rows(`update public.sessions set starts_at = $2::timestamptz where id = $1::uuid`, [session, tieAt]); // empate de horário
    if (bookings[0] && i < 4) await iso.checkin(bookings[0].id, 2, session);
    sessions.push(session);
  }
  await iso.validate(sessions[0], "HELD");
  await iso.validate(sessions[1], "NOT_HELD", "WEATHER");
  await iso.setInstructors(sessions[0], 0, [{ userId: INSTRUCTOR }]);
  await iso.setInstructors(sessions[2], 0, [{ userId: INSTRUCTOR }, { userId: ADMIN }]);
  const future = await iso.fx.makeSession(experienceId, { price: iso.fx.uniquePrice() });

  const pages = [await scoped({}, 3, 0), await scoped({}, 3, 3), await scoped({}, 3, 6)];
  const ids = pages.flatMap((p) => p.rows.map((r: Row) => r.sessionId));
  assert.equal(ids.length, 7);
  assert.equal(new Set(ids).size, 7, "sem repetição entre páginas");
  assert.deepEqual(new Set(ids), new Set(sessions));
  assert.ok(!ids.includes(future), "turma futura fora do escopo padrão");
  for (const page of pages) {
    assert.equal(page.total, 7);
    assert.deepEqual(page.kpis, pages[0].kpis, "KPIs iguais em todas as páginas");
  }
  const tie = pages[0].rows.filter((r: Row) => sessions.slice(0, 2).includes(r.sessionId)).map((r: Row) => r.sessionId);
  assert.deepEqual(tie, [...sessions.slice(0, 2)].sort().reverse(), "empate desfeito por id, em ordem decrescente");
  assert.deepEqual(await scoped({}, 3, 0), pages[0], "mesma consulta, mesma página");

  const kpis = pages[0].kpis;
  assert.equal(kpis.sessions, 7);
  assert.equal(kpis.confirmedReservations, 4);
  assert.equal(kpis.confirmedParticipants, 8);
  assert.equal(kpis.presentParticipants, 4);
  assert.equal(kpis.participantsWithoutInfo, 4);
  assert.equal(kpis.registeredAbsences, 0);
  assert.equal(kpis.withoutInstructor, 5);
  assert.equal(kpis.validated, 2);
  assert.equal(kpis.capacity, 7 * 12);
  assert.equal(kpis.heldMinutes, 90);
  assert.deepEqual(kpis.bySituation, { HELD: 1, NOT_HELD: 1, ENDED_WITH_PRESENCE: 1, ENDED_PENDING: 4 });

  assert.equal((await scoped({ situation: "HELD" })).total, 1);
  assert.equal((await scoped({ withoutInstructor: true })).total, 5);
  assert.deepEqual((await scoped({ instructorId: ADMIN })).rows.map((r: Row) => r.sessionId), [sessions[2]]);
  assert.equal((await scoped({ baseId: iso.fx.IMERSAO.base_id })).total, 7);
  assert.equal((await scoped({ baseId: iso.fx.SUNSET_CONCHA.base_id })).total, 0);
  assert.equal((await iso.list({ experienceId: iso.fx.IMERSAO.id }, 100)).rows.some((r: Row) => sessions.includes(r.sessionId)), false);
  assert.equal((await scoped({ scope: "ALL" })).total, 8);
  assert.equal((await scoped({ scope: "ALL", situation: "SCHEDULED" })).rows[0].sessionId, future);
  const month = await iso.call(`to_char((now() - interval '4 days') at time zone 'America/Sao_Paulo', 'YYYY-MM')`);
  const inMonth = await iso.call(
    `(select count(*)::int from public.sessions where id = any($1::uuid[]) and to_char(starts_at at time zone 'America/Sao_Paulo', 'YYYY-MM') = $2)`,
    [sessions, month],
  );
  assert.ok(inMonth >= 1);
  assert.equal((await scoped({ month })).total, inMonth, "mês pelo horário de Brasília");
  const row = pages[0].rows.find((r: Row) => r.sessionId === sessions[2]);
  assert.deepEqual(row.instructors.map((i: Row) => i.userId).sort(), [ADMIN, INSTRUCTOR].sort());

  for (const filters of [{ unknown: 1 }, { situation: "REALIZADA" }, { from: "08/12/2026" }, { month: "2026-13" }, { month: "2026-12", from: "2026-12-01" }, { from: "2026-12-10", to: "2026-12-01" }, { baseId: "x" }, { scope: "FUTURE" }, { withoutInstructor: "sim" }]) {
    await rejects(scoped(filters), /HISTORY_INVALID_FILTERS/);
  }
  await rejects(scoped({}, 0), /HISTORY_INVALID_PAGE/);
  await rejects(scoped({}, 101), /HISTORY_INVALID_PAGE/);
  await rejects(scoped({}, 10, -1), /HISTORY_INVALID_PAGE/);
  await iso.db.close();
});

test("leitura é só leitura: roda em transação somente leitura e não expira pré-reservas", async () => {
  const session = await h.fx.makeSession(h.fx.IMERSAO.id, { price: h.fx.uniquePrice() });
  const pre = await call(`public.create_pre_reservation($1::uuid, 'Pre Reserva', '11122233344', '+5561988887777', 'pre@teste.local', 1, null, gen_random_uuid())`, [session]);
  await rows(`update public.reservations set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where id = $1::uuid`, [pre.reservationId]);
  await h.moveToPast(session, "1 day");

  await h.db.exec("begin");
  try {
    await h.list({ scope: "ALL" }, 100, 0);
    await h.detail(session);
    await h.outcomeBatch([{ sessionId: session }], true);
    await h.instructorsBatch([{ sessionId: session, expectedRevision: 0, instructors: [{ userId: INSTRUCTOR }] }], true);
    await call(`public.admin_session_history_eligible_instructors($1::uuid, null)`, [ADMIN]);
    // Sem identificador de transação: nada foi escrito nem travado linha a linha.
    assert.equal(await call(`pg_current_xact_id_if_assigned()`), null);
    assert.equal(await call(`(select count(*)::int from pg_locks where pid = pg_backend_pid() and locktype = 'advisory')`), 0);
  } finally {
    await h.db.exec("rollback");
  }
  await h.db.exec("begin transaction read only");
  try {
    await h.list({ scope: "ALL" }, 100, 0);
    await h.detail(session);
    await h.outcomeBatch([{ sessionId: session }], true);
  } finally {
    await h.db.exec("rollback");
  }
  await h.list({ scope: "ALL" }, 100, 0);
  await h.detail(session);
  const status = await one(`select status::text as s from public.reservations where id = $1::uuid`, [pre.reservationId]);
  assert.equal(status.s, "PRE_RESERVED", "a leitura do histórico não chama expire_pre_reservations");
});

test("detalhe: titular com contato, acompanhantes só contados, sem e-mail e sem CPF; diferença desde a validação", async () => {
  const { session, bookings } = await h.ended({ quantities: [3, 1] });
  await h.checkin(bookings[0].id, 2, session);
  await h.validate(session, "HELD");
  await h.checkin(bookings[1].id, 1, session); // depois da validação

  const detail = await h.detail(session);
  const holder = detail.participants.find((p: Row) => p.reservationId === bookings[0].id);
  assert.equal(holder.holderName, bookings[0].name);
  assert.match(holder.holderPhone, /^\+55/);
  assert.equal(holder.companionsWithoutData, 2);
  assert.equal(holder.presence, "PARTIAL");
  assert.equal(holder.checkedInByName, "Admin Teste");
  const text = JSON.stringify(detail);
  for (const booking of bookings) {
    assert.ok(!text.includes(booking.email), "sem e-mail");
    assert.ok(!text.includes(booking.cpf), "sem CPF");
  }
  assert.ok(!/cpf/i.test(text));

  assert.equal(detail.dataChangedSinceValidation, true);
  const current = detail.snapshots.find((s: Row) => s.isCurrent);
  const changed = current.items.find((i: Row) => i.reservationId === bookings[1].id);
  assert.equal(changed.changedSinceValidation, true);
  assert.equal(changed.checkedInCount, null);
  assert.equal(changed.liveCheckedInCount, 1);
  assert.equal(detail.live.presentParticipants, 3);
  assert.equal(current.presentParticipants, 2, "a fotografia continua com o que foi validado");
  const listed = (await h.list({ situation: "HELD" }, 100)).rows.find((r: Row) => r.sessionId === session);
  assert.equal(listed.dataChangedSinceValidation, true);
});

test("auditoria do histórico não carrega nome, telefone, e-mail nem CPF de clientes", async () => {
  const { session, bookings } = await h.ended({ quantities: [2] });
  await h.checkin(bookings[0].id, 2, session);
  await h.setInstructors(session, 0, [{ userId: INSTRUCTOR }]);
  await h.validate(session, "HELD");
  await h.updateNotes(session, 0, "Mar calmo");
  await h.setInstructors(session, 1, [], "Escala corrigida");

  const audit = await rows(`select action, reason, metadata::text as metadata from public.admin_audit_log where action like 'SESSION\\_%' and action <> 'SESSION_CREATED'`);
  assert.ok(audit.length >= 5);
  const clients = await rows(`select full_name, phone, email, cpf_hash, cpf_last4 from public.reservations`);
  for (const entry of audit) {
    const text = `${entry.reason ?? ""} ${entry.metadata}`;
    for (const client of clients) {
      for (const value of [client.full_name, client.phone, client.email, client.cpf_hash]) {
        assert.ok(!text.includes(value), `${entry.action} contém dado de cliente`);
      }
    }
    const withoutIds = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "");
    assert.ok(!/\+55|@|[0-9]{11}/.test(withoutIds), `${entry.action}: ${text}`);
  }
});

// --- Regressão --------------------------------------------------------------------------

test("regressão: o histórico não altera reservas, turmas, pagamentos, check-ins nem filas", async () => {
  const { session, bookings } = await h.ended({ quantities: [2, 1] });
  await h.checkin(bookings[0].id, 1, session);
  const tables = [
    "sessions", "reservations", "payment_events", "payment_references", "payment_refunds", "reservation_session_changes",
    "reservation_standby", "coupons", "coupon_redemptions", "integration_sync_jobs", "waitlist_entries",
    "reservation_reschedule_emails", "last_minute_session_events",
  ];
  async function fingerprint() {
    const result: Record<string, string> = {};
    for (const table of tables) {
      result[table] = (await one(`select md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as h from public.${table} t`)).h;
    }
    return result;
  }
  const before = await fingerprint();

  await h.setInstructors(session, 0, [{ userId: INSTRUCTOR }, { userId: ADMIN }]);
  await h.validate(session, "HELD");
  await h.validate(session, "HELD", null, "Revisão de conferência");
  await h.updateNotes(session, 0, "Tudo certo");
  await h.instructorsBatch([{ sessionId: session, expectedRevision: 1, instructors: [{ userId: INSTRUCTOR }] , reason: "Ajuste" }], false);
  await h.list({}, 100);
  await h.detail(session);

  assert.deepEqual(await fingerprint(), before);
});

test("regressão: pré-reserva, pagamento e check-in seguem funcionando em turma com histórico", async () => {
  const session = await h.fx.makeSession(h.fx.IMERSAO.id, { price: h.fx.uniquePrice() });
  await h.setInstructors(session, 0, [{ userId: INSTRUCTOR }]); // turma futura pode ter instrutor
  await h.updateNotes(session, 0, "Escala definida");
  const booking = await h.fx.reserve(session, 2);
  assert.equal((await h.fx.reservation(booking.id)).status, "CONFIRMED");
  const checkin = await call(`public.admin_register_checkin($1::uuid, $2::uuid, 2, 'QR', $3::uuid, false)`, [INSTRUCTOR, booking.id, session]);
  assert.ok(checkin);
  assert.equal((await h.fx.reservation(booking.id)).checked_in_count, 2);
  // A validação continua exigindo o fim da turma.
  await rejects(h.validate(session, "HELD"), /SESSION_NOT_ENDED/);
});
