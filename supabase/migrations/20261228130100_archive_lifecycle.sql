-- Each lease identifies one writer. A cancellation or account deletion invalidates
-- that writer and schedules exact-generation cleanup without retaining the user.
alter table private_security.lifecycle
  add column lease uuid,
  add column retry_at timestamptz not null default '-infinity',
  add column cold_info jsonb;
create table private_security.archive_cleanup (
  generation uuid primary key,
  due timestamptz not null
);
alter table private_security.archive_cleanup enable row level security;
revoke all on private_security.archive_cleanup from public,anon,authenticated;
-- Fail on a name collision instead of silently adopting a possibly public bucket.
insert into storage.buckets(id,name,public) values('quiz-backup','quiz-backup',false);

create function private_security.retire_archive() returns trigger language plpgsql
security definer set search_path='' as $$
begin
  if old.generation is not null and (tg_op='DELETE' or new.generation is distinct from old.generation) then
    -- Delay past the maximum lifetime of an in-flight storage write.
    insert into private_security.archive_cleanup values(old.generation,now()+interval '10 minutes')
      on conflict do nothing;
  end if;
  if tg_op='DELETE' then return old; end if;
  if (new.state='active' and old.state<>'active') or (new.state='restoring' and old.state='archived') then
    new.lease:=null; new.retry_at:='-infinity';
  end if;
  if new.state='active' then new.cold_info:=null; end if;
  return new;
end;
$$;
revoke execute on function private_security.retire_archive() from public,anon,authenticated;
create trigger retire_archive before update or delete on private_security.lifecycle
 for each row execute function private_security.retire_archive();

-- Record public interactions without making read-only functions volatile.
create function private_security.interaction() returns trigger language plpgsql
security definer set search_path='' as $$
begin
  if auth.uid() is not null and exists(select from auth.users where id=auth.uid()) then
    perform private_security.enter_account(auth.uid());
  end if;
  return null;
end;
$$;
revoke execute on function private_security.interaction() from public,anon,authenticated;
create trigger note_activity after insert or update on public.public_notes for each row execute function private_security.interaction();
create trigger bookmark_activity after insert or delete on private_security.note_bookmarks for each row execute function private_security.interaction();
create trigger like_activity after insert or delete on public.note_likes for each row execute function private_security.interaction();

-- If p_owner is supplied by the authenticated restoration endpoint, it can
-- only claim that user's requested restore. Scheduled runs prioritize returns.
create function public.claim_quiz_archive(p_owner uuid default null, p_archive boolean default false)
returns jsonb language plpgsql security definer set search_path='' as $$
declare item private_security.lifecycle%rowtype; u uuid; doc jsonb;
begin
  select * into item from private_security.lifecycle l
   where state='restoring' and retry_at<=now() and (p_owner is null or l.user_id=p_owner)
   order by retry_at,last_active_at limit 1 for update skip locked;
  if not found then
    if p_owner is not null or not p_archive then return null; end if;
    if (select coalesce(sum((metadata->>'size')::bigint),0) from storage.objects)>940000000
      then return null; end if;
    select * into item from private_security.lifecycle l
      where state in ('active','archiving') and retry_at<=now()
        and last_active_at<=now()-interval '2160 hours'
        and not exists(select from auth.users a where a.id=l.user_id and a.last_sign_in_at>now()-interval '2160 hours')
        and not exists(select from private_security.banks b where b.user_id=l.user_id and not ready)
        and (exists(select from public.user_progress p where p.user_id=l.user_id)
          or exists(select from public.user_question_reports r where r.user_id=l.user_id)
          or exists(select from private_security.latest_quiz_results r where r.user_id=l.user_id)
          or exists(select from private_security.quiz_sessions r where r.user_id=l.user_id)
          or exists(select from private_security.banks b where b.user_id=l.user_id))
      order by last_active_at limit 1 for update skip locked;
    if not found then return null; end if;
  end if;
  u:=item.user_id;
  if item.state<>'restoring' then
    item.generation:=gen_random_uuid();
    item.state:='archiving';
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

