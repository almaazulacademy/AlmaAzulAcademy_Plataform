/**
 * Tradução das falhas do banco em resposta HTTP do painel.
 *
 * Separado de `http.ts` de propósito: aqui não entra nada do Next, o que
 * permite cobrir cada mensagem com o runner nativo do Node, sem subir a
 * aplicação. As RPCs administrativas levantam símbolos curtos e maiúsculos
 * (`INSUFFICIENT_SPOTS`, `SESSION_NOT_OPEN`, ...) e este módulo é o único lugar
 * que decide o status e o texto que o operador lê.
 */

/**
 * As tabelas do Histórico de Experiências que apontam para `sessions` com
 * `on delete restrict` (migration 202612110001). Excluir uma turma com qualquer
 * registro nelas é recusado pelo próprio Postgres (23503).
 */
const SESSION_HISTORY_TABLES = ["session_instructors", "session_operational_records", "session_operational_snapshots"];

/**
 * A exclusão bateu numa FK do histórico? Só reconhece a mensagem do Postgres
 * em que a tabela apagada é `sessions` e a tabela que a referencia é uma das
 * três do histórico — qualquer outra violação de FK segue o caminho de sempre.
 *
 * Com `ON DELETE RESTRICT` o Postgres responde 23001 ("violates RESTRICT
 * setting of foreign key constraint"); com `NO ACTION`, 23503 ("violates
 * foreign key constraint"). Os dois formatos são aceitos.
 */
