/**
 * Modalidades aprovadas das remadas regulares (programação de dezembro/2026).
 *
 * Durante a semana: 1 hora, R$ 60. Fins de semana e feriados: a experiência
 * tradicional de 1h30, R$ 70. Este arquivo guarda só o **texto** que apresenta
 * cada formato na página da experiência. Preço, duração, horário e vagas de
 * cada turma continuam vindo da sessão no banco — na grade de datas, no resumo
 * da reserva e no checkout. Por isso cada modalidade é ligada às turmas reais
 * pela duração e pelo preço: sem turma aberta naquele formato, o bloco avisa
 * que as datas abrem em breve em vez de prometer um horário sem reserva.
 *
 * A Remada Sunset do Cápsula Bar não tem programação fixa: os dias e horários
 * mudam conforme o mês. Por isso o texto dela é atemporal (`schedule: null`) e
 * dias, horários e valor vêm só das turmas abertas.
 *
 * Experiências sem formato de dia de semana (Imersão Paranoá, Rota Ermida
 * Ponte JK) não entram aqui e seguem com o quadro de turmas de sempre.
 */

import type { ModalitySummary } from "../sessions/modality.ts";

export type ExperienceModality = {
  /** Rótulo curto: "Durante a semana", "Domingos", "Formato de 1 hora". */
  eyebrow: string;
  title: string;
  text: string;
  /**
   * Dias e horário da programação aprovada, como o cliente lê. `null` quando a
   * programação varia: o quadro leva às turmas abertas em vez de citar dias.
   */
  schedule: string | null;
  durationMinutes: number;
  priceCents: number;
};

export type ExperienceModalities = {
  /** Vagas por turma na base: Lago Norte 24, Cápsula Bar 12. */
  capacity: number;
  items: [ExperienceModality, ExperienceModality];
};

export const LAGO_NORTE_CAPACITY = 24;
export const CAPSULA_BAR_CAPACITY = 12;

/** Remada de 1 hora: curta, prática e contemplativa — sem prometer banho ou prainha. */
export const WEEKDAY_TITLE = "Uma pausa na rotina";
export const WEEKDAY_TEXT = "Para contemplar a natureza, movimentar o corpo e renovar as energias: uma experiência guiada de canoa havaiana, perfeita para aproveitar o Lago Paranoá mesmo nos dias mais corridos.";

/** Experiência tradicional de 1h30: as paradas do roteiro continuam valendo. */
export const WEEKEND_TITLE = "Mais tempo para viver o lago";
export const WEEKEND_TEXT = "Para aproveitar o lago, contemplar a paisagem e viver a experiência com tranquilidade, incluindo as paradas previstas no roteiro.";

export const HOLIDAY_NOTE = "Em feriados, vale a configuração de cada turma, informada na agenda e no resumo da reserva.";

const MODALITIES: Record<string, ExperienceModalities> = {
  "remada-sunset": {
    capacity: LAGO_NORTE_CAPACITY,
    items: [
      {
        eyebrow: "Durante a semana",
        title: WEEKDAY_TITLE,
        text: WEEKDAY_TEXT,
        schedule: "Segundas, quartas e sextas, às 17h30",
        durationMinutes: 60,
        priceCents: 6000,
      },
      {
        eyebrow: "Domingos",
        title: WEEKEND_TITLE,
        text: WEEKEND_TEXT,
        schedule: "Domingos, às 17h",
        durationMinutes: 90,
        priceCents: 7000,
      },
    ],
  },
  "remada-nascer-do-sol": {
    capacity: LAGO_NORTE_CAPACITY,
    items: [
      {
        eyebrow: "Durante a semana",
        title: WEEKDAY_TITLE,
        text: WEEKDAY_TEXT,
        schedule: "Segundas, quartas e sextas, às 5h30",
        durationMinutes: 60,
        priceCents: 6000,
      },
      {
        eyebrow: "Sábados",
        title: WEEKEND_TITLE,
        text: WEEKEND_TEXT,
        schedule: "Sábados, às 5h",
        durationMinutes: 90,
        priceCents: 7000,
      },
    ],
  },
  "remada-sunset-concha-acustica": {
    capacity: CAPSULA_BAR_CAPACITY,
    items: [
      {
        eyebrow: "Formato de 1 hora",
        title: WEEKDAY_TITLE,
        text: WEEKDAY_TEXT,
        schedule: null,
        durationMinutes: 60,
        priceCents: 6000,
      },
      {
        eyebrow: "Formato de 1h30",
        title: WEEKEND_TITLE,
        text: WEEKEND_TEXT,
        schedule: null,
        durationMinutes: 90,
        priceCents: 7000,
      },
    ],
  },
};

/**
 * O que as turmas abertas dizem de um formato: se há turma e por qual valor.
 *
 * Com programação fixa, o formato é duração + preço aprovados. Sem programação
 * fixa (`schedule: null`), só a duração identifica o formato e os valores são os
 * das próprias turmas; sem turma aberta, nenhum valor é informado.
 */
export function modalityAvailability(item: ExperienceModality, groups: readonly Pick<ModalitySummary, "durationMinutes" | "priceCents">[]) {
  const sameDuration = groups.filter((group) => group.durationMinutes === item.durationMinutes);
  if (item.schedule !== null) {
    return { open: sameDuration.some((group) => group.priceCents === item.priceCents), pricesCents: [item.priceCents] };
  }
  const pricesCents = [...new Set(sameDuration.map((group) => group.priceCents))].sort((a, b) => a - b);
  return { open: sameDuration.length > 0, pricesCents };
}

export function experienceModalities(slug: string): ExperienceModalities | null {
  return MODALITIES[slug] ?? null;
}
