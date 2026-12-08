-- Histórico de Experiências — F1: fundação de banco (aditiva).
--
-- Cria quatro tabelas novas e as RPCs do histórico. Não altera nenhuma tabela,
-- coluna, função, gatilho ou política existente. Nada aqui escreve em
-- `sessions`, `reservations`, pagamentos ou check-ins: o histórico só LÊ esses
-- dados e grava nas próprias tabelas e no `admin_audit_log`.
--
--   session_instructors                vínculo turma ↔ instrutor (N:N), com
--                                      remoção lógica; nunca é apagado.
--   session_operational_records        uma linha por turma: situação vigente,
--                                      observações e os contadores de revisão
--                                      usados no controle de concorrência.
--   session_operational_snapshots      fotografia imutável da turma no momento
--                                      da validação; correções criam versões
--                                      novas encadeadas à anterior.
--   session_operational_snapshot_items uma linha por reserva confirmada da
--                                      fotografia, só com ids e números — nome
--                                      e telefone continuam só na reserva.
--
-- Concorrência
--   * Toda escrita numa turma toma `pg_advisory_xact_lock` com a chave da turma.
--     Lotes tomam as chaves em ordem crescente do valor da chave: ordem
--     determinística, sem deadlock entre lotes nem entre lote e escrita avulsa.
--   * Nenhuma RPC daqui trava `sessions` ou `reservations` com FOR UPDATE. As
--     únicas travas nessas tabelas são FOR KEY SHARE — as mesmas que as FKs das
--     tabelas novas tomariam —, adquiridas de propósito ANTES de gravar e na
--     ordem da plataforma: reservas confirmadas (por id) e depois turmas (por
--     id). É a ordem do estorno, da troca de turma, da confirmação manual e da
--     reconciliação (reserva → turma; turmas por id), o que evita deadlock com
--     elas. Ficam só pela duração da RPC. Leitura e prévia não travam nada.
--   * Controle otimista por contadores monotônicos (instructors_revision,
--     outcome_revision, notes_revision): o cliente envia o valor que viu; se
--     mudou, a RPC recusa. Como o contador só cresce, um estado que muda e volta
--     ao mesmo conteúdo (ABA) ainda é detectado.
--   * A fotografia é gerada num único comando SQL: totais e itens vêm do mesmo
--     instantâneo do MVCC, e o comando só grava se a impressão digital dos dados
--     ainda for a que o administrador aprovou na prévia.
--
-- Permissões
--   leitura (lista, detalhe)          ADMIN e OPERATOR ativos (is_active_admin)
--   escrita e lista de elegíveis      só ADMIN ativo (is_active_owner_admin)
--   INSTRUCTOR, anon, authenticated   nenhuma RPC daqui; nenhuma tabela legível
--
-- Vinculáveis como instrutor: ADMIN ou INSTRUCTOR ativos. Vínculo existente de
-- quem foi desativado é preservado e não impede editar os demais.

-- 0. Funções auxiliares puras ------------------------------------------------