create function public.finish_quiz_archive(p_owner uuid,p_id uuid,p_lease uuid,p_action text,p_data jsonb default '{}')
returns boolean language plpgsql security definer set search_path='' as $$
declare item private_security.lifecycle%rowtype; k text;
begin
  select * into item from private_security.lifecycle where user_id=p_owner and generation=p_id and lease=p_lease for update;
  if not found or item.retry_at<now() then return false; end if;
  if p_action='verify' and item.state='archiving' then
    update private_security.lifecycle set state='active',generation=null where user_id=p_owner;
    update private_security.lifecycle set retry_at=now()+interval '1 day' where user_id=p_owner;
    return true;
  end if;
  if p_action='retry' then
    update private_security.lifecycle set lease=null,retry_at=now()+interval '30 seconds' where user_id=p_owner;
    return true;
  end if;
  if item.state='archiving' and p_action='archive' and p_data ?& array['blocks','digest','key'] then
    if item.last_active_at>now()-interval '2160 hours' or exists(
      select from auth.users where id=p_owner and last_sign_in_at>now()-interval '2160 hours'
    ) then
      perform private_security.enter_account(p_owner);
      return false;
    end if;
    -- Only reached after the service verifies BOTH independent storage copies.
    delete from private_security.quiz_sessions where user_id=p_owner;
    delete from private_security.latest_quiz_results where user_id=p_owner;
    delete from private_security.progress_receipts where user_id=p_owner;
    delete from public.user_question_reports where user_id=p_owner;
    delete from public.user_progress where user_id=p_owner;
    delete from private_security.banks where user_id=p_owner;
    update private_security.lifecycle set state='archived',lease=null,cold_info=p_data where user_id=p_owner;
  elsif item.state='restoring' and p_action='restore' and p_data->>'owner'=p_owner::text
    and p_data->>'v'='1' and p_data ?& array['progress','reports','sessions','results','receipts','banks'] then
    foreach k in array array['reports','sessions','receipts','results','banks'] loop
      if exists(select from jsonb_array_elements(nullif(p_data->k,'null')) e where e->>'user_id' is distinct from p_owner::text)
        then raise exception 'Mismatched owner'; end if;
    end loop;
    if p_data->'progress'<>'null' then
      if p_data#>>'{progress,user_id}' is distinct from p_owner::text then raise exception 'Mismatched owner'; end if;
      insert into public.user_progress select * from jsonb_populate_record(null::public.user_progress,p_data->'progress');
    end if;
    insert into private_security.banks select * from jsonb_populate_recordset(null::private_security.banks,p_data->'banks');
    insert into private_security.quiz_sessions select * from jsonb_populate_recordset(null::private_security.quiz_sessions,nullif(p_data->'sessions','null'));
    insert into private_security.latest_quiz_results select * from jsonb_populate_recordset(null::private_security.latest_quiz_results,nullif(p_data->'results','null'));
    insert into private_security.progress_receipts select * from jsonb_populate_recordset(null::private_security.progress_receipts,nullif(p_data->'receipts','null'));
    insert into public.user_question_reports select * from jsonb_populate_recordset(null::public.user_question_reports,nullif(p_data->'reports','null'));
    -- Reports are deduplication markers, never replay attempts into aggregate counters.
    update private_security.lifecycle set state='active',generation=null,last_active_at=now() where user_id=p_owner;
    delete from private_security.file_cleanup where path in
      (select user_id||'/'||file_id from private_security.banks where user_id=p_owner);
  else raise exception 'Invalid archive transition';
  end if;
  return true;
end;
$$;

-- Register temporary files before upload. Uncommitted objects are reclaimed even
-- if an invocation is terminated. Paths and IDs are never reused across restores.
create function public.quiz_archive_cleanup(p_op text, p_values text[] default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  if p_op='stage' then
    insert into private_security.file_cleanup select v,now()+interval '10 minutes' from unnest(p_values) v;
  elsif p_op='files' then
    delete from private_security.file_cleanup where path=any(p_values);
  elsif p_op='archives' then
    delete from private_security.archive_cleanup where generation::text=any(p_values);
  elsif p_op='list' then
    delete from private_security.banks where not ready and created_at<now()-interval '1 hour';
    return jsonb_build_object(
      'files',(select jsonb_agg(path) from (select path from private_security.file_cleanup where due<=now() order by due limit 50) t),
      'archives',(select jsonb_agg(generation) from (select generation from private_security.archive_cleanup where due<=now() order by due limit 5) t));
  else raise exception 'Invalid cleanup operation'; end if;
  return '{}'::jsonb;
end;
$$;
revoke execute on function public.claim_quiz_archive(uuid,boolean),
  public.finish_quiz_archive(uuid,uuid,uuid,text,jsonb),public.quiz_archive_cleanup(text,text[])
  from public,anon,authenticated;
grant execute on function public.claim_quiz_archive(uuid,boolean),
  public.finish_quiz_archive(uuid,uuid,uuid,text,jsonb),public.quiz_archive_cleanup(text,text[]) to service_role;
notify pgrst,'reload schema';
