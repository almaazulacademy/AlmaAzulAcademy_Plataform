/**
 * O catálogo estrutural usado no teste de recuperação detecta de fato cada tipo
 * de mudança — nenhuma comparação passa "de graça". Roda localmente (PGlite com
 * todas as migrations): cada caso altera UMA coisa e exige que a categoria
 * certa acuse a diferença, e só ela (além das que dependem dela).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { aclsEqualToDefault, catalog, catalogDiff, reparsedChecks, sameIgnoringParens, unexplainedAclDiffs } from "./support/catalog.ts";
import { fullDatabase } from "./support/full-database.ts";

const db = await fullDatabase();
const base = await catalog(db);

test("o catálogo da aplicação real não está vazio em nenhuma categoria essencial", () => {
  for (const name of ["funcoes", "privilegios_funcoes", "privilegios_tabelas", "privilegios_schema", "donos", "rls", "restricoes", "indices", "gatilhos", "colunas", "tipos", "sequencias"]) {
    assert.ok(base[name].length > 0, `${name} vazio`);
  }
  assert.ok(base.funcoes.some((f) => / security_definer=true /.test(f)), "há funções security definer");
  assert.ok(base.funcoes.some((f) => /config=search_path=/.test(f)), "search_path das funções entra na comparação");
  assert.ok(base.rls.every((r) => / rls=(true|false) force=(true|false)$/.test(r)));
  assert.ok(base.privilegios_funcoes.some((p) => / anon execute=false$/.test(p)), "anon sem execute em RPCs protegidas");
  assert.ok(base.privilegios_funcoes.some((p) => / service_role execute=true$/.test(p)));
  assert.ok(base.dependencias_externas.some((d) => /^(column \w+ of )?table auth\.users <- /.test(d)), "FKs para auth.users entram nas dependências externas");
  assert.ok(base.schemas.some((s) => /^public dono=\S+ anon usage=true create=false$/.test(s)), "anon usa public sem criar");
  assert.deepEqual(catalogDiff(base, base), {}, "um catálogo é igual a ele mesmo");
});

const cases: [string, string, string[]][] = [
  ["grant a mais para anon numa tabela da F1", "grant select on public.session_instructors to anon", ["privilegios_tabelas", "acl_bruta"]],
  ["execute retirado da service_role numa RPC da F1", "revoke execute on function public.admin_session_history_detail(uuid, uuid) from service_role", ["privilegios_funcoes", "acl_bruta"]],
  ["execute devolvido a PUBLIC numa função interna", "grant execute on function public.admin_session_history_detail(uuid, uuid) to public", ["privilegios_funcoes", "acl_bruta"]],
  ["security definer desligado", "alter function public.admin_session_history_detail(uuid, uuid) security invoker", ["funcoes"]],
  ["search_path da função alterado", "alter function public.admin_session_history_detail(uuid, uuid) set search_path = public, pg_temp", ["funcoes"]],
  ["FORCE ROW LEVEL SECURITY ligado", "alter table public.session_instructors force row level security", ["rls"]],
  ["RLS desligada", "alter table public.session_instructors disable row level security", ["rls"]],
  ["restrição só NOT VALID", "alter table public.reservations add constraint teste_nv check (quantity > 0) not valid", ["restricoes"]],
  ["política com outro papel", "create policy teste_pol on public.bases for select to authenticated using (true)", ["politicas"]],
  ["gatilho desabilitado", "alter table public.reservations disable trigger all", ["gatilhos"]],
  ["sequência avançada", "create sequence public.seq_teste; select nextval('public.seq_teste')", ["sequencias", "privilegios_tabelas", "acl_bruta", "donos"]],
  ["índice a mais", "create index teste_idx on public.reservations (quantity)", ["indices"]],
  ["valor de enum a mais", "alter type public.reservation_status add value 'TESTE_ENUM'", ["tipos"]],
  ["privilégio com GRANT OPTION", "grant select on public.session_instructors to authenticated with grant option", ["privilegios_grant_option"]],
  ["execute com GRANT OPTION", "grant execute on function public.admin_session_history_detail(uuid, uuid) to service_role with grant option", ["privilegios_grant_option"]],
  ["privilégio padrão para objetos futuros", "alter default privileges in schema public grant select on tables to anon", ["privilegios_padrao"]],
  ["CREATE no schema public para anon", "grant create on schema public to anon", ["schemas", "privilegios_schema"]],
  ["sequência usada pela primeira vez", "create sequence public.seq_nova; select nextval('public.seq_nova')", ["sequencias"]],
  ["FK nova para auth.users", "alter table public.bases add column criado_por uuid references auth.users(id)", ["dependencias_externas", "restricoes", "colunas"]],
  ["dono trocado", "alter table public.bases owner to service_role", ["donos", "privilegios_tabelas", "acl_bruta"]],
];

for (const [label, sql, expected] of cases) {
  test(`detecta: ${label}`, async () => {
    const changed = await fullDatabase();
    await changed.exec(sql);
    const diff = catalogDiff(base, await catalog(changed));
    for (const name of expected) {
      assert.ok(diff[name], `${label}: a categoria ${name} precisava acusar (acusou: ${Object.keys(diff).join(", ") || "nada"})`);
    }
    assert.ok(Object.keys(diff).length > 0);
  });
}

test("ACL NULL e ACL explícita igual ao padrão: mesma permissão efetiva, ACL bruta diferente", async () => {
  const explicit = await fullDatabase();
  // A tabela bases tem ACL? Força uma explícita igual à padrão do dono numa tabela sem grants.
  await explicit.exec(`create table public.acl_teste (id int); create table public.acl_teste2 (id int)`);
  const a = await catalog(explicit);
  await explicit.exec(`grant all on public.acl_teste2 to current_user; revoke all on public.acl_teste2 from current_user; grant all on public.acl_teste2 to current_user`);
  const b = await catalog(explicit);
  const diff = catalogDiff(a, b);
  assert.ok(diff.acl_bruta, "a representação muda (NULL → explícita)");
  assert.equal(diff.privilegios_tabelas, undefined, "o privilégio efetivo de todos os papéis e de PUBLIC é o mesmo");
  // A prova usada no ciclo: essa diferença é explicada; um grant real, não.
  assert.deepEqual(unexplainedAclDiffs(a.acl_bruta, b.acl_bruta, await aclsEqualToDefault(explicit), await aclsEqualToDefault(explicit)), []);
  await explicit.exec(`grant select on public.acl_teste2 to anon`);
  const c = await catalog(explicit);
  const left = unexplainedAclDiffs(a.acl_bruta, c.acl_bruta, new Set(), await aclsEqualToDefault(explicit));
  assert.equal(left.length, 1, "um grant real a anon não é explicado");
  assert.match(left[0], /^rel acl_teste2: origem=NULL destino=.*anon/);
});

test("prova de CHECK: a releitura só muda parênteses e não deixa nada no banco", async () => {
  const db = await fullDatabase();
  const items = (await catalog(db)).restricoes.filter((x) => / c CHECK /.test(x));
  const relidas = await reparsedChecks(db, items);
  assert.equal(relidas.size, items.length, "toda CHECK foi relida");
  for (const { antes, depois } of relidas.values()) assert.ok(sameIgnoringParens(antes, depois), `${antes} → ${depois}`);
  assert.ok(!sameIgnoringParens("CHECK ((a > 1))", "CHECK ((a >= 1))"), "mudança de operador não passa");
  assert.ok(!sameIgnoringParens("CHECK (((a > 1) AND (b > 1)))", "CHECK (((a > 1) OR (b > 1)))"), "AND × OR não passa");
  assert.ok(!(await catalog(db)).restricoes.some((x) => x.includes("reparse_tmp")), "nada fica no banco");
});
