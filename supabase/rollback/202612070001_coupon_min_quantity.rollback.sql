-- ROLLBACK de 202612070001_coupon_min_quantity.sql: devolve as 7 funções exatamente
-- como estavam (fase 2 e guarda de edição) e remove as assinaturas com o mínimo.
--
-- A coluna `coupons.min_quantity` e a restrição FICAM, como registro: nenhum dado é
-- apagado. Sem as funções novas, ninguém lê a coluna e todo cupom volta a valer a
-- partir de 1 participante. Por isso o rollback RECUSA, sem alterar nada, enquanto
-- existir cupom ATIVO com mínimo maior que 1: desative-o antes (ou ajuste o mínimo).
--
-- Ordem com os outros rollbacks: este primeiro, depois o da guarda (202612010001) e
-- por último o da fase 2 (202611020001).
begin;
set local lock_timeout = '5s';

do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'coupons' and column_name = 'min_quantity')
     and exists (select 1 from public.coupons where status = 'ACTIVE' and min_quantity > 1) then
    raise exception 'ROLLBACK_RECUSADO: há cupom ativo com mínimo de participantes maior que 1; desative-o antes';
  end if;
end;
$$;

drop function if exists public.admin_update_coupon_if_unchanged(uuid, uuid, timestamptz, text, integer, integer, date, date, integer, text, uuid[], text);
drop function if exists public.admin_update_coupon(uuid, uuid, text, integer, integer, date, date, integer, text, uuid[], text);
drop function if exists public.admin_create_coupon(uuid, text, integer, integer, date, date, integer, text, uuid[], text, text);
drop function if exists public.coupon_admin_input_error(text, integer, integer, date, date, integer, text, uuid[], text);

