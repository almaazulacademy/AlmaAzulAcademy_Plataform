/**
 * Catálogo estrutural do schema public, para comparar origem e banco restaurado.
 *
 * Cada categoria é uma lista ORDENADA de itens legíveis (só nomes, definições e
 * privilégios — nenhuma linha de dado), para que uma diferença apareça como o
 * item exato que mudou, e não como um md5 diferente.
 *
 * Privilégios em duas formas:
 * - `acl_bruta`: a ACL como está gravada (relacl/proacl/nspacl). NULL e uma ACL
 *   explícita igual ao padrão são representações diferentes do MESMO direito;
 *   por isso esta categoria é só informativa.
 * - `privilegios_*`: o privilégio EFETIVO de cada papel (has_*_privilege) e o de
 *   PUBLIC (aclexplode sobre a ACL, ou acldefault quando ela é NULL). É a
 *   comparação que decide.
 */

type Query = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };

export const CATALOG_SQL: Record<string, string> = {
  funcoes: `
    select p.oid::regprocedure::text || ' dono=' || pg_get_userbyid(p.proowner)
        || ' security_definer=' || p.prosecdef || ' config=' || coalesce(array_to_string(p.proconfig, ','), '-')
        || ' def_md5=' || md5(pg_get_functiondef(p.oid)) as item
      from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p')`,
  privilegios_funcoes: `
    select p.oid::regprocedure::text || ' ' || r.rolname || ' execute=' || has_function_privilege(r.oid, p.oid, 'EXECUTE') as item
      from pg_proc p cross join pg_roles r
     where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p') and r.rolname !~ '^pg_'
    union all
    select p.oid::regprocedure::text || ' PUBLIC execute=' || exists (
             select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE')
      from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p')`,
  privilegios_tabelas: `
    select c.relkind::text || ' ' || c.relname || ' ' || r.rolname || ' ' || priv || '=' ||
           case when c.relkind = 'S' then has_sequence_privilege(r.oid, c.oid, priv) else has_table_privilege(r.oid, c.oid, priv) end as item
      from pg_class c cross join pg_roles r
      cross join lateral unnest(case when c.relkind = 'S' then array['USAGE','SELECT','UPDATE']
                                     else array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] end) priv
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m','S') and r.rolname !~ '^pg_'
    union all
    select c.relkind::text || ' ' || c.relname || ' PUBLIC ' || coalesce(string_agg(a.privilege_type, ',' order by a.privilege_type), '-')
      from pg_class c left join lateral aclexplode(coalesce(c.relacl, acldefault(case when c.relkind = 'S' then 's' else 'r' end::"char", c.relowner))) a on a.grantee = 0
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m','S')
     group by c.relkind, c.relname`,
  privilegios_colunas: `
    select c.relname || '.' || a.attname || ' ' || r.rolname || ' ' || priv || '=' || has_column_privilege(r.oid, c.oid, a.attnum, priv) as item
      from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attacl is not null
      cross join pg_roles r cross join unnest(array['SELECT','INSERT','UPDATE','REFERENCES']) priv
     where c.relnamespace = 'public'::regnamespace and r.rolname !~ '^pg_'`,
  privilegios_schema: `
    select 'public ' || r.rolname || ' usage=' || has_schema_privilege(r.oid, 'public', 'USAGE') || ' create=' || has_schema_privilege(r.oid, 'public', 'CREATE') as item
      from pg_roles r where r.rolname !~ '^pg_'
    union all
    select 'public PUBLIC ' || coalesce(string_agg(a.privilege_type, ',' order by a.privilege_type), '-')
      from pg_namespace n left join lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a on a.grantee = 0
     where n.nspname = 'public'`,
  acl_bruta: `
    select 'rel ' || c.relname || ' ' || coalesce(array_to_string(c.relacl, ','), 'NULL') as item from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m','S')
    union all
    select 'fn ' || p.oid::regprocedure::text || ' ' || coalesce(array_to_string(p.proacl, ','), 'NULL') from pg_proc p where p.pronamespace = 'public'::regnamespace
    union all
    select 'schema public ' || coalesce(array_to_string(nspacl, ','), 'NULL') from pg_namespace where nspname = 'public'`,
  donos: `
    select 'rel ' || c.relname || ' ' || pg_get_userbyid(c.relowner) as item from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m','S')
    union all
    select 'tipo ' || t.typname || ' ' || pg_get_userbyid(t.typowner) from pg_type t where t.typnamespace = 'public'::regnamespace and t.typtype in ('e','c','d') and t.typrelid = 0
    union all
    select 'schema public ' || pg_get_userbyid(nspowner) from pg_namespace where nspname = 'public'`,
  rls: `
    select c.relname || ' rls=' || c.relrowsecurity || ' force=' || c.relforcerowsecurity as item
      from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p')`,
  politicas: `
    select tablename || ' ' || policyname || ' ' || permissive || ' ' || array_to_string(roles, ',') || ' ' || cmd
        || ' using=' || coalesce(qual, '-') || ' check=' || coalesce(with_check, '-') as item
      from pg_policies where schemaname = 'public'`,
  restricoes: `
    select conrelid::regclass::text || ' ' || conname || ' ' || contype::text || ' ' || pg_get_constraintdef(oid)
        || ' validada=' || convalidated || ' adiavel=' || condeferrable || '/' || condeferred as item
      from pg_constraint where connamespace = 'public'::regnamespace`,
  sequencias: `
    select sequencename || ' ' || data_type || ' start=' || start_value || ' inc=' || increment_by || ' min=' || min_value
        || ' max=' || max_value || ' ciclo=' || cycle || ' usada=' || (last_value is not null) || ' ultimo=' || coalesce(last_value::text, 'nunca') as item
      from pg_sequences where schemaname = 'public'`,
  indices: `select indexname || ' ' || indexdef as item from pg_indexes where schemaname = 'public'`,
  gatilhos: `
    select c.relname || ' ' || t.tgname || ' estado=' || t.tgenabled::text || ' ' || pg_get_triggerdef(t.oid) as item
      from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal`,
  colunas: `
    select table_name || '.' || column_name || ' ' || data_type || ' ' || coalesce(udt_name, '') || ' nulo=' || is_nullable
        || ' padrao=' || coalesce(column_default, '-') || ' gerada=' || coalesce(generation_expression, '-') as item
      from information_schema.columns where table_schema = 'public'`,
  tipos: `
    select t.typname || ' ' || t.typtype::text || ' ' || coalesce((select string_agg(e.enumlabel, ',' order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid), '')
        || coalesce(' base=' || format_type(t.typbasetype, t.typtypmod), '') as item
      from pg_type t where t.typnamespace = 'public'::regnamespace and t.typtype in ('e','c','d') and (t.typtype <> 'c' or t.typrelid = 0 or exists (select 1 from pg_class c where c.oid = t.typrelid and c.relkind = 'c'))`,
  visoes: `select viewname || ' ' || md5(definition) as item from pg_views where schemaname = 'public'`,
  // Dependências de objetos de public (tabelas, colunas, restrições/FKs,
  // padrões, funções, gatilhos, políticas, visões) para fora de public — o que
  // precisa existir no projeto novo antes da restauração. Referências dentro do
  // CORPO das funções não ficam em pg_depend; essas são cobertas pela
  // definição completa comparada em `funcoes` e pelas RPCs executadas no teste.
  dependencias_externas: `
    with dep as (
      select d.*, coalesce(
        (select c.relnamespace from pg_class c where d.classid = 'pg_class'::regclass and c.oid = d.objid),
        (select k.connamespace from pg_constraint k where d.classid = 'pg_constraint'::regclass and k.oid = d.objid),
        (select p.pronamespace from pg_proc p where d.classid = 'pg_proc'::regclass and p.oid = d.objid),
        (select c.relnamespace from pg_attrdef a join pg_class c on c.oid = a.adrelid where d.classid = 'pg_attrdef'::regclass and a.oid = d.objid),
        (select c.relnamespace from pg_trigger g join pg_class c on c.oid = g.tgrelid where d.classid = 'pg_trigger'::regclass and g.oid = d.objid),
        (select c.relnamespace from pg_policy o join pg_class c on c.oid = o.polrelid where d.classid = 'pg_policy'::regclass and o.oid = d.objid),
        (select c.relnamespace from pg_rewrite w join pg_class c on c.oid = w.ev_class where d.classid = 'pg_rewrite'::regclass and w.oid = d.objid)
      ) as ns
      from pg_depend d
    )
    select distinct pg_describe_object(refclassid, refobjid, refobjsubid) || ' <- ' || pg_describe_object(classid, objid, objsubid) || ' ' || deptype::text as item
      from dep
     where ns = 'public'::regnamespace
       and refclassid in ('pg_class'::regclass, 'pg_proc'::regclass, 'pg_type'::regclass, 'pg_namespace'::regclass, 'pg_extension'::regclass)
       and pg_describe_object(refclassid, refobjid, refobjsubid) !~ '(^|[ .])(pg_catalog|public)\\.'
       and pg_describe_object(refclassid, refobjid, refobjsubid) !~ '^(schema (public|pg_catalog)|type (pg_catalog\\.)?[a-z0-9_ ]+(\\[\\])?)$'`,
  // Privilégios que podem ser repassados (WITH GRANT OPTION), por papel.
  privilegios_grant_option: `
    select c.relname || ' ' || r.rolname || ' ' || priv || '_grant_option=' ||
           case when c.relkind = 'S' then has_sequence_privilege(r.oid, c.oid, priv || ' WITH GRANT OPTION') else has_table_privilege(r.oid, c.oid, priv || ' WITH GRANT OPTION') end as item
      from pg_class c cross join pg_roles r
      cross join lateral unnest(case when c.relkind = 'S' then array['USAGE','SELECT','UPDATE'] else array['SELECT','INSERT','UPDATE','DELETE'] end) priv
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m','S') and r.rolname !~ '^pg_' and not r.rolsuper
       and pg_get_userbyid(c.relowner) <> r.rolname
    union all
    select p.oid::regprocedure::text || ' ' || r.rolname || ' execute_grant_option=' || has_function_privilege(r.oid, p.oid, 'EXECUTE WITH GRANT OPTION')
      from pg_proc p cross join pg_roles r
     where p.pronamespace = 'public'::regnamespace and r.rolname !~ '^pg_' and not r.rolsuper and pg_get_userbyid(p.proowner) <> r.rolname`,
  // Privilégios padrão para objetos FUTUROS (ALTER DEFAULT PRIVILEGES), em
  // public ou globais do dono, com os itens da ACL ordenados.
  privilegios_padrao: `
    select pg_get_userbyid(d.defaclrole) || ' ' || coalesce(d.defaclnamespace::regnamespace::text, '*') || ' ' || d.defaclobjtype::text || ' '
        || (select string_agg(a::text, ',' order by a::text) from unnest(d.defaclacl) a) as item
      from pg_default_acl d
     where d.defaclnamespace in (0, 'public'::regnamespace)`,
  // Donos e permissões efetivas de todos os schemas que a aplicação usa.
  schemas: `
    select n.nspname || ' dono=' || pg_get_userbyid(n.nspowner) || ' ' || r.rolname
        || ' usage=' || has_schema_privilege(r.oid, n.oid, 'USAGE') || ' create=' || has_schema_privilege(r.oid, n.oid, 'CREATE') as item
      from pg_namespace n cross join pg_roles r
     where n.nspname in ('public', 'auth', 'storage', 'extensions', 'supabase_migrations') and r.rolname !~ '^pg_'`,
};

