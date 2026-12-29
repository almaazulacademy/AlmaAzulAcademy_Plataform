import type { PublicExperience } from "./experience.ts";

/**
 * Textos das remadas do Lago Norte (Nascer do Sol e Sunset).
 *
 * O conteúdo editorial dessas páginas mora no banco e foi escrito com horários,
 * dias e capacidade que já não valem (saída às 6h, "sextas-feiras e sábados",
 * "capacidade padrão 28 pessoas"). Esta revisão é de apresentação: não escreve
 * no banco. Por isso cada troca só acontece quando o texto atual é **exatamente**
 * o antigo — um texto que a equipe já tenha reescrito pelo painel passa intacto.
 *
 * Desde janeiro/2027 as duas são vendidas em formato único: experiência de 1h30,
 * R$ 70 por pessoa. As aulas de 1 hora durante a semana deixaram de ser
 * oferecidas aqui. O texto não cita dias da semana: datas, horários, duração e
 * valor de cada turma vêm da sessão, na grade de datas e no resumo da reserva.
 *
 * Banho só como possibilidade, quando fizer parte do percurso. Fotos não são
 * entrega garantida: o item "Fotos registradas pelos instrutores" sai de "O que
 * está incluído" e a FAQ ganha o texto aprovado (`PHOTO_NOTE`).
 */

/** Texto aprovado (19/11/2026): fotos possíveis, nunca garantidas. */
export const PHOTO_NOTE = "Durante a experiência, nossa equipe poderá realizar registros fotográficos para guardar momentos especiais da remada.";
export const PHOTO_QUESTION = "Vocês fazem fotos durante a remada?";

/** Itens de "O que está incluído" que deixam de aparecer (prometiam fotos). */
const REMOVED_INCLUDED = new Set(["Fotos registradas pelos instrutores"]);

type FactRule = { label: string; from: string; to: string | null };

type ModalityCopy = {
  /** Troca de texto inteiro: só vale quando o campo é igual à chave. */
  texts: Record<string, string>;
  /** Informações rápidas: `to: null` remove o item. */
  facts: FactRule[];
  /** Respostas de FAQ por pergunta: [resposta antiga, resposta nova]. */
  faq: Record<string, [string, string]>;
};

const COPY: Record<string, ModalityCopy> = {
  "remada-nascer-do-sol": {
    texts: {
      "Sinta o despertar do Lago Paranoá.": "Comece o dia onde tudo desperta.",
      "Uma remada ao amanhecer para contemplar Brasília despertando, ouvir os sons da natureza e começar o dia com mais presença, energia e leveza.":
        "Antes da cidade ganhar movimento, o Lago Paranoá revela uma de suas paisagens mais bonitas. Uma experiência de 1h30 para contemplar o amanhecer de dentro da canoa, sem precisar de experiência anterior.",
      "Horário: 6h": "Horário: entre 5h e 5h30",
      "Veja Brasília despertar de dentro de uma canoa havaiana. Remada de 1h30 com banho no lago, fotos e acompanhamento completo.":
        "Veja Brasília despertar de dentro de uma canoa havaiana: experiência de 1h30 no Lago Paranoá, com instrução e acompanhamento completo.",
      // Resumo (cards e reserva) e galeria.
      "Uma remada nas primeiras luzes do dia, com banho no lago e os sons da natureza ao redor.":
        "Uma remada nas primeiras luzes do dia, com os sons da natureza ao redor.",
      // Texto aprovado em 28/12/2026 para o formato único de 1h30.
      "A Remada do Nascer do Sol é um convite para começar o dia de uma forma diferente: dentro de uma canoa havaiana, sobre as águas tranquilas do Lago Paranoá e cercado pelos sons da natureza.":
        "A Remada do Nascer do Sol é uma experiência de 1h30 no Lago Paranoá, ideal para começar o dia em contato com a natureza e contemplar o amanhecer de Brasília. O horário de saída pode variar entre 5h e 5h30, conforme a época do ano. Consulte as próximas datas disponíveis e escolha sua experiência.",
      "Durante a experiência, o grupo acompanha as primeiras luzes da manhã e faz pausas para banho no meio do lago e em uma prainha.":
        "Durante a remada, o grupo acompanha as primeiras luzes da manhã. O roteiro tem paradas previstas, com possibilidade de banho quando fizer parte do percurso.",
      "Banho no lago": "O amanhecer no lago",
      "Durante o percurso, fazemos pausas para banho no meio do lago e em uma prainha enquanto contemplamos as primeiras luzes do dia.":
        "Contemplamos as primeiras luzes do dia de dentro da canoa. O roteiro tem paradas previstas, com possibilidade de banho quando fizer parte do percurso.",
      "Paradas para banho": "Paradas previstas no roteiro",
      "Roupa de banho": "Roupa de banho, se quiser entrar na água nas paradas do roteiro",
      "Uma experiência ao amanhecer para contemplar o despertar de Brasília, mergulhar no Lago Paranoá e começar o dia com mais energia e leveza.":
        "Uma experiência ao amanhecer para contemplar o despertar de Brasília e começar o dia com mais energia e leveza.",
    },
    facts: [
      { label: "Horário de saída", from: "6h", to: "entre 5h e 5h30, conforme a época do ano e a data" },
      { label: "Chegada recomendada", from: "5h50", to: "10 minutos antes da sua turma" },
      { label: "Dias habituais", from: "sextas-feiras e sábados", to: null },
      { label: "Capacidade padrão", from: "28 pessoas", to: null },
    ],
    faq: {
      "Que horas devo chegar?": [
        "A chegada está programada para 5h50, para que o grupo possa se preparar com tranquilidade antes da saída às 6h.",
        "Recomendamos chegar 10 minutos antes do horário da sua turma — às 5h20 para a turma das 5h30 e às 4h50 para a das 5h. O horário exato aparece na reserva e no e-mail de confirmação.",
      ],
    },
  },
  "remada-sunset": {
    texts: {
      "Uma experiência de 1h30 em ritmo tranquilo, com paradas prolongadas para banho, contemplação e registros fotográficos feitos pelos instrutores.":
        "Uma remada guiada em ritmo tranquilo, com instrutores em cada canoa do início ao fim.",
      // Resumo (cards e reserva) e galeria.
      "Uma remada ao entardecer com pausas para banho, contemplação e as últimas luzes do dia no Lago Paranoá.":
        "Uma remada ao entardecer para contemplar as últimas luzes do dia no Lago Paranoá.",
      "Banho, contemplação e prainha": "O pôr do sol na água",
      "Durante o percurso, fazemos pausas prolongadas para banho e contemplação. A experiência termina em uma prainha, acompanhando as últimas luzes do pôr do sol antes do retorno à base.":
        "Acompanhamos as últimas luzes do dia de dentro da canoa. O roteiro tem paradas previstas, com possibilidade de banho quando fizer parte do percurso, antes do retorno à base.",
      "Paradas para banho e contemplação": "Paradas previstas no roteiro",
      "Roupa de banho": "Roupa de banho, se quiser entrar na água nas paradas do roteiro",
      "Uma experiência de 1h30 em canoa havaiana para contemplar o pôr do sol, aproveitar o Lago Paranoá e encerrar o dia em uma prainha, cercado pela natureza.":
        "Uma remada em canoa havaiana para contemplar o pôr do sol, aproveitar o Lago Paranoá e encerrar o dia cercado pela natureza.",
      "Contemple o pôr do sol de Brasília em uma canoa havaiana. Experiência de 1h30 com instrução, banho no lago, fotos e acompanhamento completo.":
        "Contemple o pôr do sol de Brasília em uma canoa havaiana: experiência de 1h30 no Lago Paranoá, com instrução e acompanhamento completo.",
    },
    facts: [
      { label: "Dias habituais", from: "sextas-feiras e domingos", to: null },
      { label: "Capacidade padrão", from: "28 pessoas", to: null },
    ],
    faq: {},
  },
};

