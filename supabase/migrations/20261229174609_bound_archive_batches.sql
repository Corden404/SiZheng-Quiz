-- A single, explicitly opened window shared by every scheduler and Edge isolate.
-- Only a database operator can open another batch. No user identifiers are retained.
create table private_security.archive_batch (
  singleton boolean primary key default true check (singleton),
  mode text not null check (mode in ('verify','active')),
  max_jobs integer not null check (max_jobs between 1 and 10),
  largest_first boolean not null,
  started_at timestamptz not null default clock_timestamp(),
  claimed integer not null default 0 check (claimed between 0 and max_jobs),
  completed integer not null default 0 check (completed between 0 and claimed),
  flight uuid,
  stopped text
);
alter table private_security.archive_batch enable row level security;
revoke all on private_security.archive_batch from public,anon,authenticated,service_role;

create function private_security.start_archive_batch(p_mode text,p_limit integer,p_largest boolean default false)
returns void language plpgsql set search_path='' as $$
begin
  insert into private_security.archive_batch(mode,max_jobs,largest_first)
    values(p_mode,p_limit,p_largest)
  on conflict(singleton) do update set mode=excluded.mode,max_jobs=excluded.max_jobs,
    largest_first=excluded.largest_first,started_at=excluded.started_at,
    claimed=0,completed=0,stopped=null
    where archive_batch.stopped is not null and archive_batch.flight is null;
  if not found then raise exception 'Archive batch still open'; end if;
  if exists(select from private_security.lifecycle where state='archiving')
    then raise exception 'Resolve outstanding archive first'; end if;
end;
$$;

-- Do not depend on the five-minute log sampler for admission or final cutover.
create function private_security.archive_warning() returns text language sql stable set search_path='' as $$
  select case
    when (h->>'missing_backups')::bigint>0 then 'missing_backup'
    when (h->>'overdue_jobs')::bigint>0 or (h->>'overdue_cleanup')::bigint>0 then 'overdue'
    when (h->>'restoring')::bigint>=10 then 'restore_backlog'
    when (h->>'database_bytes')::bigint>=400000000 or (h->>'storage_bytes')::bigint>=800000000
      or (h->>'cold_payload_estimate_bytes')::bigint>=350000000 then 'capacity'
  end from public.quiz_archive_health() h;
$$;
revoke execute on function private_security.start_archive_batch(text,integer,boolean),
  private_security.archive_warning() from public,anon,authenticated,service_role;

create or replace function public.claim_quiz_archive(p_owner uuid default null, p_archive boolean default false)
returns jsonb language plpgsql security definer set search_path='' as $$
declare item private_security.lifecycle%rowtype; u uuid; doc jsonb;
  batch private_security.archive_batch%rowtype; problem text;