export type Catalog = Record<string, string[]>;

export async function catalog(client: Query): Promise<Catalog> {
  const out: Catalog = {};
  for (const [name, sql] of Object.entries(CATALOG_SQL)) {
    const { rows } = await client.query(sql);
    out[name] = rows.map((r) => String(r.item)).sort();
  }
  return out;
}

/** Diferenças por categoria (itens só na origem / só no destino), limitadas para leitura. */
export function catalogDiff(source: Catalog, target: Catalog, limit = 12) {
  const diff: Record<string, { soNaOrigem: string[]; soNoDestino: string[] }> = {};
  for (const name of Object.keys(source)) {
    const a = new Set(source[name]);
    const b = new Set(target[name] ?? []);
    const soNaOrigem = [...a].filter((x) => !b.has(x));
    const soNoDestino = [...b].filter((x) => !a.has(x));
    if (soNaOrigem.length || soNoDestino.length) diff[name] = { soNaOrigem: soNaOrigem.slice(0, limit), soNoDestino: soNoDestino.slice(0, limit) };
  }
  return diff;
}

/**
 * ACL explícita idêntica ao padrão do dono (acldefault) — a mesma permissão que
 * NULL. Devolve os itens no formato de `acl_bruta` ("rel x", "fn f(..)", "schema public").
 */
