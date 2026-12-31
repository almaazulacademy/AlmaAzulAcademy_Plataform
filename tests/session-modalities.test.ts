/**
 * Duração e valor das remadas: o Cápsula Bar tem formatos de 1 hora e de 1h30;
 * no Lago Norte, desde janeiro/2027, a experiência é única, de 1h30.
 *
 * O site nunca deduz preço nem duração do dia da semana: lê os dois da sessão.
 * Estes testes cobrem a apresentação — o rótulo da duração, os feriados de
 * Brasília, o resumo por formato, o texto das páginas do Lago Norte e a frase
 * de duração do e-mail — com sessões no formato em que o banco as grava (UTC).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { validateExperienceEditorial } from "../lib/editorial/experience.ts";
import { imersaoParanoaFallback } from "../lib/editorial/imersao-paranoa.ts";
import { applyModalityCopy, PHOTO_NOTE, PHOTO_QUESTION } from "../lib/editorial/modality-copy.ts";
import {
  CAPSULA_BAR_CAPACITY,
  experienceModalities,
  modalityAvailability,
  WEEKDAY_TEXT,
  WEEKDAY_TITLE,
  WEEKEND_TEXT,
  WEEKEND_TITLE,
} from "../lib/editorial/modalities.ts";
import { mapBookingSession } from "../lib/reservations/data.ts";
import { refinePublicExperience } from "../lib/editorial/refine.ts";
import { DURATION_NOTE, durationNoteFor } from "../lib/reservations/confirmation-email.ts";
import { brasiliaHolidayName, easterSunday } from "../lib/sessions/holidays.ts";
import {
  describeWeekdays,
  formatDurationLabel,
  formatExperienceDuration,
  hasSeveralTimesOnSameDay,
  sessionHolidayName,
  summarizeModalities,
} from "../lib/sessions/modality.ts";

function source(path: string) {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

function migrationEditorialFrom(file: string) {
  const match = source(`supabase/migrations/${file}`).match(/\$editorial\$\s*(\{[\s\S]*?\})\s*\$editorial\$::jsonb/)!;
  return JSON.parse(match[1]);
}

function migrationEditorial(file: string) {
  const match = source(`supabase/migrations/${file}`).match(/\$editorial\$\s*(\{[\s\S]*?\})\s*\$editorial\$::jsonb/)!;
  return JSON.parse(match[1]);
}

/** Horário local de Brasília (UTC−3) para o ISO que o banco grava. */
function at(local: string) {
  return new Date(`${local}:00-03:00`).toISOString();
}

const session = (local: string, durationMinutes: number, priceCents: number) => ({ startsAt: at(local), durationMinutes, priceCents });

test("a duração é escrita como o cliente lê", () => {
  assert.equal(formatDurationLabel(60), "1 hora");
  assert.equal(formatDurationLabel(90), "1h30");
  assert.equal(formatDurationLabel(120), "2 horas");
  assert.equal(formatDurationLabel(75), "1h15");
  assert.equal(formatDurationLabel(45), "45 minutos");
  assert.equal(formatDurationLabel(0), "");
  assert.equal(formatExperienceDuration(60), "1 hora de experiência");
  assert.equal(formatExperienceDuration(90), "1h30 de experiência");
});

test("feriados de Brasília: nacionais, distritais e Sexta-feira Santa", () => {
  assert.deepEqual(easterSunday(2026), { month: 4, day: 5 });
  assert.deepEqual(easterSunday(2027), { month: 3, day: 28 });
  assert.equal(brasiliaHolidayName("2026-12-25"), "Natal");
  assert.equal(brasiliaHolidayName("2026-11-20"), "Dia Nacional de Zumbi e da Consciência Negra");
  assert.equal(brasiliaHolidayName("2026-11-30"), "Dia do Evangélico");
  assert.equal(brasiliaHolidayName("2026-04-21"), "Tiradentes e Aniversário de Brasília");
  assert.equal(brasiliaHolidayName("2026-04-03"), "Sexta-feira Santa");
  assert.equal(brasiliaHolidayName("2027-03-26"), "Sexta-feira Santa");
  // Véspera de Natal e de Ano-Novo não são feriado; Carnaval e Corpus Christi são ponto facultativo.
  for (const day of ["2026-12-24", "2026-12-31", "2026-02-17", "2026-06-04", "2026-12-01"]) assert.equal(brasiliaHolidayName(day), null, day);
  // O dia é o local de Brasília, não o de UTC: 25/12 às 22h em Brasília já é 26/12 em UTC.
  assert.equal(sessionHolidayName(at("2026-12-25T22:00")), "Natal");
  assert.equal(sessionHolidayName(at("2026-12-24T22:00")), null);
});

