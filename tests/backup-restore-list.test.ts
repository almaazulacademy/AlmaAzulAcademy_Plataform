/**
 * Regressão da homologação em Supabase gerenciado (09/12): a restauração
 * completa falhou com "permission denied to change default privileges" porque
 * o dump traz os privilégios padrão do papel supabase_admin, que a plataforma
 * cria em todo projeto e o usuário postgres não pode alterar.
 * Roda sem Postgres: índice real de `pg_restore --list` (só os tipos de entrada).
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

const LIB = join(import.meta.dirname, "..", "scripts", "backup", "lib.sh");
const TOC = [
  ";",
  "; Archive created at 2026-12-09 22:57:41 UTC",
  "6; 2615 2200 SCHEMA - public pg_database_owner",
  "4321; 0 0 COMMENT - SCHEMA public pg_database_owner",
  "300; 1259 17001 TABLE public reservations postgres",
  "3001; 0 17001 TABLE DATA public reservations postgres",
  "400; 1255 17100 FUNCTION public admin_session_instructors_set(uuid, uuid, integer, jsonb, text) postgres",
  "2825; 826 16490 DEFAULT ACL public DEFAULT PRIVILEGES FOR SEQUENCES postgres",
  "2803; 826 16491 DEFAULT ACL public DEFAULT PRIVILEGES FOR SEQUENCES supabase_admin",
  "2826; 826 16489 DEFAULT ACL public DEFAULT PRIVILEGES FOR FUNCTIONS postgres",
  "2805; 826 16493 DEFAULT ACL public DEFAULT PRIVILEGES FOR FUNCTIONS supabase_admin",
  "2824; 826 16488 DEFAULT ACL public DEFAULT PRIVILEGES FOR TABLES postgres",
  "2804; 826 16492 DEFAULT ACL public DEFAULT PRIVILEGES FOR TABLES supabase_admin",
  "5000; 0 0 ACL public TABLE reservations postgres",
].join("\n");

const useList = () => {
  const r = spawnSync("bash", ["-c", `set -Eeuo pipefail; . "${LIB}"; restore_use_list`], { input: TOC + "\n", encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split("\n");
};

test("restauração: privilégios padrão do supabase_admin ficam de fora", () => {
  const out = useList();
  assert.equal(out.filter((l) => l.endsWith(" supabase_admin")).length, 0);
});

test("restauração: privilégios padrão do postgres, tabelas, dados, funções e ACLs continuam", () => {
  const out = useList();
  for (const kind of ["SEQUENCES", "FUNCTIONS", "TABLES"]) {
    assert.ok(out.includes(`28${kind === "SEQUENCES" ? "25" : kind === "FUNCTIONS" ? "26" : "24"}; 826 ${kind === "SEQUENCES" ? "16490" : kind === "FUNCTIONS" ? "16489" : "16488"} DEFAULT ACL public DEFAULT PRIVILEGES FOR ${kind} postgres`), kind);
  }
  for (const needle of ["TABLE public reservations", "TABLE DATA public reservations", "FUNCTION public admin_session_instructors_set", "ACL public TABLE reservations"]) {
    assert.ok(out.some((l) => l.includes(needle)), needle);
  }
  assert.equal(out.length, 7);
});

test("restauração: o schema public e comentários de cabeçalho não são recriados", () => {
  const out = useList();
  assert.ok(!out.some((l) => l.startsWith(";") || l.includes(" SCHEMA - public ")));
});