export async function aclsEqualToDefault(client: Query): Promise<Set<string>> {
  const norm = (acl: string) => `(select array_agg(a::text order by a::text) from unnest(${acl}) a)`;
  const { rows } = await client.query(`
    select 'rel ' || c.relname as item from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m','S') and c.relacl is not null
       and ${norm("c.relacl")} = ${norm(`acldefault(case when c.relkind = 'S' then 's' else 'r' end::"char", c.relowner)`)}
    union all
    select 'fn ' || p.oid::regprocedure::text from pg_proc p
     where p.pronamespace = 'public'::regnamespace and p.proacl is not null
       and ${norm("p.proacl")} = ${norm("acldefault('f', p.proowner)")}
    union all
    select 'schema public' from pg_namespace n
     where n.nspname = 'public' and n.nspacl is not null and ${norm("n.nspacl")} = ${norm("acldefault('n', n.nspowner)")}`);
  return new Set(rows.map((r) => String(r.item)));
}

/**
 * Diferenças de ACL bruta que NÃO se explicam por "padrão explícito × NULL".
 * Um lado pode ter o explícito igual ao padrão; o outro precisa ter NULL.
 */
export function unexplainedAclDiffs(source: string[], target: string[], sourceDefault: Set<string>, targetDefault: Set<string>) {
  const split = (item: string) => {
    const i = item.lastIndexOf(" ");
    return [item.slice(0, i), item.slice(i + 1)] as const;
  };
  const a = new Map(source.map(split));
  const b = new Map(target.map(split));
  const out: string[] = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const [x, y] = [a.get(key), b.get(key)];
    if (x === y) continue;
    const ok = (x === "NULL" && y !== undefined && targetDefault.has(key)) || (y === "NULL" && x !== undefined && sourceDefault.has(key));
    if (!ok) out.push(`${key}: origem=${x ?? "ausente"} destino=${y ?? "ausente"}`);
  }
  return out;
}