export function isSessionHistoryDeleteRestriction(message: string) {
  const match = /update or delete on table "sessions" violates (?:RESTRICT setting of )?foreign key constraint "[^"]+" on table "([^"]+)"/.exec(message);
  return Boolean(match && SESSION_HISTORY_TABLES.includes(match[1]));
}

export function adminMutationError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (isSessionHistoryDeleteRestriction(message)) {
    return {
      status: 409,
      message: "Esta turma tem registros no Histórico de Experiências (instrutores, situação ou fotografia de validação) e não pode ser excluída. Para tirá-la da agenda, edite a turma e mude o status para Fechada ou Cancelada — o histórico é preservado.",
    };
  }
  if (message.includes("CAPACITY_BELOW_OCCUPANCY")) {
    return { status: 409, message: "A capacidade não pode ficar abaixo das vagas já ocupadas." };
  }
  if (message.includes("SESSION_EXPERIENCE_LOCKED")) {
    return { status: 409, message: "A experiência não pode ser alterada depois que a sessão recebe reservas." };
  }
  if (message.includes("SESSION_HAS_RESERVATIONS")) {
    return { status: 409, message: "Sessões com histórico de reservas não podem ser excluídas." };
  }
  if (message.includes("SESSION_ALREADY_ARCHIVED")) {
    return { status: 409, message: "Esta sessão já está arquivada." };
  }
  if (message.includes("SESSION_NOT_ARCHIVED")) {
    return { status: 409, message: "Esta sessão não está arquivada." };
  }
  if (message.includes("SESSION_RESTORE_PAST")) {
    return { status: 409, message: "Não é possível restaurar uma sessão cuja data já passou." };
  }
  if (message.includes("SESSION_RESTORE_CONFLICT")) {
    return { status: 409, message: "Já existe outra sessão ativa da mesma experiência nesse horário." };
  }
  if (message.includes("SESSION_MUST_BE_FUTURE")) {
    return { status: 400, message: "A nova sessão precisa estar no futuro." };
  }
  if (message.includes("RESERVATION_AWAITING_RESCHEDULE")) {
    return {
      status: 409,
      message: "Esta reserva já está paga e aguarda reagendamento. Não há pagamento a confirmar.",
    };
  }
  if (message.includes("RESERVATION_NOT_CONFIRMED")) {
    return { status: 409, message: "Só uma reserva confirmada pode trocar de turma." };
  }
  // Recusa da versão anterior da RPC, que só permitia trocar de turma dentro da
  // mesma experiência. Continua mapeada de propósito: entre publicar o painel e
  // aplicar a migration no Supabase, o banco antigo ainda pode levantá-la, e o
  // operador merece ler o motivo real em vez de um erro genérico.
  if (message.includes("SESSION_EXPERIENCE_MISMATCH")) {
    return {
      status: 409,
      message: "Este banco ainda não permite reagendar entre experiências diferentes. Aplique a migration mais recente do Supabase.",
    };
  }
  if (message.includes("EXPERIENCE_NOT_AVAILABLE")) {
    return { status: 409, message: "Esta experiência não está publicada e não pode receber a reserva." };
  }
  if (message.includes("EXPERIENCE_NOT_FOUND")) {
    return { status: 404, message: "A experiência da turma escolhida não existe mais." };
  }
  // Trava do banco entre evento especial e agenda regular: nenhuma reserva
  // troca de tipo, por nenhum caminho (troca de turma, Stand-by, autoatendimento).
  if (message.includes("EVENT_KIND_MISMATCH")) {
    return {
      status: 409,
      message: "Reservas de evento especial e de experiência regular não podem ser transferidas entre si. Nada foi alterado.",
    };
  }
  if (message.includes("EVENT_PUBLICATION_DISABLED")) {
    return { status: 409, message: "A publicação de eventos especiais ainda não está liberada. O evento continua como rascunho." };
  }
  if (message.includes("EXPERIENCE_KIND_LOCKED")) {
    return { status: 409, message: "O tipo da experiência não pode mudar depois que ela tem sessões." };
  }
  if (message.includes("RESERVATION_EXPERIENCE_DESYNC")) {
    return { status: 409, message: "A reserva ficaria vinculada a uma experiência diferente da turma. Nada foi alterado." };
  }
  if (message.includes("SESSION_NOT_OPEN")) {
    return { status: 409, message: "A turma escolhida não está aberta para receber reservas." };
  }
  if (message.includes("SESSION_NOT_FOUND")) {
    return { status: 404, message: "A turma escolhida não existe mais." };
  }
  if (message.includes("SAME_SESSION")) {
    return { status: 409, message: "Esta já é a turma da reserva." };
  }
  if (message.includes("REASON_TOO_LONG")) {
    return { status: 400, message: "Use no máximo 500 caracteres no motivo." };
  }
  if (message.includes("INSUFFICIENT_SPOTS")) {
    return { status: 409, message: "Não há vagas para confirmar essa reserva sem overbooking." };
  }
  if (message.includes("CANCELLED_RESERVATION")) {
    return { status: 409, message: "Uma reserva cancelada não pode ser confirmada." };
  }
  if (message.includes("SESSION_CANCELLED")) {
    return { status: 409, message: "A sessão está cancelada." };
  }
  if (message.includes("duplicate key")) {
    return { status: 409, message: "Já existe um registro com esses dados." };
  }
  if (message.includes("EXPERIENCE_SLUG_EXISTS")) {
    return { status: 409, message: "Já existe uma experiência com esse identificador." };
  }
  if (message.includes("RESERVED_EXPERIENCE_SLUG")) {
    return { status: 409, message: "Esse identificador é reservado pela plataforma." };
  }
  if (message.includes("INCOMPLETE_EDITORIAL_CONTENT")) {
    return { status: 400, message: "Complete o conteúdo editorial obrigatório antes de publicar." };
  }
  if (message.includes("SESSION_BASE_NOT_ACTIVE")) {
    return { status: 409, message: "Esta experiência pertence a uma base que ainda não está ativa. Sessões só podem ser criadas em bases em operação." };
  }
  if (message.includes("BASE_NOT_ACTIVE")) {
    return { status: 409, message: "Esta experiência pertence a uma base que ainda não está ativa e não pode ser publicada. Use o status Em breve." };
  }
  if (message.includes("BASE_REQUIRED") || /null value in column "base_id"/.test(message)) {
    return { status: 400, message: "Selecione a base da experiência." };
  }
  if (message.includes("BASE_NOT_FOUND")) {
    return { status: 400, message: "A base escolhida não existe." };
  }
  if (message.includes("EXPERIENCE_BASE_LOCKED")) {
    return { status: 409, message: "A base não pode ser alterada depois que a experiência recebe sessões: elas, as reservas e a receita pertencem à base original." };
  }
  if (message.includes("BASE_HAS_PUBLISHED_EXPERIENCES")) {
    return { status: 409, message: "A base ainda tem experiências publicadas. Retire-as antes de mudar o status da base." };
  }
  if (message.includes("ADMIN_FORBIDDEN")) {
    return { status: 403, message: "Seu acesso administrativo não está ativo." };
  }
  return { status: 500, message: "Não foi possível concluir a operação." };
}