test("os dias de cada formato são descritos sem ambiguidade", () => {
  assert.equal(describeWeekdays([1, 3, 5]), "segundas, quartas e sextas");
  assert.equal(describeWeekdays([5, 4, 3, 2, 1]), "segunda a sexta");
  assert.equal(describeWeekdays([6, 7]), "sábados e domingos");
  assert.equal(describeWeekdays([7]), "domingos");
  assert.equal(describeWeekdays([6]), "sábados");
  assert.equal(describeWeekdays([1, 2, 3, 4, 5, 6, 7]), "todos os dias");
  assert.equal(describeWeekdays([]), "");
});

test("Sunset do Cápsula Bar: dia útil 17:30/60/R$ 60 e fim de semana 17:00/90/R$ 70, com o Natal à parte", () => {
  const sessions = [
    session("2026-12-21T17:30", 60, 6000), // segunda
    session("2026-12-23T17:30", 60, 6000), // quarta
    session("2026-12-24T17:30", 60, 6000), // quinta, véspera: dia útil
    session("2026-12-25T17:30", 60, 6000), // sexta, Natal
    session("2026-12-26T17:00", 90, 7000), // sábado
    session("2026-12-27T17:00", 90, 7000), // domingo
  ];
  const [weekday, weekend] = summarizeModalities(sessions);
  assert.deepEqual(
    { ...weekday },
    { durationMinutes: 60, priceCents: 6000, times: ["17:30"], weekdays: [1, 3, 4], holidays: ["2026-12-25"], sessionCount: 4 },
  );
  assert.deepEqual(
    { ...weekend },
    { durationMinutes: 90, priceCents: 7000, times: ["17:00"], weekdays: [6, 7], holidays: [], sessionCount: 2 },
  );
});

test("Sunset do Lago Norte: segunda/quarta/sexta 17:30 de 1 hora e domingo 17:00 de 1h30", () => {
  const groups = summarizeModalities([
    session("2026-12-07T17:30", 60, 6000),
    session("2026-12-09T17:30", 60, 6000),
    session("2026-12-11T17:30", 60, 6000),
    session("2026-12-13T17:00", 90, 7000),
  ]);
  assert.deepEqual(groups.map((group) => [formatDurationLabel(group.durationMinutes), group.priceCents, describeWeekdays(group.weekdays), group.times]), [
    ["1 hora", 6000, "segundas, quartas e sextas", ["17:30"]],
    ["1h30", 7000, "domingos", ["17:00"]],
  ]);
});

test("Nascer do Sol: 05:30 de 1 hora durante a semana e 05:00 de 1h30 aos sábados não são 'turmas no mesmo dia'", () => {
  const sessions = [
    session("2026-12-07T05:30", 60, 6000),
    session("2026-12-09T05:30", 60, 6000),
    session("2026-12-12T05:00", 90, 7000),
    session("2026-11-28T05:30", 90, 7000), // sábado de novembro, ainda no horário antigo
  ];
  assert.equal(hasSeveralTimesOnSameDay(sessions), false);
  const [weekday, saturday] = summarizeModalities(sessions);
  assert.deepEqual([weekday.times, describeWeekdays(weekday.weekdays)], [["05:30"], "segundas e quartas"]);
  assert.deepEqual([saturday.times, describeWeekdays(saturday.weekdays)], [["05:00", "05:30"], "sábados"]);
});