const TECHNICAL_KEYS = new Set(["id", "slug", "src", "href", "imageUrl", "icon", "alt", "credit"]);

function replaceTexts(value: unknown, texts: Record<string, string>): unknown {
  if (typeof value === "string") return Object.hasOwn(texts, value) ? texts[value] : value;
  if (Array.isArray(value)) return value.map((item) => replaceTexts(item, texts));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, TECHNICAL_KEYS.has(key) ? item : replaceTexts(item, texts)]));
  }
  return value;
}

/** Resumo da experiência lido fora da página (cards do catálogo, reserva). */
export function modalitySummary(slug: string, summary: string) {
  const copy = COPY[slug];
  return copy && Object.hasOwn(copy.texts, summary) ? copy.texts[summary] : summary;
}

export function applyModalityCopy(experience: PublicExperience): PublicExperience {
  const copy = COPY[experience.slug];
  if (!copy) return experience;

  const editorial = replaceTexts(experience.editorial, copy.texts) as PublicExperience["editorial"];
  const quickFacts = editorial.quickFacts.flatMap((fact) => {
    const rule = copy.facts.find((item) => item.label === fact.label.trim() && item.from === fact.value.trim());
    if (!rule) return [fact];
    return rule.to === null ? [] : [{ ...fact, value: rule.to }];
  });
  const faqItems = (editorial.faq?.items ?? []).map((item) => {
    const rule = copy.faq[item.question];
    return rule && item.answer === rule[0] ? { ...item, answer: rule[1] } : item;
  });
  if (!faqItems.some((item) => item.question === PHOTO_QUESTION)) faqItems.push({ question: PHOTO_QUESTION, answer: PHOTO_NOTE });
  const faq = { ...editorial.faq, eyebrow: editorial.faq?.eyebrow ?? "Dúvidas frequentes", title: editorial.faq?.title ?? "Antes de entrar na água.", items: faqItems };
  const included = editorial.included
    ? { ...editorial.included, items: editorial.included.items.filter((item) => !REMOVED_INCLUDED.has(item.title)) }
    : editorial.included;

  return {
    ...experience,
    summary: modalitySummary(experience.slug, experience.summary),
    editorial: { ...editorial, quickFacts, faq, included },
  };
}
