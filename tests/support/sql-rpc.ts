/**
 * Adaptador `rpc(nome, argumentos)` sobre uma conexão SQL (pg ou PGlite), com
 * a mesma forma de resposta do supabase-js: `{ data, error }`, e o DETAIL do
 * Postgres em `error.details`. Argumentos objeto/array viajam como JSON, como
 * no PostgREST. Só para testes.
 */

type Queryable = { query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> };

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export function sqlRpc(client: Queryable) {
  return async (name: string, args: Record<string, unknown>) => {
    const keys = Object.keys(args);
    if (!IDENTIFIER.test(name) || keys.some((key) => !IDENTIFIER.test(key))) throw new Error(`rpc inválida: ${name}`);
    const sql = `select public.${name}(${keys.map((key, index) => `${key} => $${index + 1}`).join(", ")}) as value`;
    const params = keys.map((key) => {
      const value = args[key];
      return value !== null && typeof value === "object" ? JSON.stringify(value) : value;
    });
    try {
      const result = await client.query(sql, params);
      return { data: (result.rows[0] as { value: unknown } | undefined)?.value ?? null, error: null };
    } catch (error) {
      const failure = error as { message?: string; code?: string; detail?: string };
      return { data: null, error: { message: failure.message ?? String(error), code: failure.code ?? "XX000", details: failure.detail ?? null } };
    }
  };
}