test("Imersão Paranoá continua com três turmas no mesmo dia", () => {
  assert.equal(hasSeveralTimesOnSameDay([
    session("2026-12-05T09:00", 90, 7000),
    session("2026-12-05T12:00", 90, 7000),
    session("2026-12-05T15:00", 90, 7000),
  ]), true);
});

test("feriado em dia útil com a experiência tradicional fica no formato de 1h30, não vira 'sextas'", () => {
  // 20/11/2026 é sexta-feira e feriado da Consciência Negra.
  const [group] = summarizeModalities([session("2026-11-20T09:00", 90, 7000), session("2026-11-21T09:00", 90, 7000)]);
  assert.deepEqual([group.weekdays, group.holidays], [[6], ["2026-11-20"]]);
});

test("sessão com preço ou duração especial forma um grupo próprio e mostra a duração real", () => {
  const groups = summarizeModalities([session("2026-12-19T16:00", 75, 8500), session("2026-12-19T09:00", 90, 7000)]);
  assert.deepEqual(groups.map((group) => [group.durationMinutes, group.priceCents]), [[75, 8500], [90, 7000]]);
  assert.equal(formatExperienceDuration(75), "1h15 de experiência");
});

test("dois formatos só na Sunset do Cápsula Bar; Lago Norte tem experiência única", () => {
  assert.equal(CAPSULA_BAR_CAPACITY, 12);
  const config = experienceModalities("remada-sunset-concha-acustica")!;
  assert.equal(config.capacity, 12);
  // Sem programação fixa: dias e horários vêm das turmas abertas.
  assert.deepEqual(config.items.map((item) => [item.durationMinutes, item.priceCents, item.schedule]), [[60, 6000, null], [90, 7000, null]]);
  // Formato único: a página usa o quadro de turmas, com os horários das sessões abertas.
  for (const slug of ["remada-sunset", "remada-nascer-do-sol", "imersao-paranoa", "rota-ermida-ponte-jk"]) {
    assert.equal(experienceModalities(slug), null, slug);
  }
});

test("Sunset do Cápsula Bar: texto atemporal, sem dia nem horário fixo", () => {
  const { items } = experienceModalities("remada-sunset-concha-acustica")!;
  assert.deepEqual(items.map((item) => item.eyebrow), ["Formato de 1 hora", "Formato de 1h30"]);
  for (const item of items) {
    assert.equal(item.schedule, null);
    assert.doesNotMatch(`${item.eyebrow} ${item.title} ${item.text}`, /segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado|domingo|semana|às \d|R\$/i);
  }
});

test("Sunset do Cápsula Bar: valor e disponibilidade vêm das turmas de dezembro e de janeiro", () => {
  const [short, long] = experienceModalities("remada-sunset-concha-acustica")!.items;
  const december = summarizeModalities([
    session("2026-12-21T17:30", 60, 6000), // segunda
    session("2026-12-25T17:00", 90, 7000), // sexta, Natal
    session("2026-12-30T17:00", 90, 7000), // quarta de 1h30: o formato não depende do dia
  ]);
  const january = summarizeModalities([
    session("2027-01-05T17:30", 60, 6000), // terça
    session("2027-01-07T17:30", 60, 6000), // quinta
    session("2027-01-09T17:00", 90, 7000), // sábado
    session("2027-01-10T17:00", 90, 7000), // domingo
  ]);
  for (const groups of [december, january]) {
    assert.deepEqual(modalityAvailability(short, groups), { open: true, pricesCents: [6000] });
    assert.deepEqual(modalityAvailability(long, groups), { open: true, pricesCents: [7000] });
  }
  // Preço novo na sessão aparece sem mudar o código; sem turma, nenhum valor é prometido.
  const changed = summarizeModalities([session("2027-02-02T17:30", 60, 6500), session("2027-02-04T17:30", 60, 6000)]);
  assert.deepEqual(modalityAvailability(short, changed), { open: true, pricesCents: [6000, 6500] });
  assert.deepEqual(modalityAvailability(long, changed), { open: false, pricesCents: [] });
});