/**
 * Falhas das operações de Stand-by.
 *
 * Vem antes de `adminMutationError` porque alguns símbolos são compartilhados
 * com outras operações e pedem outro texto aqui: `RESERVATION_NOT_CONFIRMED`,
 * por exemplo, é "não pode trocar de turma" no reagendamento tradicional e "não
 * pode entrar em Stand-by" nesta tela. O que não for próprio do Stand-by segue
 * para a tradução comum.
 */
export function standbyMutationError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  // PostgREST quando a função ainda não existe no banco: o código foi publicado
  // antes de a migration do painel ser aplicada.
  if (message.includes("PGRST202") || /Could not find the function|function public\.[a-z_]+\(.*\) does not exist/i.test(message)) {
    return { status: 503, message: "O painel de Stand-by ainda não está disponível neste banco. Aplique a migration mais recente do Supabase." };
  }
  if (message.includes("RESERVATION_ALREADY_IN_STANDBY")) {
    return { status: 409, message: "Esta reserva já está em Stand-by." };
  }
  if (message.includes("RESERVATION_PAYMENT_NOT_CONFIRMED")) {
    return { status: 409, message: "Só uma reserva com pagamento confirmado pode entrar em Stand-by." };
  }
  if (message.includes("RESERVATION_NOT_CONFIRMED")) {
    return { status: 409, message: "Só uma reserva confirmada pode entrar em Stand-by." };
  }
  if (message.includes("STANDBY_CHECKIN_REGISTERED")) {
    return { status: 409, message: "Esta reserva já tem presença registrada. Desfaça o check-in na Lista de Presença antes de colocá-la em Stand-by." };
  }
  if (message.includes("RESERVATION_NOT_IN_STANDBY")) {
    return { status: 409, message: "Esta reserva não está em Stand-by." };
  }
  if (message.includes("STANDBY_ALREADY_USED")) {
    return { status: 409, message: "Este Stand-by já foi resolvido por outra ação. Atualize a página para ver a situação atual da reserva." };
  }
  if (message.includes("PRICE_NOT_ELIGIBLE")) {
    return { status: 409, message: "A turma escolhida tem preço diferente do valor pago por participante. Escolha uma turma do mesmo valor." };
  }
  if (message.includes("BASE_NOT_AVAILABLE")) {
    return { status: 409, message: "A base da turma escolhida não está em operação." };
  }
  if (message.includes("INSUFFICIENT_SPOTS")) {
    return { status: 409, message: "A turma não tem vagas para o grupo inteiro. Nada foi alterado." };
  }
  if (message.includes("SESSION_MUST_BE_FUTURE")) {
    return { status: 409, message: "A turma já começou ou já aconteceu e não pode receber a reserva." };
  }
  if (message.includes("REASON_REQUIRED")) {
    return { status: 400, message: "Informe um motivo com pelo menos 3 caracteres." };
  }
  if (message.includes("STANDBY_INVALID_FILTER")) {
    return { status: 400, message: "Filtro inválido." };
  }
  if (message.includes("STANDBY_")) {
    return { status: 409, message: "A reserva mudou de situação e a operação não pôde ser concluída. Atualize a página e tente de novo." };
  }
  return adminMutationError(error);
}