begin
  -- Restores never consume slots and remain available when stopped or off.
  select * into item from private_security.lifecycle l
   where state='restoring' and retry_at<=now() and (p_owner is null or l.user_id=p_owner)
   order by retry_at,last_active_at limit 1 for update skip locked;
  if not found then
    if p_owner is not null then return null; end if;
    select * into batch from private_security.archive_batch where singleton for update;
    if not found then return null; end if;
    if batch.flight is not null then
      select * into item from private_security.lifecycle where generation=batch.flight
        and state='archiving' for update;
      if found and item.retry_at>clock_timestamp() then return null; end if;
      problem:=case when found then 'timeout' else 'cancelled' end;
      update private_security.lifecycle set state='active',generation=null
        where generation=batch.flight and state='archiving';
      update private_security.archive_batch set stopped=problem,flight=null where singleton;
      return null;
    end if;
    if batch.stopped is not null then return null; end if;
    problem:=case
      when batch.claimed>=batch.max_jobs then 'limit'
      when batch.started_at+interval '30 minutes'<=clock_timestamp() then 'expired'
      when p_archive is not true then 'off'
      else private_security.archive_warning() end;
    if problem is not null then
      update private_security.archive_batch set stopped=problem where singleton;
      return null;
    end if;
    select * into item from private_security.lifecycle l
      where state='active' and retry_at<=now()
        and last_active_at<=now()-interval '2160 hours'
        and not exists(select from auth.users a where a.id=l.user_id and a.last_sign_in_at>now()-interval '2160 hours')
        and not exists(select from private_security.banks b where b.user_id=l.user_id and not ready)
        and (exists(select from public.user_progress p where p.user_id=l.user_id)
          or exists(select from public.user_question_reports r where r.user_id=l.user_id)
          or exists(select from private_security.latest_quiz_results r where r.user_id=l.user_id)
          or exists(select from private_security.quiz_sessions r where r.user_id=l.user_id)
          or exists(select from private_security.banks b where b.user_id=l.user_id))
      order by case when batch.largest_first then
        (select count(*) from public.user_question_reports r where r.user_id=l.user_id) end desc,
        l.last_active_at,l.user_id limit 1 for update skip locked;
    if not found then
      update private_security.archive_batch set stopped='empty' where singleton;
      return null;
    end if;
  end if;
  u:=item.user_id;
  if item.state<>'restoring' then
    item.generation:=gen_random_uuid();
    item.state:='archiving';
    update private_security.archive_batch set flight=item.generation,claimed=claimed+1 where singleton;
    doc:=jsonb_build_object('v',1,'owner',u,
      'progress',(select to_jsonb(p) from public.user_progress p where user_id=u),
      'reports',(select jsonb_agg(r) from public.user_question_reports r where user_id=u),
      'results',(select jsonb_agg(r) from private_security.latest_quiz_results r where user_id=u),
      'sessions',(select jsonb_agg(s) from private_security.quiz_sessions s where user_id=u),
      'receipts',(select jsonb_agg(r) from private_security.progress_receipts r where user_id=u),
      'banks',coalesce((select jsonb_agg(b order by b.id) from private_security.banks b where user_id=u),'[]'));
  end if;
  update private_security.lifecycle set state=item.state,generation=item.generation,
    lease=gen_random_uuid(),retry_at=now()+interval '5 minutes'
    where user_id=u returning * into item;
  return jsonb_build_object('owner',u,'state',item.state,'id',item.generation,'lease',item.lease,
    'info',item.cold_info,'doc',doc);
end;
$$;

-- Keep the existing transactional restore/cutover implementation behind the guard.
alter function public.finish_quiz_archive(uuid,uuid,uuid,text,jsonb) set schema private_security;
revoke execute on function private_security.finish_quiz_archive(uuid,uuid,uuid,text,jsonb)
  from public,anon,authenticated,service_role;

create function public.finish_quiz_archive(p_owner uuid,p_id uuid,p_lease uuid,p_action text,p_data jsonb default '{}')
returns boolean language plpgsql security definer set search_path='' as $$
declare batch private_security.archive_batch%rowtype; item private_security.lifecycle%rowtype;
  problem text; ok boolean;
begin
  select * into batch from private_security.archive_batch where singleton for update;
  select * into item from private_security.lifecycle where user_id=p_owner
    and generation=p_id and lease=p_lease for update;
  if not found then return false; end if;
  if item.state='restoring' then
    ok:=private_security.finish_quiz_archive(p_owner,p_id,p_lease,p_action,p_data);
    if ok and p_action='retry' then
      update private_security.archive_batch set stopped='restore_failed' where singleton and stopped is null;
    end if;
    return ok;
  end if;
  if item.state<>'archiving' or batch.flight is distinct from p_id then return false; end if;
  problem:=case
    when batch.stopped is not null then batch.stopped
    when item.retry_at<=clock_timestamp() then 'timeout'
    when batch.started_at+interval '30 minutes'<=clock_timestamp() then 'expired'
    when p_action='retry' then 'copy_failed'
    when p_action is distinct from (case batch.mode when 'active' then 'archive' else 'verify' end)
      then 'mode_mismatch'
    else private_security.archive_warning() end;
  if problem is null then
    ok:=private_security.finish_quiz_archive(p_owner,p_id,p_lease,p_action,p_data);
    if ok then
      update private_security.archive_batch set completed=completed+1,flight=null,
        stopped=case when claimed>=max_jobs then 'limit' end where singleton;
      return true;
    end if;
    problem:='cancelled';
  end if;
  -- Retiring a generation queues its partial copies without touching hot rows.
  update private_security.lifecycle set state='active',generation=null
    where user_id=p_owner and generation=p_id and state='archiving';
  update private_security.archive_batch set flight=null,stopped=problem where singleton;
  return p_action is not distinct from 'retry';
end;
$$;
revoke execute on function public.finish_quiz_archive(uuid,uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.finish_quiz_archive(uuid,uuid,uuid,text,jsonb) to service_role;
notify pgrst,'reload schema';