test("formato com programação fixa fica ligado à duração e ao preço aprovados", () => {
  const weekday = { ...experienceModalities("remada-sunset-concha-acustica")!.items[0], schedule: "Terças, às 17h30" };
  assert.deepEqual(modalityAvailability(weekday, [{ durationMinutes: 60, priceCents: 6000 }]), { open: true, pricesCents: [6000] });
  assert.deepEqual(modalityAvailability(weekday, [{ durationMinutes: 60, priceCents: 6500 }]), { open: false, pricesCents: [6000] });
  assert.deepEqual(modalityAvailability(weekday, []), { open: false, pricesCents: [6000] });
});

test("Nascer do Sol: some o 6h, a chegada às 5h50 e as 28 pessoas", () => {
  const editorial = migrationEditorial("202608040001_remada_nascer_do_sol.sql");
  const revised = refinePublicExperience({ ...imersaoParanoaFallback, slug: "remada-nascer-do-sol", editorial });
  const text = JSON.stringify(revised.editorial);
  for (const stale of [/\b6h\b/, /5h50/, /28 pessoas/, /Capacidade padrão/, /sextas-feiras e sábados/, /Remada de 1h30 com banho/]) assert.doesNotMatch(text, stale);
  assert.equal(revised.editorial.hero.title, "Comece o dia onde tudo desperta.");
  assert.deepEqual(revised.editorial.hero.details, ["Duração: 1h30", "Horário: entre 5h e 5h30", "Nível: iniciantes ao avançado"]);
  assert.deepEqual(revised.editorial.quickFacts.map((fact) => fact.label), ["Duração", "Horário de saída", "Chegada recomendada", "Local", "Nível", "Valor"]);
  assert.match(revised.editorial.faq!.items.find((item) => item.question === "Que horas devo chegar?")!.answer, /10 minutos antes do horário da sua turma/);
  assert.equal(validateExperienceEditorial(revised.editorial, true).success, true);
  assert.deepEqual(refinePublicExperience(revised), revised, "aplicar de novo não muda nada");
});

test("Sunset do Lago Norte: título novo, sem 28 pessoas nem 'sextas-feiras e domingos'", () => {
  const editorial = migrationEditorial("202608030003_remada_sunset.sql");
  const revised = refinePublicExperience({ ...imersaoParanoaFallback, slug: "remada-sunset", editorial });
  const text = JSON.stringify(revised.editorial);
  for (const stale of [/28 pessoas/, /sextas-feiras e domingos/, /termina em uma prainha/]) assert.doesNotMatch(text, stale);
  assert.equal(revised.editorial.hero.title, "O melhor pôr do sol de Brasília, no seu ritmo.");
  assert.equal(revised.editorial.quickFacts.find((fact) => fact.label === "Duração")?.value, "1h30");
  assert.equal(revised.editorial.quickFacts.find((fact) => fact.label === "Valor")?.value, "R$ 70 por pessoa");
  assert.equal(validateExperienceEditorial(revised.editorial, true).success, true);
});

test("Lago Norte: experiência única de 1h30 por R$ 70, sem aula de 1 hora nem dia fixo da semana", () => {
  for (const [slug, file] of [["remada-nascer-do-sol", "202608040001_remada_nascer_do_sol.sql"], ["remada-sunset", "202608030003_remada_sunset.sql"]] as const) {
    const revised = refinePublicExperience({ ...imersaoParanoaFallback, slug, editorial: migrationEditorial(file) });
    const facts = Object.fromEntries(revised.editorial.quickFacts.map((fact) => [fact.label, fact.value]));
    assert.deepEqual([facts["Duração"], facts.Valor], ["1h30", "R$ 70 por pessoa"], slug);
    const text = [...pageTexts(revised), ...revised.editorial.hero.details, ...Object.values(facts), ...revised.editorial.faq!.items.map((item) => item.answer)].join("\n");
    assert.doesNotMatch(text, /1 hora\b|1h ou|60 min|R\$ ?60|durante a semana|segundas|ter[çc]as|quartas|quintas|sextas|s[áa]bados?|domingos?/i, slug);
    assert.match(text, /1h30/, slug);
    assert.match(text, /experiência anterior|Não é necessário ter experiência/, slug);
  }
  const nascer = refinePublicExperience({ ...imersaoParanoaFallback, slug: "remada-nascer-do-sol", editorial: migrationEditorial("202608040001_remada_nascer_do_sol.sql") });
  assert.equal(
    nascer.editorial.about.paragraphs[0],
    "A Remada do Nascer do Sol é uma experiência de 1h30 no Lago Paranoá, ideal para começar o dia em contato com a natureza e contemplar o amanhecer de Brasília. O horário de saída pode variar entre 5h e 5h30, conforme a época do ano. Consulte as próximas datas disponíveis e escolha sua experiência.",
  );
});

