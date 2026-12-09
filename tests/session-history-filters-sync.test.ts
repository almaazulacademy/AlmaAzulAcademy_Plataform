/**
 * Histórico de Experiências (F2): sincronização dos filtros com a URL.
 *
 * Regressões cobertas:
 * - Defeito A: depois de "Limpar filtros" (ou voltar/avançar) o formulário
 *   mantinha os valores antigos, porque os campos não eram controlados e não
 *   acompanhavam a URL.
 * - Defeito B: no roteador do Next 15.5, a segunda navegação seguida dentro do
 *   histórico ficava suspensa para sempre (URL, lista e formulário presos na
 *   página anterior) quando a resposta era grande e chegava depois de ~150 ms.
 *   A página passou a navegar por documento dentro do histórico.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  DEFAULT_HISTORY_FILTERS,
  SESSION_HISTORY_PATH,
  historyDraftFromFilters,
  historyDraftHref,
  historyHref,
  parseHistoryFilters,
  type HistoryFilterOptions,
  type HistoryFilters,
} from "../lib/admin/session-history.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const source = (path: string) => readFileSync(join(ROOT, path), "utf8");
/** O código sem comentários: comentário que explica o que não se faz não conta. */
const code = (path: string) => source(path).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");

const EXPERIENCE = "e0000000-0000-4000-8000-000000000001";
const INSTRUCTOR = "a0000000-0000-4000-8000-000000000001";
const OPTIONS: HistoryFilterOptions = {
  bases: [{ slug: "lago-norte", id: "b1" }, { slug: "concha-acustica", id: "b2" }],
  experienceIds: [EXPERIENCE],
  instructorIds: [INSTRUCTOR],
};
const MONTH = "2026-12";
const DEFAULTS: HistoryFilters = { ...DEFAULT_HISTORY_FILTERS };

function parseHref(href: string) {
  const url = new URL(href, "http://local.test");
  assert.equal(url.pathname, SESSION_HISTORY_PATH);
  return parseHistoryFilters(Object.fromEntries(url.searchParams), OPTIONS);
}

test("rascunho → URL: canônica, sem parâmetro vazio e sempre na primeira página", () => {
  const draft = historyDraftFromFilters({ ...DEFAULTS, page: 7 } as HistoryFilters, MONTH);
  assert.equal(historyDraftHref(draft), SESSION_HISTORY_PATH, "padrão = endereço limpo");

  const href = historyDraftHref({ ...draft, period: "mes", month: "2026-11", base: "lago-norte" });
  assert.equal(href, "/admin/historico?periodo=mes&mes=2026-11&base=lago-norte");
  assert.doesNotMatch(href, /=(&|$)/, "nenhum parâmetro vazio");
  assert.doesNotMatch(href, /pagina=/, "aplicar volta à primeira página");

  // Campos de outro período não vão para a URL.
  assert.equal(historyDraftHref({ ...draft, period: "tudo", month: "2026-11", from: "2026-01-01" }), "/admin/historico?periodo=tudo");
  assert.equal(historyDraftHref({ ...draft, period: "personalizado", from: "2026-10-01", to: "2026-10-31", month: "2026-11" }), "/admin/historico?periodo=personalizado&de=2026-10-01&ate=2026-10-31");
  // Tamanho de página fora da lista cai no padrão; código desconhecido some.
  assert.equal(historyDraftHref({ ...draft, pageSize: "7", situation: "foo", period: "xyz" as never }), SESSION_HISTORY_PATH);
});

test("ida e volta: filtros validados → rascunho → URL → servidor devolvem os mesmos filtros", () => {
  const cases: HistoryFilters[] = [
    DEFAULTS,
    { ...DEFAULTS, period: "MONTH", month: "2026-11", base: "lago-norte" },
    { ...DEFAULTS, period: "CUSTOM", from: "2026-10-01", to: "2026-10-31", scope: "ALL" },
    { ...DEFAULTS, period: "CUSTOM", from: "2026-10-01", to: "" },
    { ...DEFAULTS, period: "ALL", experienceId: EXPERIENCE, instructorId: INSTRUCTOR, situation: "CANCELLED", withoutInstructor: true, pageSize: 100 },
  ];
  for (const filters of cases) {
    const { filters: parsed, notices } = parseHref(historyDraftHref(historyDraftFromFilters(filters, MONTH)));
    assert.deepEqual(notices, [], JSON.stringify(filters));
    assert.deepEqual(parsed, { ...filters, page: 1 });
  }
});

