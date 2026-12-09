-- Verificação funcional representativa do banco RESTAURADO (só em ambiente
-- descartável; o restore.sh já recusou qualquer destino sem a marca).
-- Tudo roda numa transação desfeita no fim: nada do que é gravado aqui fica.
-- Uma eventual chamada de pg_net enfileirada por gatilho também é desfeita,
-- porque a fila só é processada depois de um commit.
-- Saída: uma linha "funcional=ok" ou o erro "FUNCIONAL_<motivo>" (sem dados).
begin;

do $$
declare
  n bigint;
  actor uuid;
  sess uuid;
  rev integer;
  audit_before bigint;
  detail jsonb;
  result jsonb;
  t text;
begin
  -- 1. Fronteira de acesso: o papel público (anon) não lê dado sensível.
  foreach t in array array['public.reservations', 'public.admin_users', 'public.admin_audit_log', 'public.payment_events'] loop
    if to_regclass(t) is null then raise exception 'FUNCIONAL_tabela_ausente'; end if;
    begin
      execute 'set local role anon';
      execute format('select count(*) from %s', t) into n;
      execute 'reset role';
      if n > 0 then raise exception 'FUNCIONAL_anon_le_dado_protegido'; end if;
    exception when insufficient_privilege then
      execute 'reset role';
    end;
  end loop;

  -- 2. Fluxo administrativo de leitura (F1): detalhe de uma turma real.
  select a.user_id into actor from public.admin_users a where public.is_active_owner_admin(a.user_id) limit 1;
  if actor is null then raise exception 'FUNCIONAL_sem_administrador_ativo'; end if;
  select s.id into sess from public.sessions s order by s.id limit 1;
  if sess is null then raise exception 'FUNCIONAL_sem_turma'; end if;
  detail := public.admin_session_history_detail(actor, sess);
  if detail is null or detail = '{}'::jsonb then
    raise exception 'FUNCIONAL_detalhe_vazio';
  end if;

  -- 3. Fluxo administrativo de escrita (F1) com auditoria — desfeito no fim.
  select count(*) into audit_before from public.admin_audit_log;
  select coalesce((select r.notes_revision from public.session_operational_records r where r.session_id = sess), 0) into rev;
  result := public.admin_session_notes_update(actor, sess, rev, 'verificacao de recuperacao ' || translate(md5(clock_timestamp()::text), '0123456789', 'ghijklmnop'));
  if coalesce((result ->> 'changed')::boolean, true) is false then raise exception 'FUNCIONAL_escrita_sem_efeito'; end if;
  select count(*) into n from public.admin_audit_log;
  if n <= audit_before then raise exception 'FUNCIONAL_auditoria_nao_registrada'; end if;

  -- Sem nextval: o avanço de sequência não é desfeito pelo rollback e deixaria
  -- o banco restaurado diferente do backup. O uso de sequências pela aplicação
  -- já é coberto pelos privilégios efetivos e pelo valor comparado.
end
$$;

select 'funcional=ok';
rollback;