test("texto já reescrito pela equipe no painel passa intacto", () => {
  const editorial = migrationEditorial("202608040001_remada_nascer_do_sol.sql");
  editorial.hero.subtitle = "Texto novo escrito pela equipe.";
  editorial.quickFacts[1].value = "5h15";
  const revised = applyModalityCopy({ ...imersaoParanoaFallback, slug: "remada-nascer-do-sol", editorial });
  assert.equal(revised.editorial.hero.subtitle, "Texto novo escrito pela equipe.");
  assert.equal(revised.editorial.quickFacts.find((fact) => fact.label === "Horário de saída")?.value, "5h15");
});

test("o Cápsula Bar mantém o texto aplicado na revisão de dezembro e as outras experiências não mudam", () => {
  const experience = structuredClone(imersaoParanoaFallback);
  assert.deepEqual(applyModalityCopy(experience), experience);
  assert.deepEqual(applyModalityCopy({ ...experience, slug: "remada-sunset-concha-acustica" }).editorial, experience.editorial);
});

test("e-mail do Lago Norte: 1h30 continua palavra por palavra; a turma de 1 hora diz 1 hora", () => {
  assert.equal(durationNoteFor(90), DURATION_NOTE);
  assert.equal(durationNoteFor(undefined), DURATION_NOTE);
  assert.equal(durationNoteFor(null), DURATION_NOTE);
  assert.equal(durationNoteFor(60), "A experiência dura em torno de 1 hora.");
});

test("telas: cartão da turma mostra a duração; quadro de turmas só fala em 'mesmo dia' quando é verdade", () => {
  const grid = source("components/sessions-section.tsx");
  assert.match(grid, /formatExperienceDuration\(session\.durationMinutes\)/);
  assert.match(grid, /brasiliaHolidayName\(day\.dayKey\)/);
  const board = source("components/session-times.tsx");
  assert.match(board, /sameDay=\{hasSeveralTimesOnSameDay\(result\.sessions\)\}/);
  assert.match(board, /O horário de início muda conforme a data/);
  const landing = source("components/experience-landing.tsx");
  assert.match(landing, /experienceModalities\(experience\.slug\)/);
  const modalities = source("components/experience-modalities.tsx");
  assert.match(modalities, /para acompanhar a abertura de novas turmas\./);
  assert.match(modalities, /href="\/agenda"/);
  assert.doesNotMatch(modalities, /em breve/);
  assert.match(modalities, /Até \{modalities\.capacity\} participantes por turma/);
  // Agenda e resumo da reserva continuam lendo duração e preço da sessão.
  assert.match(source("components/agenda-sessions.tsx"), /formatExperienceDuration\(session\.durationMinutes\)/);
  assert.match(source("components/reservation/reservation-summary.tsx"), /formatExperienceDuration\(session\.durationMinutes\)/);
  assert.match(source("components/reservation/reservation-summary.tsx"), /fullCents=\{session\.priceCents \* quantity\}/);
});