/**
 * Releitura de restrições CHECK pelo parser, como faz a restauração: cria cada
 * uma de novo (NOT VALID, numa transação desfeita) e devolve a definição que o
 * Postgres gera. Prova que a única diferença é de agrupamento (AND aninhado ×
 * AND achatado), sem mudar nada no banco.
 */
export async function reparsedChecks(client: Query, items: string[]) {
  const out = new Map<string, { antes: string; depois: string }>();
  await client.query("begin");
  try {
    for (const item of items) {
      const [table, name] = item.split(" ");
      const { rows } = await client.query(
        `select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = $1::regclass and conname = $2 and contype = 'c'`,
        [table, name],
      );
      if (!rows.length) continue;
      const antes = String(rows[0].def);
      const notValid = / NOT VALID$/;
      await client.query(`alter table ${table} add constraint reparse_tmp ${antes.replace(notValid, "")} not valid`);
      const again = await client.query(`select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = $1::regclass and conname = 'reparse_tmp'`, [table]);
      const depois = String(again.rows[0].def).replace(notValid, "") + (notValid.test(antes) ? " NOT VALID" : "");
      out.set(item, { antes, depois });
      await client.query(`alter table ${table} drop constraint reparse_tmp`);
    }
  } finally {
    await client.query("rollback");
  }
  return out;
}

/** Mesmo texto ignorando parênteses e espaços: só o agrupamento mudou. */
export const sameIgnoringParens = (x: string, y: string) => x.replace(/[()\s]/g, "") === y.replace(/[()\s]/g, "");