create or replace function public.preview_coupon(p_session_id uuid, p_quantity integer, p_code text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  normalized text := public.coupon_normalize_code(p_code);
  target_session public.sessions%rowtype;
  target public.coupons%rowtype;
  reason text;
  final_unit integer;
begin
  if p_quantity is null or p_quantity < 1 or p_quantity > 20 then
    raise exception 'INVALID_QUANTITY' using errcode = '22023';
  end if;

  select * into target_session from public.sessions where id = p_session_id;
  if not found or target_session.status <> 'OPEN' or target_session.starts_at <= now() then
    return jsonb_build_object('ok', false, 'reason', 'SESSION_UNAVAILABLE');
  end if;
  if (select s.min_charge_cents from public.coupon_settings s where s.singleton) is null then
    return jsonb_build_object('ok', false, 'reason', 'COUPON_UNAVAILABLE');
  end if;

  select * into target from public.coupons where code = normalized;
  if not found then return jsonb_build_object('ok', false, 'reason', 'COUPON_NOT_FOUND'); end if;

  reason := public.coupon_rejection(target.id, target_session.experience_id);
  if reason is null then
    reason := public.coupon_price_rejection(target_session.price_cents, target.percent_off, p_quantity);
  end if;
  if reason is not null then return jsonb_build_object('ok', false, 'reason', reason); end if;

  final_unit := public.coupon_discounted_unit_cents(target_session.price_cents, target.percent_off);
  return jsonb_build_object(
    'ok', true,
    'code', target.code,
    'percentOff', target.percent_off,
    'quantity', p_quantity,
    'originalUnitPriceCents', target_session.price_cents,
    'unitPriceCents', final_unit,
    'originalTotalCents', target_session.price_cents * p_quantity,
    'discountCents', (target_session.price_cents - final_unit) * p_quantity,
    'totalCents', final_unit * p_quantity
  );
end;
$$;

create or replace function public.create_pre_reservation_with_coupon(
  p_session_id uuid,
  p_full_name text,
  p_cpf text,
  p_phone text,
  p_email text,
  p_quantity integer,
  p_notes text,
  p_idempotency_key uuid,
  p_coupon_code text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  normalized text := public.coupon_normalize_code(p_coupon_code);
  target public.coupons%rowtype;
  session_experience uuid;
  created jsonb;
  created_id uuid;
  created_here boolean;
  booked public.reservations%rowtype;
  reason text;
  final_unit integer;
begin
  if exists (select 1 from public.reservations where idempotency_key = p_idempotency_key) then
    created := public.create_pre_reservation(p_session_id, p_full_name, p_cpf, p_phone, p_email, p_quantity, p_notes, p_idempotency_key);
    return created || jsonb_build_object('coupon', public.coupon_reservation_summary((created ->> 'reservationId')::uuid));
  end if;

  if (select s.min_charge_cents from public.coupon_settings s where s.singleton) is null then
    raise exception using message = 'COUPON_UNAVAILABLE', errcode = 'P0001';
  end if;

  -- A trava do cupom serializa quem disputa o último uso.
  select * into target from public.coupons where code = normalized for update;
  if not found then raise exception using message = 'COUPON_NOT_FOUND', errcode = 'P0001'; end if;

  -- Outra tentativa com a mesma chave pode ter terminado enquanto esperávamos.
  if exists (select 1 from public.reservations where idempotency_key = p_idempotency_key) then
    created := public.create_pre_reservation(p_session_id, p_full_name, p_cpf, p_phone, p_email, p_quantity, p_notes, p_idempotency_key);
    return created || jsonb_build_object('coupon', public.coupon_reservation_summary((created ->> 'reservationId')::uuid));
  end if;

  select s.experience_id into session_experience from public.sessions s where s.id = p_session_id;
  if not found then raise exception using message = 'SESSION_UNAVAILABLE', errcode = 'P0001'; end if;

  reason := public.coupon_rejection(target.id, session_experience);
  if reason is not null then raise exception using message = reason, errcode = 'P0001'; end if;

  created := public.create_pre_reservation(p_session_id, p_full_name, p_cpf, p_phone, p_email, p_quantity, p_notes, p_idempotency_key);
  created_id := (created ->> 'reservationId')::uuid;

  -- Uma tentativa sem cupom com a mesma chave, concorrente, pode ter gravado a
  -- reserva primeiro: ela não é desta transação e fica como está.
  select r.xmin::text::bigint = txid_current() % 4294967296 into created_here
  from public.reservations r where r.id = created_id;
  if not coalesce(created_here, false) then
    return created || jsonb_build_object('coupon', public.coupon_reservation_summary(created_id));
  end if;

  select * into booked from public.reservations where id = created_id;
  reason := public.coupon_price_rejection(booked.unit_price_cents, target.percent_off, booked.quantity);
  if reason is not null then raise exception using message = reason, errcode = 'P0001'; end if;

  final_unit := public.coupon_discounted_unit_cents(booked.unit_price_cents, target.percent_off);
  update public.reservations set unit_price_cents = final_unit, updated_at = now() where id = booked.id;

  insert into public.coupon_redemptions (
    coupon_id, reservation_id, code, percent_off, quantity,
    original_unit_price_cents, unit_price_cents, original_total_cents, discount_cents, total_cents
  ) values (
    target.id, booked.id, target.code, target.percent_off, booked.quantity,
    booked.unit_price_cents, final_unit, booked.quantity * booked.unit_price_cents,
    booked.quantity * (booked.unit_price_cents - final_unit), booked.quantity * final_unit
  );

  return created || jsonb_build_object(
    'totalCents', (select r.total_cents from public.reservations r where r.id = booked.id),
    'coupon', public.coupon_reservation_summary(booked.id)
  );
end;
$$;

create or replace function public.admin_coupon_json(p_coupon_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with target as (select * from public.coupons where id = p_coupon_id),
  usage as (
    select
      count(*) filter (where state = 'RESERVED')::integer as reserved,
      count(*) filter (where state = 'CONFIRMED')::integer as confirmed,
      count(*) filter (where state = 'CANCELLED_AFTER_PAYMENT')::integer as cancelled_after_payment,
      count(*) filter (where state = 'RELEASED')::integer as released,
      count(*) filter (where state = 'LAPSED')::integer as lapsed,
      count(*)::integer as redemptions
    from (
      select public.coupon_redemption_state(cr.released_at, r.status::text, r.confirmed_at, r.expires_at) as state
      from public.coupon_redemptions cr join public.reservations r on r.id = cr.reservation_id
      where cr.coupon_id = p_coupon_id
    ) states
  )
  select jsonb_build_object(
    'id', t.id,
    'code', t.code,
    'percentOff', t.percent_off,
    'validFrom', t.valid_from,
    'validUntil', t.valid_until,
    'maxUses', t.max_uses,
    'scope', t.scope,
    'status', t.status,
    'description', t.description,
    'experiences', coalesce((
      select jsonb_agg(jsonb_build_object('id', e.id, 'title', e.title, 'slug', e.slug, 'kind', e.kind) order by e.title)
      from public.coupon_experiences ce join public.experiences e on e.id = ce.experience_id
      where ce.coupon_id = t.id
    ), '[]'::jsonb),
    'uses', jsonb_build_object(
      'counted', u.reserved + u.confirmed + u.cancelled_after_payment,
      'reserved', u.reserved,
      'confirmed', u.confirmed,
      'cancelledAfterPayment', u.cancelled_after_payment,
      'released', u.released,
      'lapsed', u.lapsed
    ),
    -- Código, percentual e aplicabilidade travam no primeiro uso, qualquer que seja.
    'locked', u.redemptions > 0,
    'state', case
      when t.status = 'INACTIVE' then 'INACTIVE'
      when t.valid_until is not null and public.coupon_today() > t.valid_until then 'EXPIRED'
      when t.valid_from is not null and public.coupon_today() < t.valid_from then 'SCHEDULED'
      when t.max_uses is not null and u.reserved + u.confirmed + u.cancelled_after_payment >= t.max_uses then 'EXHAUSTED'
      else 'ACTIVE'
    end,
    'overLimit', t.max_uses is not null and u.confirmed + u.cancelled_after_payment > t.max_uses,
    'excessCount', case when t.max_uses is null then 0 else greatest(u.confirmed + u.cancelled_after_payment - t.max_uses, 0) end,
    'createdAt', t.created_at,
    'updatedAt', t.updated_at
  )
  from target t cross join usage u
$$;

create or replace function public.coupon_admin_input_error(
  p_code text,
  p_percent_off integer,
  p_valid_from date,
  p_valid_until date,
  p_max_uses integer,
  p_scope text,
  p_experience_ids uuid[],
  p_description text
)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  ids uuid[] := coalesce(p_experience_ids, '{}'::uuid[]);
  distinct_ids integer;
begin
  if public.coupon_normalize_code(p_code) !~ '^[A-Z0-9-]{3,32}$' or public.coupon_normalize_code(p_code) !~ '[A-Z0-9]' then
    return 'COUPON_INVALID_CODE';
  end if;
  if p_percent_off is null or p_percent_off < 1 or p_percent_off > 99 then return 'COUPON_INVALID_PERCENT'; end if;
  if p_valid_from is not null and p_valid_until is not null and p_valid_until < p_valid_from then return 'COUPON_INVALID_VALIDITY'; end if;
  if p_max_uses is not null and p_max_uses < 1 then return 'COUPON_INVALID_LIMIT'; end if;
  if p_scope is null or p_scope not in ('ALL_REGULAR', 'SELECTED') then return 'COUPON_INVALID_SCOPE'; end if;
  select count(distinct id) into distinct_ids from unnest(ids) as id;
  if p_scope = 'ALL_REGULAR' and distinct_ids > 0 then return 'COUPON_INVALID_EXPERIENCES'; end if;
  if p_scope = 'SELECTED' and (
       distinct_ids = 0
       or distinct_ids <> (select count(*) from public.experiences e where e.id = any(ids))
     ) then
    return 'COUPON_INVALID_EXPERIENCES';
  end if;
  if p_description is not null and char_length(btrim(p_description)) > 500 then return 'COUPON_INVALID_DESCRIPTION'; end if;
  return null;
end;
$$;

create or replace function public.admin_create_coupon(
  p_actor_id uuid,
  p_code text,
  p_percent_off integer,
  p_valid_from date,
  p_valid_until date,
  p_max_uses integer,
  p_scope text,
  p_experience_ids uuid[],
  p_status text,
  p_description text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  normalized text := public.coupon_normalize_code(p_code);
  input_error text;
  created_id uuid;
begin
  if not public.is_active_owner_admin(p_actor_id) then
    raise exception 'COUPON_ADMIN_FORBIDDEN' using errcode = '42501';
  end if;
  input_error := public.coupon_admin_input_error(p_code, p_percent_off, p_valid_from, p_valid_until, p_max_uses, p_scope, p_experience_ids, p_description);
  if input_error is not null then raise exception using message = input_error, errcode = '22023'; end if;
  if p_status is null or p_status not in ('ACTIVE', 'INACTIVE') then
    raise exception 'COUPON_INVALID_STATUS' using errcode = '22023';
  end if;
  if exists (select 1 from public.coupons where code = normalized) then
    raise exception 'COUPON_CODE_TAKEN' using errcode = '23505';
  end if;

  insert into public.coupons (code, percent_off, valid_from, valid_until, max_uses, scope, status, description, created_by, updated_by)
  values (normalized, p_percent_off, p_valid_from, p_valid_until, p_max_uses, p_scope, p_status,
          nullif(btrim(coalesce(p_description, '')), ''), p_actor_id, p_actor_id)
  returning id into created_id;

  if p_scope = 'SELECTED' then
    insert into public.coupon_experiences (coupon_id, experience_id)
    select created_id, id from (select distinct unnest(p_experience_ids) as id) ids;
  end if;

  insert into public.admin_audit_log (actor_user_id, action, entity_type, entity_id, metadata)
  values (p_actor_id, 'COUPON_CREATED', 'COUPON', created_id, jsonb_build_object('coupon', public.admin_coupon_json(created_id) - 'uses' - 'state' - 'locked' - 'overLimit' - 'excessCount'));

  return public.admin_coupon_json(created_id);
end;
$$;

create or replace function public.admin_update_coupon(
  p_actor_id uuid,
  p_coupon_id uuid,
  p_code text,
  p_percent_off integer,
  p_valid_from date,
  p_valid_until date,
  p_max_uses integer,
  p_scope text,
  p_experience_ids uuid[],
  p_description text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  normalized text := public.coupon_normalize_code(p_code);
  target public.coupons%rowtype;
  input_error text;
  current_ids uuid[];
  requested_ids uuid[];
  before_json jsonb;
  locked boolean;
begin
  if not public.is_active_owner_admin(p_actor_id) then
    raise exception 'COUPON_ADMIN_FORBIDDEN' using errcode = '42501';
  end if;
  select * into target from public.coupons where id = p_coupon_id for update;
  if not found then raise exception 'COUPON_NOT_FOUND' using errcode = 'P0002'; end if;

  input_error := public.coupon_admin_input_error(p_code, p_percent_off, p_valid_from, p_valid_until, p_max_uses, p_scope, p_experience_ids, p_description);
  if input_error is not null then raise exception using message = input_error, errcode = '22023'; end if;

  select coalesce(array_agg(experience_id order by experience_id), '{}') into current_ids
  from public.coupon_experiences where coupon_id = target.id;
  select coalesce(array_agg(id order by id), '{}') into requested_ids
  from (select distinct unnest(coalesce(p_experience_ids, '{}'::uuid[])) as id) ids;

  locked := exists (select 1 from public.coupon_redemptions where coupon_id = target.id);
  if locked and (normalized <> target.code or p_percent_off <> target.percent_off or p_scope <> target.scope or requested_ids <> current_ids) then
    raise exception 'COUPON_LOCKED_FIELDS' using errcode = '22023';
  end if;
  if normalized <> target.code and exists (select 1 from public.coupons where code = normalized and id <> target.id) then
    raise exception 'COUPON_CODE_TAKEN' using errcode = '23505';
  end if;
  -- Reduzir o limite abaixo dos usos que já contam é recusado. Manter (ou subir)
  -- um limite que um pagamento tardio já ultrapassou não é: senão um cupom em
  -- excesso nunca mais poderia ter data ou descrição editadas.
  if p_max_uses is not null
     and p_max_uses < public.coupon_uses(target.id)
     and (target.max_uses is null or p_max_uses < target.max_uses) then
    raise exception 'COUPON_LIMIT_BELOW_USAGE' using errcode = '22023';
  end if;

  before_json := public.admin_coupon_json(target.id) - 'uses' - 'state' - 'locked' - 'overLimit' - 'excessCount';

  update public.coupons
  set code = normalized,
      percent_off = p_percent_off,
      valid_from = p_valid_from,
      valid_until = p_valid_until,
      max_uses = p_max_uses,
      scope = p_scope,
      description = nullif(btrim(coalesce(p_description, '')), ''),
      updated_by = p_actor_id,
      updated_at = now()
  where id = target.id;

  if requested_ids <> current_ids then
    delete from public.coupon_experiences where coupon_id = target.id;
    insert into public.coupon_experiences (coupon_id, experience_id)
    select target.id, unnest(requested_ids);
  end if;

  insert into public.admin_audit_log (actor_user_id, action, entity_type, entity_id, metadata)
  values (p_actor_id, 'COUPON_UPDATED', 'COUPON', target.id, jsonb_build_object(
    'before', before_json,
    'after', public.admin_coupon_json(target.id) - 'uses' - 'state' - 'locked' - 'overLimit' - 'excessCount'
  ));

  return public.admin_coupon_json(target.id);
end;
$$;

create or replace function public.admin_update_coupon_if_unchanged(
  p_actor_id uuid,
  p_coupon_id uuid,
  p_expected_updated_at timestamptz,
  p_code text,
  p_percent_off integer,
  p_valid_from date,
  p_valid_until date,
  p_max_uses integer,
  p_scope text,
  p_experience_ids uuid[],
  p_description text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  current_updated_at timestamptz;
begin
  if not public.is_active_owner_admin(p_actor_id) then
    raise exception 'COUPON_ADMIN_FORBIDDEN' using errcode = '42501';
  end if;
  select updated_at into current_updated_at from public.coupons where id = p_coupon_id for update;
  if not found then raise exception 'COUPON_NOT_FOUND' using errcode = 'P0002'; end if;
  if p_expected_updated_at is null or current_updated_at <> p_expected_updated_at then
    -- Nunca 40001: o PostgREST repete sozinho as falhas de serialização.
    raise exception 'COUPON_STALE' using errcode = 'P0001';
  end if;
  return public.admin_update_coupon(
    p_actor_id, p_coupon_id, p_code, p_percent_off, p_valid_from, p_valid_until,
    p_max_uses, p_scope, p_experience_ids, p_description
  );
end;
$$;

revoke all on function public.coupon_admin_input_error(text, integer, date, date, integer, text, uuid[], text) from public, anon, authenticated, service_role;
revoke all on function public.admin_create_coupon(uuid, text, integer, date, date, integer, text, uuid[], text, text) from public, anon, authenticated;
revoke all on function public.admin_update_coupon(uuid, uuid, text, integer, date, date, integer, text, uuid[], text) from public, anon, authenticated;
revoke all on function public.admin_update_coupon_if_unchanged(uuid, uuid, timestamptz, text, integer, date, date, integer, text, uuid[], text) from public, anon, authenticated;
grant execute on function public.admin_create_coupon(uuid, text, integer, date, date, integer, text, uuid[], text, text) to service_role;
grant execute on function public.admin_update_coupon(uuid, uuid, text, integer, date, date, integer, text, uuid[], text) to service_role;
grant execute on function public.admin_update_coupon_if_unchanged(uuid, uuid, timestamptz, text, integer, date, date, integer, text, uuid[], text) to service_role;
commit;