test("formato de 1 hora não promete banho, prainha nem fotos; o de 1h30 mantém as paradas do roteiro", () => {
  assert.equal(WEEKDAY_TITLE, "Uma pausa na rotina");
  assert.equal(WEEKEND_TITLE, "Mais tempo para viver o lago");
  assert.doesNotMatch(WEEKDAY_TEXT, /banho|prainha|foto/i);
  assert.match(WEEKEND_TEXT, /paradas previstas no roteiro/);
  const [short, long] = experienceModalities("remada-sunset-concha-acustica")!.items;
  assert.deepEqual([short.title, short.text, long.title, long.text], [WEEKDAY_TITLE, WEEKDAY_TEXT, WEEKEND_TITLE, WEEKEND_TEXT]);
});

/** Frases que prometem banho, prainha ou fotos sem ligar às paradas do roteiro. */
function unscopedActivityPromises(texts: string[]) {
  return texts.filter((text) => /banho|prainha|foto/i.test(text) && !/paradas (previstas|do roteiro)/.test(text));
}

function pageTexts(editorial: ReturnType<typeof refinePublicExperience>) {
  const content = editorial.editorial;
  return [
    editorial.summary,
    content.hero.subtitle,
    ...content.about.paragraphs,
    content.gallery?.description ?? "",
    content.steps?.description ?? "",
    ...(content.steps?.items ?? []).flatMap((item) => [item.title, item.description]),
    ...(content.included?.items ?? []).map((item) => item.title),
    ...(content.whatToBring?.items ?? []),
    content.reservations.description,
    content.seo.description,
  ];
}

test("Lago Norte: banho, prainha e fotos só aparecem associados às paradas do roteiro", () => {
  const nascer = refinePublicExperience({
    ...imersaoParanoaFallback,
    slug: "remada-nascer-do-sol",
    summary: "Uma remada nas primeiras luzes do dia, com banho no lago, café preto dentro da canoa e os sons da natureza ao redor.",
    editorial: migrationEditorial("202608040001_remada_nascer_do_sol.sql"),
  });
  assert.deepEqual(unscopedActivityPromises(pageTexts(nascer)), []);
  assert.equal(nascer.summary, "Uma remada nas primeiras luzes do dia, com os sons da natureza ao redor.");
  assert.ok(nascer.editorial.included!.items.some((item) => item.title === "Paradas previstas no roteiro"));

  const sunsetEditorial = migrationEditorial("202608030003_remada_sunset.sql");
  // Textos como estão hoje em produção (revisados pelo painel depois da migration).
  sunsetEditorial.gallery.description = "Uma remada ao entardecer com pausas para banho, contemplação e as últimas luzes do dia no Lago Paranoá.";
  sunsetEditorial.steps.items[2] = {
    title: "Banho, contemplação e prainha",
    description: "Durante o percurso, fazemos pausas prolongadas para banho e contemplação. A experiência termina em uma prainha, acompanhando as últimas luzes do pôr do sol antes do retorno à base.",
  };
  sunsetEditorial.included.items = sunsetEditorial.included.items.map((item: { title: string }) => item.title.startsWith("Paradas") ? { ...item, title: "Paradas para banho e contemplação" } : item);
  const sunset = refinePublicExperience({
    ...imersaoParanoaFallback,
    slug: "remada-sunset",
    summary: "Uma remada ao entardecer com pausas para banho, contemplação e as últimas luzes do dia no Lago Paranoá.",
    editorial: sunsetEditorial,
  });
  assert.deepEqual(unscopedActivityPromises(pageTexts(sunset)), []);
  assert.equal(sunset.editorial.steps!.items[2].title, "O pôr do sol na água");
  assert.equal(validateExperienceEditorial(sunset.editorial, true).success, true);
});