-- Texto livre que pode ir para tabela ou auditoria: sem e-mail e sem sequência
-- de 8 ou mais dígitos (telefone, CPF), depois de descartar UUIDs, hashes md5,
-- datas, horas e os separadores comuns de telefone/CPF (espaço, ponto, hífen,
-- parênteses, +). É uma barreira de melhor esforço, não um detector completo.
create or replace function public.session_history_text_is_safe(p_text text)
returns boolean
language sql
immutable
set search_path = public
as $$
  select p_text is null or (
    position('@' in p_text) = 0
    and regexp_replace(
          regexp_replace(
            regexp_replace(
              regexp_replace(
                regexp_replace(lower(p_text), '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'x', 'g'),
                '[0-9a-f]{32}', 'x', 'g'),
              -- datas (2026-12-08, 08/12/2026, 8.12.2026) não são telefone nem CPF
              '\m(20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])|(0?[1-9]|[12][0-9]|3[01])[./-](0?[1-9]|1[0-2])[./-]20[0-9]{2})\M', 'x', 'g'),
            '\m([01]?[0-9]|2[0-3])[:h][0-5][0-9]\M', 'x', 'g'),
          '[[:space:].()+-]', '', 'g') !~ '[0-9]{8}'
  );
$$;

-- Objeto JSON pequeno e sem dado pessoal em nenhum valor de texto.
create or replace function public.session_history_json_is_safe(p_value jsonb, p_max_bytes integer)
returns boolean
language sql
immutable
set search_path = public
as $$
  select case
    when p_value is null or jsonb_typeof(p_value) <> 'object' then false
    when octet_length(p_value::text) > p_max_bytes then false
    else not exists (
      select 1
      from jsonb_path_query(p_value, 'lax $.**') as item(value)
      where jsonb_typeof(item.value) = 'string'
        and not public.session_history_text_is_safe(item.value #>> '{}')
    )
  end;
$$;

-- Evidência de um vínculo (recuperação histórica futura): chaves conhecidas,
-- valores curtos, nenhum dado pessoal.
create or replace function public.session_instructor_evidence_is_valid(p_evidence jsonb)
returns boolean
language sql
immutable
set search_path = public
as $$
  select case
    when p_evidence is null or jsonb_typeof(p_evidence) <> 'object' then false
    when p_evidence = '{}'::jsonb then true
    else public.session_history_json_is_safe(p_evidence, 1024)
      and p_evidence ->> 'kind' in ('CHECKIN_AUDIT', 'CSV', 'ADMIN_NOTE')
      and not exists (
        select 1 from jsonb_each(p_evidence) as e(key, value)
        where e.key not in ('kind', 'reference', 'row', 'note', 'matchedBy')
           or jsonb_typeof(e.value) not in ('string', 'number')
           or (jsonb_typeof(e.value) = 'string' and char_length(e.value #>> '{}') > 200)
      )
  end;
$$;

-- 1. Tabelas -----------------------------------------------------------------

create table if not exists public.session_instructors (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete restrict,
  -- RESTRICT: apagar a conta de quem tem histórico falha; desativar é o fluxo.
  instructor_user_id uuid not null references public.admin_users(user_id) on delete restrict,
  display_name_snapshot text not null,
  assignment_role text,
  source text not null,
  evidence jsonb not null default '{}'::jsonb,
  assigned_by uuid references public.admin_users(user_id) on delete restrict,
  assigned_at timestamptz not null default now(),
  removed_at timestamptz,
  removed_by uuid references public.admin_users(user_id) on delete restrict,
  removal_reason text,
  batch_id uuid,
  constraint session_instructors_name_length check (char_length(btrim(display_name_snapshot)) between 1 and 80),
  constraint session_instructors_role_check check (assignment_role is null or assignment_role in ('LEAD', 'ASSISTANT')),
  constraint session_instructors_source_check check (source in ('MANUAL', 'BACKFILL', 'AUTO_CHECKIN')),
  constraint session_instructors_evidence_valid check (public.session_instructor_evidence_is_valid(evidence)),
  constraint session_instructors_removal_consistency check (
    (removed_at is null and removed_by is null and removal_reason is null)
    or (removed_at is not null and removed_by is not null and removal_reason is not null)
  ),
  constraint session_instructors_removal_reason check (
    removal_reason is null
    or (char_length(btrim(removal_reason)) between 3 and 500 and public.session_history_text_is_safe(removal_reason))
  ),
  constraint session_instructors_removed_after_assigned check (removed_at is null or removed_at >= assigned_at)
);

create unique index if not exists session_instructors_active_key
  on public.session_instructors (session_id, instructor_user_id)
  where removed_at is null;
create index if not exists session_instructors_session_idx on public.session_instructors (session_id, assigned_at);
create index if not exists session_instructors_instructor_active_idx
  on public.session_instructors (instructor_user_id, session_id)
  where removed_at is null;

create table if not exists public.session_operational_snapshots (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete restrict,
  version_number integer not null,
  supersedes_snapshot_id uuid,
  revision_reason text,
  outcome text not null,
  not_held_reason text,
  session_starts_at timestamptz not null,
  session_ends_at timestamptz not null,
  validated_at timestamptz not null default now(),
  capacity_at_validation integer not null,
  -- Só quando há fonte confiável: o SESSION_CREATED do painel, que grava a
  -- capacidade na mesma transação que cria a sessão. Sem ela, fica nulo.
  capacity_at_creation integer,
  confirmed_reservations integer not null,
  confirmed_participants integer not null,
  present_participants integer not null,
  registered_absences integer not null,
  participants_without_info integer not null,
  reservations_full integer not null,
  reservations_partial integer not null,
  reservations_absent integer not null,
  reservations_without_info integer not null,
  data_fingerprint text not null,
  created_by uuid not null references public.admin_users(user_id) on delete restrict,
  batch_id uuid,
  constraint session_operational_snapshots_id_session_key unique (id, session_id),
  constraint session_operational_snapshots_version_key unique (session_id, version_number),
  -- A revisão aponta para uma fotografia da MESMA turma.
  constraint session_operational_snapshots_supersedes_fkey
    foreign key (supersedes_snapshot_id, session_id)
    references public.session_operational_snapshots (id, session_id) on delete restrict,
  constraint session_operational_snapshots_version_positive check (version_number >= 1),
  constraint session_operational_snapshots_chain check ((version_number = 1) = (supersedes_snapshot_id is null)),
  constraint session_operational_snapshots_revision_reason check (
    (supersedes_snapshot_id is null and revision_reason is null)
    or (supersedes_snapshot_id is not null and revision_reason is not null
        and char_length(btrim(revision_reason)) between 3 and 500
        and public.session_history_text_is_safe(revision_reason))
  ),
  constraint session_operational_snapshots_outcome_check check (outcome in ('HELD', 'NOT_HELD')),
  constraint session_operational_snapshots_reason_check check (
    (outcome = 'HELD' and not_held_reason is null)
    or (outcome = 'NOT_HELD' and not_held_reason in ('WEATHER', 'NO_PARTICIPANTS', 'LOW_DEMAND', 'OPERATIONAL', 'OTHER'))
  ),
  constraint session_operational_snapshots_times check (session_ends_at > session_starts_at and validated_at >= session_ends_at),
  constraint session_operational_snapshots_capacity check (capacity_at_validation > 0 and (capacity_at_creation is null or capacity_at_creation > 0)),
  constraint session_operational_snapshots_nonnegative check (
    confirmed_reservations >= 0 and confirmed_participants >= 0 and present_participants >= 0
    and registered_absences >= 0 and participants_without_info >= 0 and reservations_full >= 0
    and reservations_partial >= 0 and reservations_absent >= 0 and reservations_without_info >= 0
  ),
  -- Confirmados = presentes + ausências registradas + sem informação.
  constraint session_operational_snapshots_participants_balance check (
    confirmed_participants = present_participants + registered_absences + participants_without_info
  ),
  constraint session_operational_snapshots_reservations_balance check (
    confirmed_reservations = reservations_full + reservations_partial + reservations_absent + reservations_without_info
  ),
  constraint session_operational_snapshots_fingerprint_format check (data_fingerprint ~ '^[0-9a-f]{32}$')
);

-- Cadeia linear: cada fotografia é substituída no máximo uma vez.
create unique index if not exists session_operational_snapshots_supersedes_key
  on public.session_operational_snapshots (supersedes_snapshot_id)
  where supersedes_snapshot_id is not null;

create table if not exists public.session_operational_snapshot_items (
  snapshot_id uuid not null,
  session_id uuid not null,
  reservation_id uuid not null references public.reservations(id) on delete restrict,
  quantity integer not null,
  checked_in_count integer,
  checked_in_at timestamptz,
  checkin_method text,
  primary key (snapshot_id, reservation_id),
  -- O item pertence à fotografia E à mesma turma dela.
  constraint session_operational_snapshot_items_snapshot_fkey
    foreign key (snapshot_id, session_id)
    references public.session_operational_snapshots (id, session_id) on delete restrict,
  constraint session_operational_snapshot_items_quantity check (quantity >= 1),
  constraint session_operational_snapshot_items_count check (checked_in_count is null or checked_in_count between 0 and quantity),
  constraint session_operational_snapshot_items_method check (checkin_method is null or checkin_method in ('QR', 'MANUAL'))
);

create index if not exists session_operational_snapshot_items_reservation_idx
  on public.session_operational_snapshot_items (reservation_id);

create table if not exists public.session_operational_records (
  session_id uuid primary key references public.sessions(id) on delete restrict,
  outcome text,
  not_held_reason text,
  current_snapshot_id uuid,
  admin_notes text,
  instructors_revision integer not null default 0,
  outcome_revision integer not null default 0,
  notes_revision integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.admin_users(user_id) on delete restrict,
  constraint session_operational_records_snapshot_fkey
    foreign key (current_snapshot_id, session_id)
    references public.session_operational_snapshots (id, session_id) on delete restrict,
  constraint session_operational_records_outcome_check check (outcome is null or outcome in ('HELD', 'NOT_HELD')),
  constraint session_operational_records_snapshot_presence check ((outcome is null) = (current_snapshot_id is null)),
  constraint session_operational_records_reason_check check (
    (outcome is null and not_held_reason is null)
    or (outcome = 'HELD' and not_held_reason is null)
    or (outcome = 'NOT_HELD' and not_held_reason in ('WEATHER', 'NO_PARTICIPANTS', 'LOW_DEMAND', 'OPERATIONAL', 'OTHER'))
  ),
  constraint session_operational_records_notes check (
    admin_notes is null
    or (char_length(btrim(admin_notes)) between 1 and 2000 and public.session_history_text_is_safe(admin_notes))
  ),
  constraint session_operational_records_revisions check (instructors_revision >= 0 and outcome_revision >= 0 and notes_revision >= 0)
);

create index if not exists session_operational_records_outcome_idx on public.session_operational_records (outcome);

-- 2. Gatilhos de integridade -------------------------------------------------

-- Fotografias e itens não mudam nem somem.
create or replace function public.session_history_reject_change()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception '%', tg_argv[0] using errcode = 'P0001';
end;
$$;

drop trigger if exists session_operational_snapshots_immutable on public.session_operational_snapshots;
create trigger session_operational_snapshots_immutable
  before update or delete on public.session_operational_snapshots
  for each row execute function public.session_history_reject_change('SNAPSHOT_IMMUTABLE');
drop trigger if exists session_operational_snapshots_no_truncate on public.session_operational_snapshots;
create trigger session_operational_snapshots_no_truncate
  before truncate on public.session_operational_snapshots
  for each statement execute function public.session_history_reject_change('SNAPSHOT_IMMUTABLE');

drop trigger if exists session_operational_snapshot_items_immutable on public.session_operational_snapshot_items;
create trigger session_operational_snapshot_items_immutable
  before update or delete on public.session_operational_snapshot_items
  for each row execute function public.session_history_reject_change('SNAPSHOT_IMMUTABLE');
drop trigger if exists session_operational_snapshot_items_no_truncate on public.session_operational_snapshot_items;
create trigger session_operational_snapshot_items_no_truncate
  before truncate on public.session_operational_snapshot_items
  for each statement execute function public.session_history_reject_change('SNAPSHOT_IMMUTABLE');

drop trigger if exists session_instructors_no_delete on public.session_instructors;
create trigger session_instructors_no_delete
  before delete on public.session_instructors
  for each row execute function public.session_history_reject_change('SESSION_INSTRUCTOR_HISTORY_IS_PERMANENT');
drop trigger if exists session_instructors_no_truncate on public.session_instructors;
create trigger session_instructors_no_truncate
  before truncate on public.session_instructors
  for each statement execute function public.session_history_reject_change('SESSION_INSTRUCTOR_HISTORY_IS_PERMANENT');

drop trigger if exists session_operational_records_no_delete on public.session_operational_records;
create trigger session_operational_records_no_delete
  before delete on public.session_operational_records
  for each row execute function public.session_history_reject_change('SESSION_RECORD_IS_PERMANENT');
drop trigger if exists session_operational_records_no_truncate on public.session_operational_records;
create trigger session_operational_records_no_truncate
  before truncate on public.session_operational_records
  for each statement execute function public.session_history_reject_change('SESSION_RECORD_IS_PERMANENT');

-- Vínculo: só muda o papel (enquanto ativo) ou passa de ativo a removido, uma vez.
create or replace function public.session_instructors_guard_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.id is distinct from old.id
     or new.session_id is distinct from old.session_id
     or new.instructor_user_id is distinct from old.instructor_user_id
     or new.display_name_snapshot is distinct from old.display_name_snapshot
     or new.source is distinct from old.source
     or new.evidence is distinct from old.evidence
     or new.assigned_by is distinct from old.assigned_by
     or new.assigned_at is distinct from old.assigned_at
     or new.batch_id is distinct from old.batch_id then
    raise exception 'SESSION_INSTRUCTOR_IMMUTABLE_FIELDS' using errcode = 'P0001';
  end if;
  if old.removed_at is not null then
    raise exception 'SESSION_INSTRUCTOR_ALREADY_REMOVED' using errcode = 'P0001';
  end if;
  if new.removed_at is not null and new.assignment_role is distinct from old.assignment_role then
    raise exception 'SESSION_INSTRUCTOR_IMMUTABLE_FIELDS' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists session_instructors_guard_update on public.session_instructors;
create trigger session_instructors_guard_update
  before update on public.session_instructors
  for each row execute function public.session_instructors_guard_update();

-- Nova fotografia: versão 1 só se não houver outra; revisão só da mais recente.
create or replace function public.session_operational_snapshots_guard_insert()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  latest public.session_operational_snapshots%rowtype;
begin
  select * into latest
  from public.session_operational_snapshots
  where session_id = new.session_id
  order by version_number desc
  limit 1;

  if latest.id is null then
    if new.version_number <> 1 or new.supersedes_snapshot_id is not null then
      raise exception 'SNAPSHOT_CHAIN_INVALID' using errcode = 'P0001';
    end if;
  elsif new.supersedes_snapshot_id is distinct from latest.id or new.version_number <> latest.version_number + 1 then
    raise exception 'SNAPSHOT_CHAIN_INVALID' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists session_operational_snapshots_guard_insert on public.session_operational_snapshots;
create trigger session_operational_snapshots_guard_insert
  before insert on public.session_operational_snapshots
  for each row execute function public.session_operational_snapshots_guard_insert();

-- Totais da fotografia = soma dos itens. Conferido no fim da transação, depois
-- que cabeçalho e itens existem; também barra item acrescentado depois.
create or replace function public.session_operational_snapshot_totals_check()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  target_id uuid;
  header public.session_operational_snapshots%rowtype;
  mismatch boolean;
begin
  if tg_table_name = 'session_operational_snapshots' then
    target_id := new.id;
  else
    target_id := new.snapshot_id;
  end if;
  select * into header from public.session_operational_snapshots where id = target_id;
  if header.id is null then return null; end if;

  select
    count(i.reservation_id) <> header.confirmed_reservations
    or coalesce(sum(i.quantity), 0) <> header.confirmed_participants
    or coalesce(sum(i.checked_in_count) filter (where i.checked_in_count is not null), 0) <> header.present_participants
    or coalesce(sum(i.quantity - i.checked_in_count) filter (where i.checked_in_count is not null), 0) <> header.registered_absences
    or coalesce(sum(i.quantity) filter (where i.checked_in_count is null), 0) <> header.participants_without_info
    or count(*) filter (where i.checked_in_count = i.quantity) <> header.reservations_full
    or count(*) filter (where i.checked_in_count > 0 and i.checked_in_count < i.quantity) <> header.reservations_partial
    or count(*) filter (where i.checked_in_count = 0) <> header.reservations_absent
    or count(*) filter (where i.reservation_id is not null and i.checked_in_count is null) <> header.reservations_without_info
  into mismatch
  from public.session_operational_snapshot_items i
  where i.snapshot_id = target_id;

  if mismatch then
    raise exception 'SNAPSHOT_TOTALS_MISMATCH' using errcode = 'P0001';
  end if;
  return null;
end;
$$;

drop trigger if exists session_operational_snapshots_totals on public.session_operational_snapshots;
create constraint trigger session_operational_snapshots_totals
  after insert on public.session_operational_snapshots
  deferrable initially deferred
  for each row execute function public.session_operational_snapshot_totals_check();
drop trigger if exists session_operational_snapshot_items_totals on public.session_operational_snapshot_items;
create constraint trigger session_operational_snapshot_items_totals
  after insert on public.session_operational_snapshot_items
  deferrable initially deferred
  for each row execute function public.session_operational_snapshot_totals_check();

-- Registro: situação igual à da fotografia vigente, que é sempre a mais recente;
-- contadores de revisão nunca voltam.
create or replace function public.session_operational_records_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  snap public.session_operational_snapshots%rowtype;
begin
  if tg_op = 'UPDATE' then
    if new.instructors_revision < old.instructors_revision
       or new.outcome_revision < old.outcome_revision
       or new.notes_revision < old.notes_revision then
      raise exception 'SESSION_RECORD_REVISION_DECREASED' using errcode = 'P0001';
    end if;
    if old.current_snapshot_id is not null and new.current_snapshot_id is null then
      raise exception 'SESSION_RECORD_SNAPSHOT_REQUIRED' using errcode = 'P0001';
    end if;
  end if;

  if new.current_snapshot_id is not null then
    select * into snap from public.session_operational_snapshots where id = new.current_snapshot_id;
    if snap.id is null
       or snap.outcome is distinct from new.outcome
       or snap.not_held_reason is distinct from new.not_held_reason
       or exists (
         select 1 from public.session_operational_snapshots later
         where later.session_id = new.session_id and later.version_number > snap.version_number
       ) then
      raise exception 'SESSION_RECORD_SNAPSHOT_MISMATCH' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists session_operational_records_guard on public.session_operational_records;
create trigger session_operational_records_guard
  before insert or update on public.session_operational_records
  for each row execute function public.session_operational_records_guard();

-- 3. RLS e privilégios das tabelas -----------------------------------------------
--
-- RLS ligada e nenhuma policy; nenhum papel da API (nem a service role) lê ou
-- escreve direto. Todo acesso passa pelas RPCs `security definer` abaixo.

alter table public.session_instructors enable row level security;
alter table public.session_operational_records enable row level security;
alter table public.session_operational_snapshots enable row level security;
alter table public.session_operational_snapshot_items enable row level security;

revoke all on public.session_instructors from public, anon, authenticated, service_role;
revoke all on public.session_operational_records from public, anon, authenticated, service_role;
revoke all on public.session_operational_snapshots from public, anon, authenticated, service_role;
revoke all on public.session_operational_snapshot_items from public, anon, authenticated, service_role;

-- 4. Funções internas (sem acesso direto; alcançadas pelas RPCs) ---------------

create or replace function public.session_history_lock_key(p_session_id uuid)
returns bigint
language sql
immutable
set search_path = public
as $$
  select hashtextextended('session_history:' || p_session_id::text, 0);
$$;

create or replace function public.session_history_lock(p_session_id uuid)
returns void
language sql
volatile
set search_path = public
as $$
  select pg_advisory_xact_lock(public.session_history_lock_key(p_session_id));
$$;

-- Vinculável agora: ADMIN ou INSTRUCTOR ativo.
create or replace function public.session_history_instructor_eligible(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.admin_users
    where user_id = p_user_id and is_active and role in ('ADMIN', 'INSTRUCTOR')
  );
$$;

-- Auditoria do histórico: metadados validados (tamanho e ausência de dado
-- pessoal) antes de entrar no admin_audit_log.
create or replace function public.session_history_audit(
  p_actor_id uuid,
  p_action text,
  p_session_id uuid,
  p_reason text,
  p_metadata jsonb,
  p_max_bytes integer default 2048
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.session_history_json_is_safe(p_metadata, p_max_bytes)
     or not public.session_history_text_is_safe(p_reason)
     or (p_reason is not null and char_length(p_reason) > 500) then
    raise exception 'AUDIT_METADATA_REJECTED' using errcode = '22023';
  end if;
  insert into public.admin_audit_log (actor_user_id, action, entity_type, entity_id, reason, metadata)
  values (p_actor_id, p_action, 'SESSION', p_session_id, p_reason, p_metadata);
end;
$$;

-- Reservas confirmadas da turma, como estão agora.
create or replace function public.session_history_live_reservations(p_session_id uuid)
returns table (
  reservation_id uuid,
  quantity integer,
  checked_in_count integer,
  checked_in_at timestamptz,
  checkin_method text
)
language sql
stable
security definer
set search_path = public
as $$
  select r.id, r.quantity, r.checked_in_count, r.checked_in_at, r.checkin_method
  from public.reservations r
  where r.session_id = p_session_id and r.status = 'CONFIRMED';
$$;

-- Totais e impressão digital da turma, como estão agora. A impressão digital
-- muda quando muda a capacidade, o conjunto de reservas confirmadas, a
-- quantidade ou a presença de qualquer uma delas.
create or replace function public.session_history_live_summary(p_session_id uuid)
returns table (
  capacity integer,
  confirmed_reservations integer,
  confirmed_participants integer,
  present_participants integer,
  registered_absences integer,
  participants_without_info integer,
  reservations_full integer,
  reservations_partial integer,
  reservations_absent integer,
  reservations_without_info integer,
  data_fingerprint text
)
language sql
stable
security definer
set search_path = public
as $$
  select
    s.capacity,
    count(r.reservation_id)::integer,
    coalesce(sum(r.quantity), 0)::integer,
    coalesce(sum(r.checked_in_count) filter (where r.checked_in_count is not null), 0)::integer,
    coalesce(sum(r.quantity - r.checked_in_count) filter (where r.checked_in_count is not null), 0)::integer,
    coalesce(sum(r.quantity) filter (where r.reservation_id is not null and r.checked_in_count is null), 0)::integer,
    (count(*) filter (where r.checked_in_count = r.quantity))::integer,
    (count(*) filter (where r.checked_in_count > 0 and r.checked_in_count < r.quantity))::integer,
    (count(*) filter (where r.checked_in_count = 0))::integer,
    (count(*) filter (where r.reservation_id is not null and r.checked_in_count is null))::integer,
    md5(
      s.capacity::text || '|' ||
      coalesce(string_agg(r.reservation_id::text || ':' || r.quantity::text || ':' || coalesce(r.checked_in_count::text, 'n'), ',' order by r.reservation_id), '')
    )
  from public.sessions s
  left join public.session_history_live_reservations(s.id) r on true
  where s.id = p_session_id
  group by s.id, s.capacity;
$$;

-- Capacidade de criação, só quando auditada pelo painel (SESSION_CREATED).
create or replace function public.session_history_capacity_at_creation(p_session_id uuid)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select (l.metadata ->> 'capacity')::integer
  from public.admin_audit_log l
  where l.entity_type = 'SESSION'
    and l.entity_id = p_session_id
    and l.action = 'SESSION_CREATED'
    and l.metadata ->> 'capacity' ~ '^[1-9][0-9]{0,5}$'
  order by l.created_at asc
  limit 1;
$$;

-- Evidências que podem contradizer uma sugestão de situação.
create or replace function public.session_history_evidence(p_session_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'movedOutTotal', (select count(*) from public.reservation_session_changes c where c.previous_session_id = s.id),
    'movedOutAfterEnd', (select count(*) from public.reservation_session_changes c
                         where c.previous_session_id = s.id
                           and c.created_at > s.starts_at + make_interval(mins => s.duration_minutes)),
    'standbyFromSession', (select count(*) from public.reservation_standby st where st.original_session_id = s.id),
    'reservationsAwaitingReschedule', (select count(*) from public.reservations r where r.session_id = s.id and r.status = 'AWAITING_RESCHEDULE')
  )
  from public.sessions s
  where s.id = p_session_id;
$$;

-- Situação exibida: o registro do admin vence; sem registro, nunca "realizada".
create or replace function public.session_history_situation(
  p_outcome text,
  p_status text,
  p_starts_at timestamptz,
  p_ends_at timestamptz,
  p_present integer
)
returns text
language sql
stable
set search_path = public
as $$
  select case
    when p_outcome = 'HELD' then 'HELD'
    when p_outcome = 'NOT_HELD' then 'NOT_HELD'
    when p_status = 'CANCELLED' then 'CANCELLED'
    when p_starts_at > now() then 'SCHEDULED'
    when p_ends_at > now() then 'IN_PROGRESS'
    when p_present > 0 then 'ENDED_WITH_PRESENCE'
    else 'ENDED_PENDING'
  end;
$$;

-- Lista de instrutores enviada pelo cliente: [{userId, role?, evidence?}].
create or replace function public.session_history_parse_instructors(p_instructors jsonb, p_allow_evidence boolean)
returns table (user_id uuid, assignment_role text, evidence jsonb)
language plpgsql
stable
set search_path = public
as $$
declare
  item jsonb;
  seen uuid[] := '{}';
  parsed uuid;
  role_value text;
  evidence_value jsonb;
begin
  if p_instructors is null or jsonb_typeof(p_instructors) <> 'array' then
    raise exception 'INSTRUCTORS_INVALID' using errcode = '22023';
  end if;
  if jsonb_array_length(p_instructors) > 10 then
    raise exception 'INSTRUCTORS_TOO_MANY' using errcode = '22023';
  end if;

  for item in select value from jsonb_array_elements(p_instructors) loop
    if jsonb_typeof(item) <> 'object'
       or coalesce(item ->> 'userId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or exists (select 1 from jsonb_object_keys(item) k where k not in ('userId', 'role', 'evidence')) then
      raise exception 'INSTRUCTORS_INVALID' using errcode = '22023';
    end if;
    parsed := (item ->> 'userId')::uuid;
    if parsed = any(seen) then
      raise exception 'INSTRUCTORS_DUPLICATED' using errcode = '22023';
    end if;
    seen := seen || parsed;

    role_value := nullif(item ->> 'role', '');
    if role_value is not null and role_value not in ('LEAD', 'ASSISTANT') then
      raise exception 'INSTRUCTORS_INVALID_ROLE' using errcode = '22023';
    end if;

    evidence_value := coalesce(item -> 'evidence', '{}'::jsonb);
    if evidence_value <> '{}'::jsonb and not p_allow_evidence then
      raise exception 'INSTRUCTORS_EVIDENCE_NOT_ALLOWED' using errcode = '22023';
    end if;
    if not public.session_instructor_evidence_is_valid(evidence_value) then
      raise exception 'INSTRUCTORS_EVIDENCE_INVALID' using errcode = '22023';
    end if;

    user_id := parsed;
    assignment_role := role_value;
    evidence := evidence_value;
    return next;
  end loop;
end;
$$;

-- Núcleo da edição de instrutores de uma turma. Com p_dry_run só lê e devolve
-- o que mudaria; sem ele, exige a trava da turma já tomada pelo chamador.
create or replace function public.session_history_apply_instructors(
  p_actor_id uuid,
  p_session_id uuid,
  p_expected_revision integer,
  p_instructors jsonb,
  p_reason text,
  p_source text,
  p_batch_id uuid,
  p_dry_run boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  current_revision integer;
  reason_text text := nullif(btrim(coalesce(p_reason, '')), '');
  errors text[] := '{}';
  desired jsonb;
  to_add jsonb;
  to_remove jsonb;
  role_changes jsonb;
  link record;
  new_revision integer;
begin
  if not exists (select 1 from public.sessions where id = p_session_id) then
    if p_dry_run then
      return jsonb_build_object('sessionId', p_session_id, 'errors', jsonb_build_array('SESSION_NOT_FOUND'), 'conflict', false);
    end if;
    raise exception 'SESSION_NOT_FOUND' using errcode = 'P0002';
  end if;
  if p_source not in ('MANUAL', 'BACKFILL') then
    raise exception 'INSTRUCTORS_INVALID_SOURCE' using errcode = '22023';
  end if;

  current_revision := coalesce((select instructors_revision from public.session_operational_records where session_id = p_session_id), 0);

  -- Lista desejada como JSON (nada de tabela temporária: a prévia não escreve
  -- nem no catálogo, e roda em transação somente leitura).
  begin
    select coalesce(jsonb_agg(jsonb_build_object('userId', d.user_id, 'role', d.assignment_role, 'evidence', d.evidence)), '[]'::jsonb)
    into desired
    from public.session_history_parse_instructors(p_instructors, p_source = 'BACKFILL') d;
  exception when sqlstate '22023' then
    if not p_dry_run then raise; end if;
    errors := errors || sqlerrm;
    desired := '[]'::jsonb;
  end;

  select
    coalesce(jsonb_agg(jsonb_build_object('userId', d."userId", 'role', d.role)) filter (where si.id is null), '[]'::jsonb),
    coalesce(jsonb_agg(jsonb_build_object('userId', d."userId", 'from', si.assignment_role, 'to', d.role))
             filter (where si.id is not null and si.assignment_role is distinct from d.role), '[]'::jsonb)
  into to_add, role_changes
  from jsonb_to_recordset(desired) as d("userId" uuid, role text)
  left join public.session_instructors si
    on si.session_id = p_session_id and si.instructor_user_id = d."userId" and si.removed_at is null;

  select coalesce(jsonb_agg(jsonb_build_object('userId', si.instructor_user_id)), '[]'::jsonb)
  into to_remove
  from public.session_instructors si
  where si.session_id = p_session_id and si.removed_at is null
    and not exists (select 1 from jsonb_array_elements(desired) d where (d.value ->> 'userId')::uuid = si.instructor_user_id);

  if exists (
    select 1 from jsonb_array_elements(to_add) a
    where not public.session_history_instructor_eligible((a.value ->> 'userId')::uuid)
  ) then
    errors := errors || 'INSTRUCTOR_NOT_ELIGIBLE'::text;
  end if;
  if jsonb_array_length(to_remove) > 0 and reason_text is null then
    errors := errors || 'REMOVAL_REASON_REQUIRED'::text;
  end if;
  if reason_text is not null and (char_length(reason_text) not between 3 and 500 or not public.session_history_text_is_safe(reason_text)) then
    errors := errors || 'REASON_INVALID'::text;
  end if;

  if p_dry_run then
    return jsonb_build_object(
      'sessionId', p_session_id,
      'currentRevision', current_revision,
      'conflict', p_expected_revision is not null and p_expected_revision <> current_revision,
      'add', to_add, 'remove', to_remove, 'roleChanges', role_changes,
      'errors', to_jsonb(errors)
    );
  end if;

  if p_expected_revision is null or p_expected_revision <> current_revision then
    raise exception 'SESSION_INSTRUCTORS_CHANGED' using errcode = 'P0001',
      detail = jsonb_build_object('sessionId', p_session_id, 'currentRevision', current_revision)::text;
  end if;
  if array_length(errors, 1) is not null then
    raise exception '%', errors[1] using errcode = '22023';
  end if;

  if jsonb_array_length(to_add) = 0 and jsonb_array_length(to_remove) = 0 and jsonb_array_length(role_changes) = 0 then
    return jsonb_build_object('sessionId', p_session_id, 'revision', current_revision, 'changed', false);
  end if;

  insert into public.session_operational_records (session_id, updated_by)
  values (p_session_id, p_actor_id)
  on conflict (session_id) do nothing;

  for link in
    select si.id, si.instructor_user_id from public.session_instructors si
    where si.session_id = p_session_id and si.removed_at is null
      and not exists (select 1 from jsonb_array_elements(desired) d where (d.value ->> 'userId')::uuid = si.instructor_user_id)
    order by si.instructor_user_id
  loop
    update public.session_instructors
    set removed_at = now(), removed_by = p_actor_id, removal_reason = reason_text
    where id = link.id;
    perform public.session_history_audit(p_actor_id, 'SESSION_INSTRUCTOR_REMOVED', p_session_id, reason_text,
      jsonb_build_object('sessionId', p_session_id, 'instructorUserId', link.instructor_user_id, 'linkId', link.id,
                         'source', p_source, 'batchId', p_batch_id));
  end loop;

  for link in
    select d."userId" as user_id, d.role as assignment_role, d.evidence, si.id as link_id, si.assignment_role as previous_role
    from jsonb_to_recordset(desired) as d("userId" uuid, role text, evidence jsonb)
    left join public.session_instructors si
      on si.session_id = p_session_id and si.instructor_user_id = d."userId" and si.removed_at is null
    order by d."userId"
  loop
    if link.link_id is null then
      insert into public.session_instructors (
        session_id, instructor_user_id, display_name_snapshot, assignment_role, source, evidence, assigned_by, batch_id
      )
      select p_session_id, au.user_id, left(btrim(au.display_name), 80), link.assignment_role, p_source, link.evidence, p_actor_id, p_batch_id
      from public.admin_users au where au.user_id = link.user_id;
      perform public.session_history_audit(p_actor_id, 'SESSION_INSTRUCTOR_ADDED', p_session_id, reason_text,
        jsonb_build_object('sessionId', p_session_id, 'instructorUserId', link.user_id, 'role', link.assignment_role,
                           'source', p_source, 'batchId', p_batch_id));
    elsif link.previous_role is distinct from link.assignment_role then
      update public.session_instructors set assignment_role = link.assignment_role where id = link.link_id;
      perform public.session_history_audit(p_actor_id, 'SESSION_INSTRUCTOR_ROLE_CHANGED', p_session_id, reason_text,
        jsonb_build_object('sessionId', p_session_id, 'instructorUserId', link.user_id, 'linkId', link.link_id,
                           'from', link.previous_role, 'to', link.assignment_role, 'batchId', p_batch_id));
    end if;
  end loop;

  update public.session_operational_records
  set instructors_revision = instructors_revision + 1, updated_at = now(), updated_by = p_actor_id
  where session_id = p_session_id
  returning instructors_revision into new_revision;

  return jsonb_build_object('sessionId', p_session_id, 'revision', new_revision, 'changed', true,
                            'add', to_add, 'remove', to_remove, 'roleChanges', role_changes);
end;
$$;

-- Prévia da validação de uma turma: totais atuais, impressão digital,
-- sugestão e evidências contrárias. Só lê.
create or replace function public.session_history_outcome_preview(
  p_session_id uuid,
  p_outcome text,
  p_not_held_reason text,
  p_expected_revision integer,
  p_expected_fingerprint text,
  p_revision_reason text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  s public.sessions%rowtype;
  rec public.session_operational_records%rowtype;
  live record;
  evidence jsonb;
  ends_at timestamptz;
  errors text[] := '{}';
  warnings text[] := '{}';
  suggestion jsonb := null;
  revision_text text := nullif(btrim(coalesce(p_revision_reason, '')), '');
  moved integer;
begin
  select * into s from public.sessions where id = p_session_id;
  if s.id is null then
    return jsonb_build_object('sessionId', p_session_id, 'errors', jsonb_build_array('SESSION_NOT_FOUND'), 'stale', false);
  end if;
  select * into rec from public.session_operational_records where session_id = p_session_id;
  select * into live from public.session_history_live_summary(p_session_id);
  evidence := public.session_history_evidence(p_session_id);
  ends_at := s.starts_at + make_interval(mins => s.duration_minutes);
  moved := (evidence ->> 'movedOutAfterEnd')::integer + (evidence ->> 'standbyFromSession')::integer
           + (evidence ->> 'reservationsAwaitingReschedule')::integer;

  if ends_at > now() then errors := errors || 'SESSION_NOT_ENDED'::text; end if;
  if p_outcome is not null and p_outcome not in ('HELD', 'NOT_HELD') then errors := errors || 'OUTCOME_INVALID'::text; end if;
  if p_outcome = 'HELD' and p_not_held_reason is not null then errors := errors || 'NOT_HELD_REASON_NOT_EXPECTED'::text; end if;
  if p_outcome = 'NOT_HELD' and coalesce(p_not_held_reason, '') not in ('WEATHER', 'NO_PARTICIPANTS', 'LOW_DEMAND', 'OPERATIONAL', 'OTHER') then
    errors := errors || 'NOT_HELD_REASON_INVALID'::text;
  end if;
  if p_outcome = 'HELD' and s.status::text = 'CANCELLED' then errors := errors || 'SESSION_CANCELLED'::text; end if;
  if p_outcome is not null and coalesce(rec.outcome, '') <> '' and revision_text is null then
    errors := errors || 'REVISION_REASON_REQUIRED'::text;
  end if;
  if p_outcome is not null and rec.outcome is null and revision_text is not null then
    errors := errors || 'REVISION_REASON_NOT_EXPECTED'::text;
  end if;
  if revision_text is not null and (char_length(revision_text) not between 3 and 500 or not public.session_history_text_is_safe(revision_text)) then
    errors := errors || 'REASON_INVALID'::text;
  end if;

  -- Sugestões: nunca aplicadas sozinhas.
  if live.present_participants > 0 then
    suggestion := jsonb_build_object('outcome', 'HELD', 'notHeldReason', null);
    if moved > 0 then warnings := warnings || 'RESERVATIONS_LEFT_THIS_SESSION'::text; end if;
    if s.status::text = 'CANCELLED' then
      warnings := warnings || 'SESSION_STATUS_CANCELLED_WITH_PRESENCE'::text;
      suggestion := null;
    end if;
  elsif live.confirmed_reservations = 0 then
    if moved > 0 then
      -- Ficou vazia porque as reservas saíram: pode ter sido clima ou outra causa.
      suggestion := jsonb_build_object('outcome', 'NOT_HELD', 'notHeldReason', null);
      warnings := warnings || 'RESERVATIONS_LEFT_THIS_SESSION'::text;
    else
      suggestion := jsonb_build_object('outcome', 'NOT_HELD', 'notHeldReason', 'NO_PARTICIPANTS');
    end if;
  else
    -- Há confirmados sem presença positiva: nada a sugerir.
    if live.reservations_absent > 0 and live.present_participants = 0 then
      warnings := warnings || 'ONLY_ZERO_CHECKINS'::text;
    end if;
    if live.reservations_without_info = live.confirmed_reservations then
      warnings := warnings || 'NO_PRESENCE_REGISTERED'::text;
    end if;
  end if;
  if p_outcome = 'NOT_HELD' and live.present_participants > 0 then warnings := warnings || 'NOT_HELD_WITH_PRESENCE'::text; end if;
  if p_outcome = 'HELD' and live.present_participants = 0 then warnings := warnings || 'HELD_WITHOUT_POSITIVE_PRESENCE'::text; end if;

  return jsonb_build_object(
    'sessionId', s.id,
    'sessionStatus', s.status::text,
    'startsAt', s.starts_at,
    'endsAt', ends_at,
    'currentOutcome', rec.outcome,
    'currentNotHeldReason', rec.not_held_reason,
    'currentRevision', coalesce(rec.outcome_revision, 0),
    'currentFingerprint', live.data_fingerprint,
    'stale', (p_expected_revision is not null and p_expected_revision <> coalesce(rec.outcome_revision, 0))
             or (p_expected_fingerprint is not null and p_expected_fingerprint <> live.data_fingerprint),
    'live', jsonb_build_object(
      'capacity', live.capacity,
      'confirmedReservations', live.confirmed_reservations,
      'confirmedParticipants', live.confirmed_participants,
      'presentParticipants', live.present_participants,
      'registeredAbsences', live.registered_absences,
      'participantsWithoutInfo', live.participants_without_info),
    'evidence', evidence,
    'suggestion', suggestion,
    'warnings', to_jsonb(warnings),
    'errors', to_jsonb(errors)
  );
end;
$$;

-- Núcleo da validação de uma turma. Exige a trava da turma já tomada.
create or replace function public.session_history_record_outcome(
  p_actor_id uuid,
  p_session_id uuid,
  p_outcome text,
  p_not_held_reason text,
  p_expected_revision integer,
  p_expected_fingerprint text,
  p_revision_reason text,
  p_batch_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  preview jsonb;
  rec public.session_operational_records%rowtype;
  s public.sessions%rowtype;
  next_version integer;
  previous_snapshot uuid;
  revision_text text := nullif(btrim(coalesce(p_revision_reason, '')), '');
  new_snapshot uuid;
  live_fingerprint text;
  item_count integer;
  new_revision integer;
begin
  if p_outcome is null then
    raise exception 'OUTCOME_INVALID' using errcode = '22023';
  end if;
  preview := public.session_history_outcome_preview(p_session_id, p_outcome, p_not_held_reason, p_expected_revision, p_expected_fingerprint, p_revision_reason);
  if preview -> 'errors' ? 'SESSION_NOT_FOUND' then
    raise exception 'SESSION_NOT_FOUND' using errcode = 'P0002';
  end if;
  if p_expected_revision is null or p_expected_fingerprint is null then
    raise exception 'EXPECTED_STATE_REQUIRED' using errcode = '22023';
  end if;
  -- Revisão vencida primeiro: quem perdeu a corrida precisa saber disso, e não
  -- receber um erro de validação que só existe por causa do vencedor.
  if p_expected_revision <> (preview ->> 'currentRevision')::integer then
    raise exception 'SESSION_OUTCOME_CHANGED' using errcode = 'P0001',
      detail = jsonb_build_object('sessionId', p_session_id, 'currentRevision', (preview ->> 'currentRevision')::integer)::text;
  end if;
  if jsonb_array_length(preview -> 'errors') > 0 then
    raise exception '%', preview -> 'errors' ->> 0 using errcode = '22023';
  end if;

  select * into s from public.sessions where id = p_session_id;
  insert into public.session_operational_records (session_id, updated_by)
  values (p_session_id, p_actor_id)
  on conflict (session_id) do nothing;
  select * into rec from public.session_operational_records where session_id = p_session_id for update;

  select coalesce(max(version_number), 0) + 1 into next_version
  from public.session_operational_snapshots where session_id = p_session_id;
  previous_snapshot := rec.current_snapshot_id;

  -- Um comando só: totais e itens do mesmo instantâneo, e nada é gravado se a
  -- impressão digital não for a que o administrador aprovou.
  with summary as (
    select * from public.session_history_live_summary(p_session_id)
  ),
  live as (
    select * from public.session_history_live_reservations(p_session_id)
  ),
  header as (
    insert into public.session_operational_snapshots (
      session_id, version_number, supersedes_snapshot_id, revision_reason, outcome, not_held_reason,
      session_starts_at, session_ends_at, capacity_at_validation, capacity_at_creation,
      confirmed_reservations, confirmed_participants, present_participants, registered_absences,
      participants_without_info, reservations_full, reservations_partial, reservations_absent,
      reservations_without_info, data_fingerprint, created_by, batch_id
    )
    select
      p_session_id, next_version, previous_snapshot, case when previous_snapshot is null then null else revision_text end,
      p_outcome, case when p_outcome = 'NOT_HELD' then p_not_held_reason else null end,
      s.starts_at, s.starts_at + make_interval(mins => s.duration_minutes), sm.capacity,
      public.session_history_capacity_at_creation(p_session_id),
      sm.confirmed_reservations, sm.confirmed_participants, sm.present_participants, sm.registered_absences,
      sm.participants_without_info, sm.reservations_full, sm.reservations_partial, sm.reservations_absent,
      sm.reservations_without_info, sm.data_fingerprint, p_actor_id, p_batch_id
    from summary sm
    where sm.data_fingerprint = p_expected_fingerprint
    returning id
  ),
  items as (
    insert into public.session_operational_snapshot_items (
      snapshot_id, session_id, reservation_id, quantity, checked_in_count, checked_in_at, checkin_method
    )
    select h.id, p_session_id, l.reservation_id, l.quantity, l.checked_in_count, l.checked_in_at, l.checkin_method
    from header h cross join live l
    returning 1
  )
  select (select id from header), (select data_fingerprint from summary), (select count(*) from items)
  into new_snapshot, live_fingerprint, item_count;

  if new_snapshot is null then
    raise exception 'SESSION_DATA_CHANGED' using errcode = 'P0001',
      detail = jsonb_build_object('sessionId', p_session_id, 'currentFingerprint', live_fingerprint)::text;
  end if;

  update public.session_operational_records
  set outcome = p_outcome,
      not_held_reason = case when p_outcome = 'NOT_HELD' then p_not_held_reason else null end,
      current_snapshot_id = new_snapshot,
      outcome_revision = outcome_revision + 1,
      updated_at = now(),
      updated_by = p_actor_id
  where session_id = p_session_id
  returning outcome_revision into new_revision;

  perform public.session_history_audit(
    p_actor_id,
    case when previous_snapshot is null then 'SESSION_OUTCOME_VALIDATED' else 'SESSION_OUTCOME_REVISED' end,
    p_session_id,
    case when previous_snapshot is null then null else revision_text end,
    jsonb_build_object('sessionId', p_session_id, 'snapshotId', new_snapshot, 'version', next_version,
                       'supersedesSnapshotId', previous_snapshot, 'outcome', p_outcome,
                       'notHeldReason', case when p_outcome = 'NOT_HELD' then p_not_held_reason else null end,
                       'items', item_count, 'batchId', p_batch_id));

  return jsonb_build_object('sessionId', p_session_id, 'snapshotId', new_snapshot, 'version', next_version,
                            'revision', new_revision, 'outcome', p_outcome, 'fingerprint', live_fingerprint);
end;
$$;

-- Lista de itens de um lote: array de objetos, 1 a 100, turmas distintas.
create or replace function public.session_history_batch_sessions(p_items jsonb)
returns uuid[]
language plpgsql
immutable
set search_path = public
as $$
declare
  ids uuid[];
  total integer;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'BATCH_INVALID' using errcode = '22023';
  end if;
  total := jsonb_array_length(p_items);
  if total = 0 then raise exception 'BATCH_EMPTY' using errcode = '22023'; end if;
  if total > 100 then raise exception 'BATCH_TOO_LARGE' using errcode = '22023'; end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) i
    where jsonb_typeof(i.value) <> 'object'
       or coalesce(i.value ->> 'sessionId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) then
    raise exception 'BATCH_INVALID' using errcode = '22023';
  end if;
  select array_agg((i.value ->> 'sessionId')::uuid) into ids from jsonb_array_elements(p_items) i;
  if (select count(distinct x) from unnest(ids) x) <> total then
    raise exception 'BATCH_DUPLICATED_SESSION' using errcode = '22023';
  end if;
  return ids;
end;
$$;

-- Trava as turmas em ordem determinística (valor da chave, depois id).
create or replace function public.session_history_lock_many(p_session_ids uuid[])
returns void
language plpgsql
volatile
set search_path = public
as $$
declare
  key bigint;
begin
  for key in
    select distinct public.session_history_lock_key(x) as k from unnest(p_session_ids) x order by 1
  loop
    perform pg_advisory_xact_lock(key);
  end loop;
end;
$$;

-- Trava, com FOR KEY SHARE, as linhas que as FKs do histórico vão referenciar,
-- antes de qualquer gravação e na ordem usada pela plataforma: primeiro as
-- reservas confirmadas das turmas (por id), depois as turmas (por id). Sem isso,
-- a FK da fotografia travaria a turma antes das reservas — o inverso do estorno
-- e da troca de turma —, e os lotes travariam as turmas na ordem dos itens.
create or replace function public.session_history_lock_rows(p_session_ids uuid[], p_with_reservations boolean)
returns void
language plpgsql
volatile
set search_path = public
as $$
begin
  if p_with_reservations then
    perform 1 from public.reservations r
    where r.session_id = any(p_session_ids) and r.status = 'CONFIRMED'
    order by r.id
    for key share;
  end if;
  perform 1 from public.sessions s
  where s.id = any(p_session_ids)
  order by s.id
  for key share;
end;
$$;

-- 5. RPCs de leitura (ADMIN e OPERATOR) -----------------------------------------

create or replace function public.admin_session_history_list(
  p_actor_id uuid,
  p_filters jsonb default '{}'::jsonb,
  p_limit integer default 50,
  p_offset integer default 0
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  f jsonb := coalesce(p_filters, '{}'::jsonb);
  v_scope text;
  v_from date;
  v_to date;
  v_month text;
  v_base uuid;
  v_experience uuid;
  v_instructor uuid;
  v_situation text;
  v_without boolean;
  uuid_pattern constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  result jsonb;
begin
  if not public.is_active_admin(p_actor_id) then
    raise exception 'ADMIN_FORBIDDEN' using errcode = '42501';
  end if;
  if jsonb_typeof(f) <> 'object'
     or exists (select 1 from jsonb_object_keys(f) k
                where k not in ('scope', 'from', 'to', 'month', 'baseId', 'experienceId', 'instructorId', 'situation', 'withoutInstructor')) then
    raise exception 'HISTORY_INVALID_FILTERS' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 or p_offset is null or p_offset < 0 or p_offset > 100000 then
    raise exception 'HISTORY_INVALID_PAGE' using errcode = '22023';
  end if;

  v_scope := upper(coalesce(nullif(f ->> 'scope', ''), 'ENDED'));
  if v_scope not in ('ENDED', 'ALL') then raise exception 'HISTORY_INVALID_FILTERS' using errcode = '22023'; end if;

  if coalesce(f ->> 'from', '') <> '' then
    if f ->> 'from' !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'HISTORY_INVALID_FILTERS' using errcode = '22023'; end if;
    v_from := (f ->> 'from')::date;
  end if;
  if coalesce(f ->> 'to', '') <> '' then
    if f ->> 'to' !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'HISTORY_INVALID_FILTERS' using errcode = '22023'; end if;
    v_to := (f ->> 'to')::date;
  end if;
  v_month := nullif(f ->> 'month', '');
  if v_month is not null then
    if v_month !~ '^\d{4}-(0[1-9]|1[0-2])$' or v_from is not null or v_to is not null then
      raise exception 'HISTORY_INVALID_FILTERS' using errcode = '22023';
    end if;
    v_from := (v_month || '-01')::date;
    v_to := (v_from + interval '1 month' - interval '1 day')::date;
  end if;
  if v_from is not null and v_to is not null and v_from > v_to then
    raise exception 'HISTORY_INVALID_FILTERS' using errcode = '22023';
  end if;

  if coalesce(f ->> 'baseId', '') <> '' then
    if f ->> 'baseId' !~* uuid_pattern then raise exception 'HISTORY_INVALID_FILTERS' using errcode = '22023'; end if;
    v_base := (f ->> 'baseId')::uuid;
  end if;
  if coalesce(f ->> 'experienceId', '') <> '' then
    if f ->> 'experienceId' !~* uuid_pattern then raise exception 'HISTORY_INVALID_FILTERS' using errcode = '22023'; end if;
    v_experience := (f ->> 'experienceId')::uuid;
  end if;
  if coalesce(f ->> 'instructorId', '') <> '' then
    if f ->> 'instructorId' !~* uuid_pattern then raise exception 'HISTORY_INVALID_FILTERS' using errcode = '22023'; end if;
    v_instructor := (f ->> 'instructorId')::uuid;
  end if;
  v_situation := nullif(upper(coalesce(f ->> 'situation', '')), '');
  if v_situation is not null and v_situation not in
     ('HELD', 'NOT_HELD', 'ENDED_WITH_PRESENCE', 'ENDED_PENDING', 'CANCELLED', 'IN_PROGRESS', 'SCHEDULED') then
    raise exception 'HISTORY_INVALID_FILTERS' using errcode = '22023';
  end if;
  if f ? 'withoutInstructor' and jsonb_typeof(f -> 'withoutInstructor') not in ('boolean', 'null') then
    raise exception 'HISTORY_INVALID_FILTERS' using errcode = '22023';
  end if;
  v_without := coalesce((f ->> 'withoutInstructor')::boolean, false);

  with candidates as (
    select
      s.id, s.starts_at, s.duration_minutes, s.capacity, s.status::text as status, s.experience_id,
      e.title as experience_title, e.base_id, b.name as base_name,
      s.starts_at + make_interval(mins => s.duration_minutes) as ends_at
    from public.sessions s
    join public.experiences e on e.id = s.experience_id
    left join public.bases b on b.id = e.base_id
    where (v_scope = 'ALL' or s.starts_at + make_interval(mins => s.duration_minutes) <= now())
      and (v_from is null or (s.starts_at at time zone 'America/Sao_Paulo')::date >= v_from)
      and (v_to is null or (s.starts_at at time zone 'America/Sao_Paulo')::date <= v_to)
      and (v_base is null or e.base_id = v_base)
      and (v_experience is null or s.experience_id = v_experience)
      and (v_instructor is null or exists (
        select 1 from public.session_instructors si
        where si.session_id = s.id and si.instructor_user_id = v_instructor and si.removed_at is null))
  ),
  enriched as (
    select
      c.*,
      live.confirmed_reservations, live.confirmed_participants, live.present_participants,
      live.registered_absences, live.participants_without_info, live.data_fingerprint,
      rec.outcome, rec.not_held_reason, rec.current_snapshot_id,
      coalesce(rec.instructors_revision, 0) as instructors_revision,
      coalesce(rec.outcome_revision, 0) as outcome_revision,
      coalesce(rec.notes_revision, 0) as notes_revision,
      rec.admin_notes is not null as has_notes,
      snap.validated_at, snap.version_number, snap.data_fingerprint as snapshot_fingerprint,
      (select count(*) from public.session_instructors si where si.session_id = c.id and si.removed_at is null) as instructors_count,
      public.session_history_situation(rec.outcome, c.status, c.starts_at, c.ends_at, live.present_participants) as situation
    from candidates c
    cross join lateral public.session_history_live_summary(c.id) live
    left join public.session_operational_records rec on rec.session_id = c.id
    left join public.session_operational_snapshots snap on snap.id = rec.current_snapshot_id
  ),
  filtered as (
    select * from enriched
    where (v_situation is null or situation = v_situation)
      and (not v_without or instructors_count = 0)
  ),
  page as (
    select * from filtered order by starts_at desc, id desc limit p_limit offset p_offset
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'limit', p_limit,
    'offset', p_offset,
    'kpis', (
      select jsonb_build_object(
        'sessions', count(*),
        'bySituation', coalesce((select jsonb_object_agg(x.situation, x.n) from (select situation, count(*) n from filtered group by situation) x), '{}'::jsonb),
        'withoutInstructor', count(*) filter (where instructors_count = 0),
        'validated', count(*) filter (where outcome is not null),
        'confirmedReservations', coalesce(sum(confirmed_reservations), 0),
        'confirmedParticipants', coalesce(sum(confirmed_participants), 0),
        'presentParticipants', coalesce(sum(present_participants), 0),
        'registeredAbsences', coalesce(sum(registered_absences), 0),
        'participantsWithoutInfo', coalesce(sum(participants_without_info), 0),
        'capacity', coalesce(sum(capacity), 0),
        'occupancyPercent', case when coalesce(sum(capacity), 0) = 0 then null
                                 else round(100.0 * sum(confirmed_participants) / sum(capacity), 1) end,
        'heldMinutes', coalesce(sum(duration_minutes) filter (where outcome = 'HELD'), 0)
      )
      from filtered
    ),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'sessionId', p.id,
        'startsAt', p.starts_at,
        'endsAt', p.ends_at,
        'durationMinutes', p.duration_minutes,
        'experienceId', p.experience_id,
        'experienceTitle', p.experience_title,
        'baseId', p.base_id,
        'baseName', p.base_name,
        'sessionStatus', p.status,
        'capacity', p.capacity,
        'situation', p.situation,
        'outcome', p.outcome,
        'notHeldReason', p.not_held_reason,
        'validatedAt', p.validated_at,
        'snapshotVersion', p.version_number,
        'dataChangedSinceValidation', p.current_snapshot_id is not null and p.snapshot_fingerprint <> p.data_fingerprint,
        'live', jsonb_build_object(
          'confirmedReservations', p.confirmed_reservations,
          'confirmedParticipants', p.confirmed_participants,
          'presentParticipants', p.present_participants,
          'registeredAbsences', p.registered_absences,
          'participantsWithoutInfo', p.participants_without_info),
        'instructors', coalesce((
          select jsonb_agg(jsonb_build_object(
            'userId', si.instructor_user_id,
            'displayName', au.display_name,
            'isActive', au.is_active,
            'role', si.assignment_role,
            'source', si.source) order by au.display_name, si.instructor_user_id)
          from public.session_instructors si
          join public.admin_users au on au.user_id = si.instructor_user_id
          where si.session_id = p.id and si.removed_at is null), '[]'::jsonb),
        'hasNotes', p.has_notes,
        'revisions', jsonb_build_object('instructors', p.instructors_revision, 'outcome', p.outcome_revision, 'notes', p.notes_revision)
      ) order by p.starts_at desc, p.id desc)
      from page p), '[]'::jsonb)
  )
  into result;

  return result;
end;
$$;

create or replace function public.admin_session_history_detail(p_actor_id uuid, p_session_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  s record;
  rec public.session_operational_records%rowtype;
  live record;
  result jsonb;
begin
  if not public.is_active_admin(p_actor_id) then
    raise exception 'ADMIN_FORBIDDEN' using errcode = '42501';
  end if;

  select ss.*, e.title as experience_title, e.base_id, b.name as base_name,
         ss.starts_at + make_interval(mins => ss.duration_minutes) as ends_at
  into s
  from public.sessions ss
  join public.experiences e on e.id = ss.experience_id
  left join public.bases b on b.id = e.base_id
  where ss.id = p_session_id;
  if s.id is null then
    raise exception 'SESSION_NOT_FOUND' using errcode = 'P0002';
  end if;

  select * into rec from public.session_operational_records where session_id = p_session_id;
  select * into live from public.session_history_live_summary(p_session_id);

  result := jsonb_build_object(
    'session', jsonb_build_object(
      'sessionId', s.id,
      'experienceId', s.experience_id,
      'experienceTitle', s.experience_title,
      'baseId', s.base_id,
      'baseName', s.base_name,
      'startsAt', s.starts_at,
      'endsAt', s.ends_at,
      'durationMinutes', s.duration_minutes,
      'sessionStatus', s.status::text,
      'capacity', s.capacity,
      'capacityAtCreation', public.session_history_capacity_at_creation(s.id),
      'internalNotes', s.internal_notes),
    'situation', public.session_history_situation(rec.outcome, s.status::text, s.starts_at, s.ends_at, live.present_participants),
    'record', jsonb_build_object(
      'outcome', rec.outcome,
      'notHeldReason', rec.not_held_reason,
      'adminNotes', rec.admin_notes,
      'currentSnapshotId', rec.current_snapshot_id,
      'updatedAt', rec.updated_at,
      'updatedByName', (select display_name from public.admin_users where user_id = rec.updated_by)),
    'revisions', jsonb_build_object(
      'instructors', coalesce(rec.instructors_revision, 0),
      'outcome', coalesce(rec.outcome_revision, 0),
      'notes', coalesce(rec.notes_revision, 0)),
    'live', jsonb_build_object(
      'capacity', live.capacity,
      'confirmedReservations', live.confirmed_reservations,
      'confirmedParticipants', live.confirmed_participants,
      'presentParticipants', live.present_participants,
      'registeredAbsences', live.registered_absences,
      'participantsWithoutInfo', live.participants_without_info,
      'reservationsFull', live.reservations_full,
      'reservationsPartial', live.reservations_partial,
      'reservationsAbsent', live.reservations_absent,
      'reservationsWithoutInfo', live.reservations_without_info,
      'fingerprint', live.data_fingerprint),
    'evidence', public.session_history_evidence(s.id),
    'instructors', coalesce((
      select jsonb_agg(jsonb_build_object(
        'linkId', si.id,
        'userId', si.instructor_user_id,
        'displayName', au.display_name,
        'displayNameAtAssignment', si.display_name_snapshot,
        'staffRole', au.role,
        'isActive', au.is_active,
        'role', si.assignment_role,
        'source', si.source,
        'evidence', si.evidence,
        'assignedAt', si.assigned_at,
        'assignedByName', ab.display_name,
        'removedAt', si.removed_at,
        'removedByName', rb.display_name,
        'removalReason', si.removal_reason) order by si.removed_at nulls first, si.assigned_at, si.id)
      from public.session_instructors si
      join public.admin_users au on au.user_id = si.instructor_user_id
      left join public.admin_users ab on ab.user_id = si.assigned_by
      left join public.admin_users rb on rb.user_id = si.removed_by
      where si.session_id = s.id), '[]'::jsonb),
    -- Titular com contato; acompanhantes só contados, sem contato atribuído.
    'participants', coalesce((
      select jsonb_agg(jsonb_build_object(
        'reservationId', r.id,
        'publicCode', r.public_code,
        'holderName', r.full_name,
        'holderPhone', r.phone,
        'reservationStatus', r.status::text,
        'quantity', r.quantity,
        'companionsWithoutData', r.quantity - 1,
        'checkedInCount', r.checked_in_count,
        'checkedInAt', r.checked_in_at,
        'checkinMethod', r.checkin_method,
        'checkedInByName', cb.display_name,
        'presence', case
          when r.checked_in_count is null then 'NO_INFO'
          when r.checked_in_count = 0 then 'ABSENT'
          when r.checked_in_count < r.quantity then 'PARTIAL'
          else 'FULL' end) order by r.full_name, r.id)
      from public.reservations r
      left join public.admin_users cb on cb.user_id = r.checked_in_by
      where r.session_id = s.id and r.status = 'CONFIRMED'), '[]'::jsonb),
    'otherReservationsByStatus', coalesce((
      select jsonb_object_agg(x.status, x.n) from (
        select r.status::text as status, count(*) as n from public.reservations r
        where r.session_id = s.id and r.status <> 'CONFIRMED' group by r.status) x), '{}'::jsonb),
    'movedOut', coalesce((
      select jsonb_agg(jsonb_build_object(
        'reservationId', c.reservation_id,
        'publicCode', r.public_code,
        'targetSessionId', c.target_session_id,
        'targetStartsAt', t.starts_at,
        'movedAt', c.created_at,
        'afterSessionEnd', c.created_at > s.ends_at) order by c.created_at, c.id)
      from public.reservation_session_changes c
      join public.reservations r on r.id = c.reservation_id
      join public.sessions t on t.id = c.target_session_id
      where c.previous_session_id = s.id), '[]'::jsonb),
    'standby', coalesce((
      select jsonb_agg(jsonb_build_object(
        'reservationId', st.reservation_id,
        'publicCode', r.public_code,
        'createdAt', st.created_at,
        'previousCheckedInCount', st.previous_checked_in_count) order by st.created_at, st.id)
      from public.reservation_standby st
      join public.reservations r on r.id = st.reservation_id
      where st.original_session_id = s.id), '[]'::jsonb),
    'snapshots', coalesce((
      select jsonb_agg(jsonb_build_object(
        'snapshotId', sn.id,
        'version', sn.version_number,
        'supersedesSnapshotId', sn.supersedes_snapshot_id,
        'revisionReason', sn.revision_reason,
        'outcome', sn.outcome,
        'notHeldReason', sn.not_held_reason,
        'validatedAt', sn.validated_at,
        'validatedByName', vb.display_name,
        -- Validada em dia posterior ao da turma (horário de Brasília).
        'retroactive', (sn.validated_at at time zone 'America/Sao_Paulo')::date > (sn.session_starts_at at time zone 'America/Sao_Paulo')::date,
        'capacityAtValidation', sn.capacity_at_validation,
        'capacityAtCreation', sn.capacity_at_creation,
        'confirmedReservations', sn.confirmed_reservations,
        'confirmedParticipants', sn.confirmed_participants,
        'presentParticipants', sn.present_participants,
        'registeredAbsences', sn.registered_absences,
        'participantsWithoutInfo', sn.participants_without_info,
        'fingerprint', sn.data_fingerprint,
        'isCurrent', sn.id = rec.current_snapshot_id,
        'items', case when sn.id = rec.current_snapshot_id then coalesce((
          select jsonb_agg(jsonb_build_object(
            'reservationId', it.reservation_id,
            'quantity', it.quantity,
            'checkedInCount', it.checked_in_count,
            'checkedInAt', it.checked_in_at,
            'checkinMethod', it.checkin_method,
            'liveStatus', lr.status::text,
            'liveInThisSession', lr.session_id = s.id,
            'liveQuantity', lr.quantity,
            'liveCheckedInCount', lr.checked_in_count,
            'changedSinceValidation', lr.status <> 'CONFIRMED' or lr.session_id <> s.id
                                      or lr.quantity <> it.quantity
                                      or lr.checked_in_count is distinct from it.checked_in_count) order by it.reservation_id)
          from public.session_operational_snapshot_items it
          join public.reservations lr on lr.id = it.reservation_id
          where it.snapshot_id = sn.id), '[]'::jsonb) else null end
      ) order by sn.version_number)
      from public.session_operational_snapshots sn
      left join public.admin_users vb on vb.user_id = sn.created_by
      where sn.session_id = s.id), '[]'::jsonb),
    'dataChangedSinceValidation', rec.current_snapshot_id is not null
      and (select data_fingerprint from public.session_operational_snapshots where id = rec.current_snapshot_id) <> live.data_fingerprint,
    'audit', coalesce((
      select jsonb_agg(jsonb_build_object(
        'action', l.action,
        'actorName', au.display_name,
        'reason', l.reason,
        'metadata', l.metadata,
        'createdAt', l.created_at) order by l.created_at desc, l.id)
      from (
        select * from public.admin_audit_log
        where entity_type = 'SESSION' and entity_id = s.id
        order by created_at desc, id
        limit 100
      ) l
      left join public.admin_users au on au.user_id = l.actor_user_id), '[]'::jsonb)
  );

  return result;
end;
$$;

-- Lista de quem pode ser vinculado (só para quem edita: ADMIN).
create or replace function public.admin_session_history_eligible_instructors(p_actor_id uuid, p_search text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  term text := nullif(btrim(coalesce(p_search, '')), '');
begin
  if not public.is_active_owner_admin(p_actor_id) then
    raise exception 'ADMIN_FORBIDDEN' using errcode = '42501';
  end if;
  if term is not null and char_length(term) > 80 then
    raise exception 'SEARCH_TOO_LONG' using errcode = '22023';
  end if;

  return coalesce((
    select jsonb_agg(jsonb_build_object('userId', au.user_id, 'displayName', au.display_name, 'staffRole', au.role)
                     order by case au.role when 'INSTRUCTOR' then 0 else 1 end, au.display_name, au.user_id)
    from public.admin_users au
    where au.is_active and au.role in ('ADMIN', 'INSTRUCTOR')
      and (term is null or position(
        translate(lower(term), 'áàâãäéèêëíìîïóòôõöúùûüç', 'aaaaaeeeeiiiiooooouuuuc') in
        translate(lower(au.display_name), 'áàâãäéèêëíìîïóòôõöúùûüç', 'aaaaaeeeeiiiiooooouuuuc')) > 0)
  ), '[]'::jsonb);
end;
$$;

-- 6. RPCs de escrita (só ADMIN) --------------------------------------------------

create or replace function public.admin_session_instructors_set(
  p_actor_id uuid,
  p_session_id uuid,
  p_expected_revision integer,
  p_instructors jsonb,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_active_owner_admin(p_actor_id) then
    raise exception 'ADMIN_FORBIDDEN' using errcode = '42501';
  end if;
  perform public.session_history_lock(p_session_id);
  perform public.session_history_lock_rows(array[p_session_id], false);
  return public.session_history_apply_instructors(
    p_actor_id, p_session_id, p_expected_revision, p_instructors, p_reason, 'MANUAL', null, false);
end;
$$;

-- Lote: [{sessionId, expectedRevision, instructors, reason?}]. Prévia (dry run)
-- só lê. Confirmação revalida tudo sob as travas e aplica tudo ou nada.
create or replace function public.admin_session_instructors_batch(
  p_actor_id uuid,
  p_items jsonb,
  p_dry_run boolean,
  p_source text default 'MANUAL',
  p_batch_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  ids uuid[];
  item jsonb;
  outcome jsonb;
  outcomes jsonb := '[]'::jsonb;
  problems jsonb := '[]'::jsonb;
  batch uuid := coalesce(p_batch_id, gen_random_uuid());
  expected integer;
begin
  if not public.is_active_owner_admin(p_actor_id) then
    raise exception 'ADMIN_FORBIDDEN' using errcode = '42501';
  end if;
  if p_dry_run is null then raise exception 'BATCH_INVALID' using errcode = '22023'; end if;
  if coalesce(p_source, '') not in ('MANUAL', 'BACKFILL') then
    raise exception 'INSTRUCTORS_INVALID_SOURCE' using errcode = '22023';
  end if;
  ids := public.session_history_batch_sessions(p_items);
  if exists (select 1 from jsonb_array_elements(p_items) i
             where exists (select 1 from jsonb_object_keys(i.value) k where k not in ('sessionId', 'expectedRevision', 'instructors', 'reason'))
                or (i.value ? 'expectedRevision' and jsonb_typeof(i.value -> 'expectedRevision') not in ('number', 'null'))) then
    raise exception 'BATCH_INVALID' using errcode = '22023';
  end if;

  if not p_dry_run then
    perform public.session_history_lock_many(ids);
    perform public.session_history_lock_rows(ids, false);
  end if;

  -- Primeira passada, só leitura: revalida cada item sob as travas.
  for item in select value from jsonb_array_elements(p_items) loop
    expected := (item ->> 'expectedRevision')::integer;
    outcome := public.session_history_apply_instructors(
      p_actor_id, (item ->> 'sessionId')::uuid, expected, coalesce(item -> 'instructors', 'null'::jsonb),
      item ->> 'reason', p_source, batch, true);
    outcomes := outcomes || jsonb_build_array(outcome);
    if (outcome ->> 'conflict')::boolean or (not p_dry_run and expected is null)
       or jsonb_array_length(coalesce(outcome -> 'errors', '[]'::jsonb)) > 0 then
      problems := problems || jsonb_build_array(jsonb_build_object(
        'sessionId', item ->> 'sessionId',
        'conflict', coalesce((outcome ->> 'conflict')::boolean, false) or expected is null,
        'currentRevision', outcome -> 'currentRevision',
        'errors', coalesce(outcome -> 'errors', '[]'::jsonb)));
    end if;
  end loop;

  if p_dry_run then
    return jsonb_build_object('dryRun', true, 'items', outcomes, 'problems', problems,
                              'canApply', jsonb_array_length(problems) = 0);
  end if;
  if jsonb_array_length(problems) > 0 then
    raise exception 'BATCH_REJECTED' using errcode = 'P0001', detail = problems::text;
  end if;

  outcomes := '[]'::jsonb;
  for item in select value from jsonb_array_elements(p_items) loop
    outcomes := outcomes || jsonb_build_array(public.session_history_apply_instructors(
      p_actor_id, (item ->> 'sessionId')::uuid, (item ->> 'expectedRevision')::integer,
      item -> 'instructors', item ->> 'reason', p_source, batch, false));
  end loop;
  return jsonb_build_object('dryRun', false, 'batchId', batch, 'items', outcomes);
end;
$$;

create or replace function public.admin_session_outcome_record(
  p_actor_id uuid,
  p_session_id uuid,
  p_outcome text,
  p_not_held_reason text,
  p_expected_revision integer,
  p_expected_fingerprint text,
  p_revision_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_active_owner_admin(p_actor_id) then
    raise exception 'ADMIN_FORBIDDEN' using errcode = '42501';
  end if;
  perform public.session_history_lock(p_session_id);
  perform public.session_history_lock_rows(array[p_session_id], true);
  return public.session_history_record_outcome(
    p_actor_id, p_session_id, p_outcome, p_not_held_reason, p_expected_revision, p_expected_fingerprint, p_revision_reason, null);
end;
$$;

-- Lote: [{sessionId, outcome?, notHeldReason?, expectedRevision?, expectedFingerprint?, revisionReason?}].
-- A prévia devolve totais, impressão digital, sugestão e evidências contrárias,
-- e nunca grava. A confirmação exige outcome, revisão e impressão digital de
-- cada item; qualquer item desatualizado rejeita o lote inteiro.
create or replace function public.admin_session_outcome_batch(
  p_actor_id uuid,
  p_items jsonb,
  p_dry_run boolean,
  p_batch_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  ids uuid[];
  item jsonb;
  preview jsonb;
  previews jsonb := '[]'::jsonb;
  problems jsonb := '[]'::jsonb;
  results jsonb := '[]'::jsonb;
  batch uuid := coalesce(p_batch_id, gen_random_uuid());
begin
  if not public.is_active_owner_admin(p_actor_id) then
    raise exception 'ADMIN_FORBIDDEN' using errcode = '42501';
  end if;
  if p_dry_run is null then raise exception 'BATCH_INVALID' using errcode = '22023'; end if;
  ids := public.session_history_batch_sessions(p_items);
  if exists (select 1 from jsonb_array_elements(p_items) i
             where exists (select 1 from jsonb_object_keys(i.value) k
                           where k not in ('sessionId', 'outcome', 'notHeldReason', 'expectedRevision', 'expectedFingerprint', 'revisionReason'))
                or (i.value ? 'expectedRevision' and jsonb_typeof(i.value -> 'expectedRevision') not in ('number', 'null'))) then
    raise exception 'BATCH_INVALID' using errcode = '22023';
  end if;

  if not p_dry_run then
    perform public.session_history_lock_many(ids);
    perform public.session_history_lock_rows(ids, true);
  end if;

  for item in select value from jsonb_array_elements(p_items) loop
    preview := public.session_history_outcome_preview(
      (item ->> 'sessionId')::uuid, nullif(item ->> 'outcome', ''), nullif(item ->> 'notHeldReason', ''),
      (item ->> 'expectedRevision')::integer, nullif(item ->> 'expectedFingerprint', ''), item ->> 'revisionReason');
    previews := previews || jsonb_build_array(preview);
    if (preview ->> 'stale')::boolean
       or jsonb_array_length(preview -> 'errors') > 0
       or (not p_dry_run and (nullif(item ->> 'outcome', '') is null
                              or item -> 'expectedRevision' is null or jsonb_typeof(item -> 'expectedRevision') = 'null'
                              or nullif(item ->> 'expectedFingerprint', '') is null)) then
      problems := problems || jsonb_build_array(jsonb_build_object(
        'sessionId', item ->> 'sessionId',
        'stale', coalesce((preview ->> 'stale')::boolean, false),
        'currentRevision', preview -> 'currentRevision',
        'currentFingerprint', preview -> 'currentFingerprint',
        'errors', preview -> 'errors'));
    end if;
  end loop;

  if p_dry_run then
    return jsonb_build_object('dryRun', true, 'items', previews, 'problems', problems,
                              'canApply', jsonb_array_length(problems) = 0);
  end if;
  if jsonb_array_length(problems) > 0 then
    raise exception 'BATCH_REJECTED' using errcode = 'P0001', detail = problems::text;
  end if;

  for item in select value from jsonb_array_elements(p_items) loop
    results := results || jsonb_build_array(public.session_history_record_outcome(
      p_actor_id, (item ->> 'sessionId')::uuid, item ->> 'outcome', nullif(item ->> 'notHeldReason', ''),
      (item ->> 'expectedRevision')::integer, item ->> 'expectedFingerprint', item ->> 'revisionReason', batch));
  end loop;
  return jsonb_build_object('dryRun', false, 'batchId', batch, 'items', results);
end;
$$;

create or replace function public.admin_session_notes_update(
  p_actor_id uuid,
  p_session_id uuid,
  p_expected_revision integer,
  p_notes text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  notes text := nullif(btrim(coalesce(p_notes, '')), '');
  rec public.session_operational_records%rowtype;
  new_revision integer;
begin
  if not public.is_active_owner_admin(p_actor_id) then
    raise exception 'ADMIN_FORBIDDEN' using errcode = '42501';
  end if;
  if notes is not null and char_length(notes) > 2000 then
    raise exception 'NOTES_TOO_LONG' using errcode = '22023';
  end if;
  if not public.session_history_text_is_safe(notes) then
    raise exception 'NOTES_CONTAIN_PERSONAL_DATA' using errcode = '22023';
  end if;
  if not exists (select 1 from public.sessions where id = p_session_id) then
    raise exception 'SESSION_NOT_FOUND' using errcode = 'P0002';
  end if;

  perform public.session_history_lock(p_session_id);
  perform public.session_history_lock_rows(array[p_session_id], false);
  select * into rec from public.session_operational_records where session_id = p_session_id;
  if p_expected_revision is null or p_expected_revision <> coalesce(rec.notes_revision, 0) then
    raise exception 'SESSION_NOTES_CHANGED' using errcode = 'P0001',
      detail = jsonb_build_object('sessionId', p_session_id, 'currentRevision', coalesce(rec.notes_revision, 0))::text;
  end if;
  if rec.admin_notes is not distinct from notes then
    return jsonb_build_object('sessionId', p_session_id, 'revision', coalesce(rec.notes_revision, 0), 'changed', false);
  end if;

  insert into public.session_operational_records (session_id, updated_by)
  values (p_session_id, p_actor_id)
  on conflict (session_id) do nothing;

  update public.session_operational_records
  set admin_notes = notes, notes_revision = notes_revision + 1, updated_at = now(), updated_by = p_actor_id
  where session_id = p_session_id
  returning notes_revision into new_revision;

  -- Histórico das observações (P5): texto anterior e novo, já validados. O limite
  -- de 32 KB comporta dois textos de 2000 caracteres mesmo com escapes do JSON.
  perform public.session_history_audit(p_actor_id, 'SESSION_NOTES_UPDATED', p_session_id, null,
    jsonb_build_object('sessionId', p_session_id, 'revision', new_revision,
                       'previousNotes', rec.admin_notes, 'notes', notes), 32768);

  return jsonb_build_object('sessionId', p_session_id, 'revision', new_revision, 'changed', true);
end;
$$;

-- 7. Privilégios das funções -------------------------------------------------------
--
-- No Supabase, função nova nasce executável por PUBLIC e, pelos privilégios
-- padrão do projeto, por anon, authenticated e service_role. Tudo é revogado;
-- depois só as oito RPCs voltam para a service role. As auxiliares são
-- alcançadas pelas RPCs como proprietário.

do $$
declare
  signature text;
begin
  foreach signature in array array[
    'public.session_history_text_is_safe(text)',
    'public.session_history_json_is_safe(jsonb, integer)',
    'public.session_instructor_evidence_is_valid(jsonb)',
    'public.session_history_reject_change()',
    'public.session_instructors_guard_update()',
    'public.session_operational_snapshots_guard_insert()',
    'public.session_operational_snapshot_totals_check()',
    'public.session_operational_records_guard()',
    'public.session_history_lock_key(uuid)',
    'public.session_history_lock(uuid)',
    'public.session_history_instructor_eligible(uuid)',
    'public.session_history_audit(uuid, text, uuid, text, jsonb, integer)',
    'public.session_history_live_reservations(uuid)',
    'public.session_history_live_summary(uuid)',
    'public.session_history_capacity_at_creation(uuid)',
    'public.session_history_evidence(uuid)',
    'public.session_history_situation(text, text, timestamptz, timestamptz, integer)',
    'public.session_history_parse_instructors(jsonb, boolean)',
    'public.session_history_apply_instructors(uuid, uuid, integer, jsonb, text, text, uuid, boolean)',
    'public.session_history_outcome_preview(uuid, text, text, integer, text, text)',
    'public.session_history_record_outcome(uuid, uuid, text, text, integer, text, text, uuid)',
    'public.session_history_batch_sessions(jsonb)',
    'public.session_history_lock_many(uuid[])',
    'public.session_history_lock_rows(uuid[], boolean)',
    'public.admin_session_history_list(uuid, jsonb, integer, integer)',
    'public.admin_session_history_detail(uuid, uuid)',
    'public.admin_session_history_eligible_instructors(uuid, text)',
    'public.admin_session_instructors_set(uuid, uuid, integer, jsonb, text)',
    'public.admin_session_instructors_batch(uuid, jsonb, boolean, text, uuid)',
    'public.admin_session_outcome_record(uuid, uuid, text, text, integer, text, text)',
    'public.admin_session_outcome_batch(uuid, jsonb, boolean, uuid)',
    'public.admin_session_notes_update(uuid, uuid, integer, text)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', signature);
  end loop;
end;
$$;

grant execute on function public.admin_session_history_list(uuid, jsonb, integer, integer) to service_role;
grant execute on function public.admin_session_history_detail(uuid, uuid) to service_role;
grant execute on function public.admin_session_history_eligible_instructors(uuid, text) to service_role;
grant execute on function public.admin_session_instructors_set(uuid, uuid, integer, jsonb, text) to service_role;
grant execute on function public.admin_session_instructors_batch(uuid, jsonb, boolean, text, uuid) to service_role;
grant execute on function public.admin_session_outcome_record(uuid, uuid, text, text, integer, text, text) to service_role;
grant execute on function public.admin_session_outcome_batch(uuid, jsonb, boolean, uuid) to service_role;
grant execute on function public.admin_session_notes_update(uuid, uuid, integer, text) to service_role;
