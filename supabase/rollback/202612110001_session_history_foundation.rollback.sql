-- ROLLBACK de `202612110001_session_history_foundation.sql`.
--
-- Remove só o que a F1 criou: as 8 RPCs, as 24 funções internas e as quatro
-- tabelas do histórico. Nenhuma tabela, coluna, função, gatilho ou política que
-- já existia é tocada; turmas, reservas, pagamentos e check-ins ficam como estão.
--
-- RECUSA a remoção se qualquer uma das quatro tabelas tiver linha: vínculo de
-- instrutor, registro, fotografia ou item. Nesse caso nada é removido e o erro
-- diz quantas linhas há em cada tabela. Histórico registrado não é descartado
-- por rollback; se for mesmo preciso, isso é uma decisão à parte, com exportação
-- antes.
--
-- As linhas que as RPCs gravaram no `admin_audit_log` (ações SESSION_INSTRUCTOR_*,
-- SESSION_OUTCOME_*, SESSION_NOTES_UPDATED) não são apagadas por este script.
--
-- Com o código do painel da F2 publicado, as telas do histórico passam a
-- responder erro depois deste rollback: reverter o código antes.
-- Rodar inteiro; idempotente.
begin;
set local lock_timeout = '5s';

do $$
declare
  counts jsonb := '{}'::jsonb;
  total bigint := 0;
  table_name text;
  n bigint;
begin
  foreach table_name in array array['session_instructors', 'session_operational_records',
                                    'session_operational_snapshots', 'session_operational_snapshot_items'] loop
    if to_regclass('public.' || table_name) is not null then
      execute format('select count(*) from public.%I', table_name) into n;
      counts := counts || jsonb_build_object(table_name, n);
      total := total + n;
    end if;
  end loop;
  if total > 0 then
    raise exception 'SESSION_HISTORY_ROLLBACK_REFUSED: as tabelas do histórico têm dados %', counts
      using errcode = 'P0001',
            hint = 'Nada foi removido. Rollback destrutivo de histórico registrado exige decisão explícita e exportação prévia.';
  end if;
end;
$$;

-- RPCs chamadas pelo servidor.
drop function if exists public.admin_session_notes_update(uuid, uuid, integer, text);
drop function if exists public.admin_session_outcome_batch(uuid, jsonb, boolean, uuid);
drop function if exists public.admin_session_outcome_record(uuid, uuid, text, text, integer, text, text);
drop function if exists public.admin_session_instructors_batch(uuid, jsonb, boolean, text, uuid);
drop function if exists public.admin_session_instructors_set(uuid, uuid, integer, jsonb, text);
drop function if exists public.admin_session_history_eligible_instructors(uuid, text);
drop function if exists public.admin_session_history_detail(uuid, uuid);
drop function if exists public.admin_session_history_list(uuid, jsonb, integer, integer);

-- Tabelas (vazias, conferido acima). Os gatilhos e as restrições saem junto.
drop table if exists public.session_operational_records;
drop table if exists public.session_operational_snapshot_items;
drop table if exists public.session_operational_snapshots;
drop table if exists public.session_instructors;

-- Funções internas, depois das tabelas que as usam em gatilhos e restrições.
drop function if exists public.session_history_lock_rows(uuid[], boolean);
drop function if exists public.session_history_lock_many(uuid[]);
drop function if exists public.session_history_batch_sessions(jsonb);
drop function if exists public.session_history_record_outcome(uuid, uuid, text, text, integer, text, text, uuid);
drop function if exists public.session_history_outcome_preview(uuid, text, text, integer, text, text);
drop function if exists public.session_history_apply_instructors(uuid, uuid, integer, jsonb, text, text, uuid, boolean);
drop function if exists public.session_history_parse_instructors(jsonb, boolean);
drop function if exists public.session_history_situation(text, text, timestamptz, timestamptz, integer);
drop function if exists public.session_history_evidence(uuid);
drop function if exists public.session_history_capacity_at_creation(uuid);
drop function if exists public.session_history_live_summary(uuid);
drop function if exists public.session_history_live_reservations(uuid);
drop function if exists public.session_history_audit(uuid, text, uuid, text, jsonb, integer);
drop function if exists public.session_history_instructor_eligible(uuid);
drop function if exists public.session_history_lock(uuid);
drop function if exists public.session_history_lock_key(uuid);
drop function if exists public.session_operational_records_guard();
drop function if exists public.session_operational_snapshot_totals_check();
drop function if exists public.session_operational_snapshots_guard_insert();
drop function if exists public.session_instructors_guard_update();
drop function if exists public.session_history_reject_change();
drop function if exists public.session_instructor_evidence_is_valid(jsonb);
drop function if exists public.session_history_json_is_safe(jsonb, integer);
drop function if exists public.session_history_text_is_safe(text);

commit;