test("resumo da reserva recebe a mesma revisão da página e mantém preço e duração da sessão", () => {
  const nascer = mapBookingSession({
    id: "s1",
    experience_slug: "remada-nascer-do-sol",
    experience_title: "Remada do Nascer do Sol",
    experience_summary: "Uma remada nas primeiras luzes do dia, com banho no lago, café preto dentro da canoa e os sons da natureza ao redor.",
    starts_at: at("2026-12-07T05:30"),
    duration_minutes: 60,
    price_cents: 6000,
    remaining_spots: 24,
  });
  assert.equal(nascer.experienceSummary, "Uma remada nas primeiras luzes do dia, com os sons da natureza ao redor.");
  assert.deepEqual([nascer.durationMinutes, nascer.priceCents], [60, 6000]);
  const sunset = mapBookingSession({ experience_slug: "remada-sunset", experience_summary: "Uma remada ao entardecer com pausas para banho, contemplação e as últimas luzes do dia no Lago Paranoá.", duration_minutes: 90, price_cents: 7000 });
  assert.equal(sunset.experienceSummary, "Uma remada ao entardecer para contemplar as últimas luzes do dia no Lago Paranoá.");
  assert.deepEqual([sunset.durationMinutes, sunset.priceCents], [90, 7000]);
  // Outras experiências e eventos passam intactos.
  const rota = mapBookingSession({ experience_slug: "rota-ermida-ponte-jk", experience_summary: "Com parada para banho na prainha.", duration_minutes: 90, price_cents: 7000 });
  assert.equal(rota.experienceSummary, "Com parada para banho na prainha.");
});

/** Toda menção a foto/registro fotográfico em texto que o cliente lê. */
function photoMentions(experience: ReturnType<typeof refinePublicExperience>) {
  const content = experience.editorial;
  return [
    ...pageTexts(experience),
    ...(content.faq?.items ?? []).flatMap((item) => [item.question, item.answer]),
    ...content.quickFacts.map((fact) => fact.value),
    ...content.hero.details,
  ].filter((text) => /foto/i.test(text));
}

test("fotos nunca aparecem como entrega garantida: só o texto aprovado, nos dois formatos", () => {
  assert.equal(PHOTO_NOTE, "Durante a experiência, nossa equipe poderá realizar registros fotográficos para guardar momentos especiais da remada.");
  for (const [slug, file] of [["remada-nascer-do-sol", "202608040001_remada_nascer_do_sol.sql"], ["remada-sunset", "202608030003_remada_sunset.sql"]] as const) {
    const editorial = migrationEditorial(file);
    const revised = refinePublicExperience({ ...imersaoParanoaFallback, slug, editorial });
    assert.ok(!revised.editorial.included!.items.some((item) => /foto/i.test(item.title)), `${slug}: foto fora de "O que está incluído"`);
    assert.deepEqual(photoMentions(revised).filter((text) => text !== PHOTO_NOTE && text !== PHOTO_QUESTION), [], slug);
    assert.equal(revised.editorial.faq!.items.find((item) => item.question === PHOTO_QUESTION)?.answer, PHOTO_NOTE, slug);
    assert.deepEqual(refinePublicExperience(revised), revised, `${slug}: idempotente (FAQ de fotos não duplica)`);
  }
  // O quadro de formatos não fala de fotos nem promete banho no formato de 1 hora.
  assert.doesNotMatch(`${WEEKDAY_TEXT} ${WEEKEND_TEXT}`, /foto/i);
  // A Sunset do Cápsula não promete fotos: a página fica como está.
  const capsula = migrationEditorialFrom("202610080001_capsula_bar_launch.sql");
  assert.doesNotMatch(JSON.stringify({ ...capsula, about: { ...capsula.about, image: null }, reservations: { ...capsula.reservations, image: null } }), /foto|garantid/i);
});

test("1h30: paradas do roteiro com banho só como possibilidade", () => {
  const sunset = refinePublicExperience({ ...imersaoParanoaFallback, slug: "remada-sunset", editorial: migrationEditorial("202608030003_remada_sunset.sql") });
  const nascer = refinePublicExperience({ ...imersaoParanoaFallback, slug: "remada-nascer-do-sol", editorial: migrationEditorial("202608040001_remada_nascer_do_sol.sql") });
  for (const text of [...pageTexts(sunset), ...pageTexts(nascer)].filter((item) => /banho/i.test(item))) {
    assert.match(text, /possibilidade de banho|se quiser entrar na água/, text);
    assert.doesNotMatch(text, /inclui pausas para banho|termina em uma prainha/, text);
  }
});