test("rascunho nasce exatamente da URL validada (o que a tela mostra = o que a URL descreve)", () => {
  const { filters } = parseHref("/admin/historico?periodo=mes&mes=2026-11&base=concha-acustica&escopo=todas&por-pagina=50&pagina=2&situacao=cancelada&sem-instrutor=1");
  assert.deepEqual(historyDraftFromFilters(filters, MONTH), {
    period: "mes", month: "2026-11", from: "", to: "", scope: "todas", base: "concha-acustica",
    experienceId: "", instructorId: "", situation: "cancelada", withoutInstructor: true, pageSize: "50",
  });
  // Parâmetros inválidos: o servidor descarta, e o formulário mostra o padrão, não o lixo da URL.
  const invalid = parseHref("/admin/historico?periodo=xyz&base=inexistente&por-pagina=7&situacao=foo&sem-instrutor=2&experiencia=nao-uuid");
  assert.deepEqual(historyDraftFromFilters(invalid.filters, MONTH), historyDraftFromFilters(DEFAULTS, MONTH));
  // Sem mês na URL, o campo de mês sugere o mês corrente.
  assert.equal(historyDraftFromFilters(DEFAULTS, MONTH).month, MONTH);
});

test("formulário: campos controlados pelo rascunho, nunca defaultValue/defaultChecked", () => {
  const form = code("components/admin/history/history-filters.tsx");
  assert.match(form, /^"use client";/);
  assert.doesNotMatch(form, /defaultValue|defaultChecked/, "valor inicial preso na primeira montagem foi o defeito A");
  for (const name of ["periodo", "mes", "de", "ate", "escopo", "base", "experiencia", "instrutor", "situacao", "por-pagina"]) {
    assert.match(form, new RegExp(`name="${name}" value=\\{draft\\.`), `${name} controlado`);
  }
  assert.match(form, /name="sem-instrutor" value="1" checked=\{draft\.withoutInstructor\}/);
  assert.match(form, /useState<HistoryFilterDraft>\(applied\)/, "rascunho nasce dos filtros validados");
  assert.match(form, /autoComplete="off"/, "sem restauração de campos pelo navegador");
  assert.match(form, /addEventListener\("pageshow"/, "página vinda do cache de voltar/avançar redesenha o formulário");
  assert.match(form, /if \(event\.persisted\) setGeneration/);
  assert.doesNotMatch(form, /location\.reload|router\.refresh/, "sem recarregar a página");
});

test("aplicar e limpar: URL canônica por navegação de documento; sem roteador do Next dentro do histórico", () => {
  const form = code("components/admin/history/history-filters.tsx");
  assert.match(form, /event\.preventDefault\(\);\s*const href = historyDraftHref\(draft\);[\s\S]*?setPending\(true\);\s*window\.location\.assign\(href\);/);
  // Envio repetido do mesmo endereço com navegação pendente é ignorado.
  assert.match(form, /if \(last && last\.href === href && Date\.now\(\) - last\.at < DUPLICATE_SUBMIT_WINDOW_MS\) return;\s*lastSubmit\.current = \{ href, at: Date\.now\(\) \};/);
  assert.doesNotMatch(form, /useRouter|router\.push|next\/link|next\/form/, "o roteador do Next prendia a 2ª navegação seguida");
  assert.match(form, /<a\s+href=\{SESSION_HISTORY_PATH\}/, "Limpar filtros é um link comum");
  assert.match(form, /setDraft\(historyDraftFromFilters\(\{ \.\.\.DEFAULT_HISTORY_FILTERS \}, currentMonth\)\)/, "limpar zera também edições não aplicadas");
  assert.match(form, /method="get"/, "sem JavaScript, o GET continua funcionando");

  const page = code("app/admin/historico/page.tsx");
  assert.doesNotMatch(page, /next\/link|<Link/, "paginação e atalhos do histórico são links comuns");
  assert.ok((page.match(/<a href=\{/g) ?? []).length >= 5, "Anterior, Próxima, Limpar, Ver todo o histórico, Primeira página");
  assert.match(page, /key=\{historyHref\(filters, \{ page: filters\.page \}\)\}/, "cada URL (filtros e página) monta o formulário do zero");
});

test("chave do formulário muda com qualquer filtro ou página e é estável para a mesma URL", () => {
  const key = (filters: HistoryFilters) => historyHref(filters, { page: filters.page });
  const a = { ...DEFAULTS, base: "lago-norte" };
  assert.equal(key(a), key({ ...a }));
  assert.notEqual(key(a), key({ ...a, page: 2 }));
  assert.notEqual(key(a), key({ ...a, base: "" }));
  assert.notEqual(key(a), key({ ...a, pageSize: 50 }));
  assert.notEqual(key(a), key({ ...a, withoutInstructor: true }));
});

test("menu lateral: só o Histórico abre por navegação de documento; as demais áreas seguem com o Link do Next", () => {
  const shell = code("components/admin/admin-shell.tsx");
  assert.match(shell, /href: "\/admin\/historico", label: "Histórico de Experiências", icon: History, document: true/);
  assert.equal((shell.match(/document: true/g) ?? []).length, 1, "nenhum outro item vira navegação de documento");
  assert.match(shell, /const ItemLink = item\.document \? "a" : Link;/);
  // Mesmo destaque, estilo e fechamento do menu mobile para os dois tipos de link.
  assert.match(shell, /<ItemLink[\s\S]*?onClick=\{\(\) => setMobileOpen\(false\)\}[\s\S]*?aria-current=\{active \? "page" : undefined\}/);
  // A flag continua decidindo se o item existe.
  assert.match(shell, /item\.href === "\/admin\/presenca" && historyEnabled/);
});
