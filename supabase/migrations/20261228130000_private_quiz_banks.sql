-- Internal tables have no client policies. All mutations serialize on the owner's lifecycle row.
create table private_security.lifecycle (
  user_id uuid primary key references auth.users on delete cascade,
  last_active_at timestamptz not null default now(),
  state text not null default 'active' check (state in ('active','archiving','archived','restoring','deleting')),
  generation uuid
);
create index lifecycle_due on private_security.lifecycle(state,last_active_at);
create table private_security.banks (
  user_id uuid not null references auth.users on delete cascade,
  id text primary key check (id ~ '^b[0-9a-f]{32}$'),
  title text not null check (length(trim(title)) between 1 and 80),
  bytes int not null check (bytes between 1 and 10000000),
  count int not null check (count between 1 and 2000),
  hash text not null check (hash ~ '^[A-Za-z0-9+/]{64}$'),
  created_at timestamptz not null default now(),
  file_id uuid not null default gen_random_uuid(),
  ready boolean not null default false,
  unique (user_id,hash)
);
create index banks_owner on private_security.banks(user_id);
-- Also handles deferred cleanup after account deletion and failed uploads.
create table private_security.file_cleanup (
  path text primary key, due timestamptz not null default now()
);
alter table private_security.lifecycle enable row level security;
alter table private_security.banks enable row level security;
alter table private_security.file_cleanup enable row level security;
revoke all on private_security.lifecycle,private_security.banks,private_security.file_cleanup from public,anon,authenticated;
-- Fail on a name collision instead of silently adopting a possibly public bucket.
insert into storage.buckets(id,name,public) values('quiz-private','quiz-private',false);

-- Existing permissive policies for other application buckets cannot grant direct access.
create policy quiz_files_server_only on storage.objects as restrictive for all to anon,authenticated
  using (bucket_id not in ('quiz-private','quiz-backup'))
  with check (bucket_id not in ('quiz-private','quiz-backup'));

-- Use server timestamps. Existing accounts without reliable history get a fresh grace period.
insert into private_security.lifecycle(user_id,last_active_at)
select u.id,coalesce(greatest(u.created_at,u.last_sign_in_at,s.t,p.updated_at,q.t,r.t,l.t,b.t,n.t,a.t),now())
from auth.users u
left join (select user_id,max(updated_at) t from auth.sessions group by user_id) s on s.user_id=u.id
left join public.user_progress p on p.user_id=u.id
left join (select user_id,max(updated_at) t from private_security.quiz_sessions group by user_id) q on q.user_id=u.id
left join (select user_id,max(created_at) t from public.user_question_reports group by user_id) r on r.user_id=u.id
left join (select user_id,max(created_at) t from public.note_likes group by user_id) l on l.user_id=u.id
left join (select user_id,max(created_at) t from private_security.note_bookmarks group by user_id) b on b.user_id=u.id
left join (select user_id,max(created_at) t from public.public_notes group by user_id) n on n.user_id=u.id
left join (select user_id,to_timestamp(max(answered_at)/1000.0) t from private_security.latest_quiz_results group by user_id) a on a.user_id=u.id;

create function private_security.enter_account(owner_id uuid, prepare boolean default false)
returns text language plpgsql security definer set search_path='' as $$
declare current_state text;
begin
  insert into private_security.lifecycle(user_id) values(owner_id) on conflict do nothing;
  select state into strict current_state from private_security.lifecycle where user_id=owner_id for update;
  if current_state in ('active','archiving') then
    update private_security.lifecycle set state='active',generation=null,last_active_at=clock_timestamp()
      where user_id=owner_id and (current_state='archiving' or last_active_at < now()-interval '5 minutes');
    return 'active';
  end if;
  if not prepare or current_state='deleting' then
    raise exception 'Account unavailable' using errcode='55000';
  end if;
  update private_security.lifecycle set state='restoring' where user_id=owner_id and state='archived';
  return 'restoring';
end;
$$;

create function private_security.prepare_account()
returns jsonb language plpgsql security definer set search_path='' as $$
declare caller uuid:=private_security.require_current_user(); s text;
begin
  s:=private_security.enter_account(caller,true);
  return jsonb_build_object('owner',caller,'state',s,'banks',coalesce((
    select jsonb_agg(jsonb_build_object('id',id,'title',title,'bytes',bytes,'count',count,'hash',hash)
                     order by created_at,id)
    from private_security.banks where user_id=caller and ready and s='active'
  ),'[]'::jsonb));
end;
$$;
create function public.prepare_account() returns jsonb language sql security invoker set search_path='' as $$
  select private_security.prepare_account();
$$;
revoke execute on function private_security.enter_account(uuid,boolean),private_security.prepare_account(),
  public.prepare_account() from public,anon,authenticated;
grant execute on function private_security.prepare_account(),public.prepare_account() to authenticated;

-- Service-only storage metadata. Never accept the caller ID directly from a browser.
create function public.manage_private_bank(p_owner uuid,p_action text,p_id text,p_meta jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare book private_security.banks%rowtype; doc jsonb; field text; qids text[];
begin
  perform private_security.enter_account(p_owner);
  if p_action='reserve' then
    -- Enforce an upload high-water mark on the free plan. Keep room for
    -- restoring an existing user's bank while its sealed copy is retained.
    perform pg_advisory_xact_lock(524902923);
    if (select coalesce(sum((metadata->>'size')::bigint),0) from storage.objects)
       + (select coalesce(sum(bytes),0) from private_security.banks where not ready)
       + (p_meta->>'bytes')::int > 900000000 then
      raise exception 'Site storage busy';
    end if;
    if (select count(*)>=10 or coalesce(sum(bytes),0)+(p_meta->>'bytes')::int>10000000
        from private_security.banks where user_id=p_owner) then
      raise exception 'Bank quota exceeded';
    end if;
    insert into private_security.banks(user_id,id,title,bytes,count,hash)
      values(p_owner,p_id,p_meta->>'title',(p_meta->>'bytes')::int,(p_meta->>'count')::int,p_meta->>'hash');
    return (select jsonb_build_object('file',file_id) from private_security.banks where id=p_id);
  end if;
  select * into strict book from private_security.banks where user_id=p_owner and id=p_id;
  if p_action='publish' and not book.ready then
    update private_security.banks set ready=true where id=p_id;
  elsif p_action='abort' and not book.ready then
    delete from private_security.banks where id=p_id;
  elsif not book.ready then raise exception 'Pending upload';
  elsif p_action='rename' then
    update private_security.banks set title=p_meta->>'title' where id=p_id;
  elsif p_action='delete' then
    select array_agg(p_id||':'||i) into qids from generate_series(1,book.count) i;
    delete from private_security.latest_quiz_results where user_id=p_owner and question_id=any(qids);
    delete from private_security.quiz_sessions where user_id=p_owner and subject=p_id;
    select progress_data into doc from public.user_progress where user_id=p_owner for update;
    if doc is not null then
      foreach field in array array['notes','tags','error_counts','reported_questions'] loop
        if doc ? field then doc:=jsonb_set(doc,array[field],(doc->field)-qids); end if;
      end loop;
      update public.user_progress set progress_data=doc,revision=revision+1,updated_at=now() where user_id=p_owner;
    end if;
    delete from private_security.banks where id=p_id;
  elsif p_action<>'read' then raise exception 'Unknown bank operation';
  end if;
  return jsonb_build_object('hash',book.hash,'file',book.file_id);
end;
$$;
revoke execute on function public.manage_private_bank(uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.manage_private_bank(uuid,text,text,jsonb) to service_role;

create function private_security.queue_file_delete() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  insert into private_security.file_cleanup(path) values(old.user_id||'/'||old.file_id) on conflict do nothing;
  return old;
end;
$$;
revoke execute on function private_security.queue_file_delete() from public,anon,authenticated;
create trigger queue_file_delete after delete on private_security.banks
  for each row execute function private_security.queue_file_delete();

-- A private bank is immutable. Its dense internal IDs can be verified by range
-- without adding 20,000 records per user to the public question whitelist.
create function private_security.owns_question(owner_id uuid,qid text,subject_id text default null)
returns boolean language sql stable set search_path='' as $$
  select case when qid ~ '^b[0-9a-f]{32}:[1-9][0-9]{0,3}$' then
    exists(select from private_security.banks b where b.user_id=owner_id and b.ready
       and b.id=left(qid,33) and (subject_id is null or b.id=subject_id)
       and substr(qid,35)::int<=b.count)
  else
    (subject_id is null or (subject_id in ('maogai','mayuan') and (qid like 'mayuan-%')=(subject_id='mayuan')))
    and exists(select from private_security.valid_questions where question_id=qid)
  end
$$;
revoke execute on function private_security.owns_question(uuid,text,text) from public,anon,authenticated;
alter table private_security.quiz_sessions drop constraint quiz_sessions_subject_check,
  add constraint quiz_sessions_subject_check check(subject in ('maogai','mayuan') or subject ~ '^b[0-9a-f]{32}$');
alter table private_security.latest_quiz_results drop constraint latest_quiz_results_question_id_fkey;

create or replace function private_security.apply_progress_core(
  p_owner uuid, p_operations jsonb, p_expected bigint
) returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  caller uuid := private_security.require_current_user();
  doc jsonb;
  rev bigint;
  op jsonb;
  qid text;
  kind text;
  field text;
  receipt uuid;
  current_note text;
  conflicts jsonb := '{}';
  changed boolean := false;
  snapshot boolean;
  n bigint;
begin
  perform private_security.enter_account(caller);
  if caller is distinct from p_owner then
    raise exception 'Account changed' using errcode = '42501';
  end if;
  if jsonb_typeof(p_operations) is distinct from 'array' or jsonb_array_length(p_operations) > 64 then
    raise exception 'Invalid operation batch' using errcode = '22023';
  end if;

  if p_operations <> '[]'::jsonb then
    insert into public.user_progress(user_id, progress_data) values(caller, '{}')
      on conflict(user_id) do nothing;
  end if;
  select progress_data, revision into doc, rev from public.user_progress
    where user_id = caller for update;
  if not found then
    return jsonb_build_object('revision', 0, 'missing', true, 'conflicts', conflicts);
  end if;

  -- A stale revision receives a full refresh. In the common case the
  -- response acknowledges the batch without echoing every private note.
  snapshot := p_expected is distinct from rev or p_operations = '[]'::jsonb;
  if jsonb_typeof(doc) is distinct from 'object' then doc := '{}'; end if;
  foreach field in array array['notes','tags','error_counts','reported_questions'] loop
    if jsonb_typeof(doc->field) is distinct from 'object' then
      doc := jsonb_set(doc, array[field], '{}');
    end if;
  end loop;

  for op in select value from jsonb_array_elements(p_operations) loop
    qid := op->>'id';
    kind := op->>'kind';
    receipt := (op->>'op')::uuid;
    if receipt is null or not private_security.owns_question(caller,qid) then raise exception 'Invalid progress operation' using errcode = '22023'; end if;
    if exists (select 1 from private_security.progress_receipts
               where user_id = caller and operation_id = receipt) then
      snapshot := true;
      continue;
    end if;

    if kind = 'error' or kind = 'floor' then
      n := case when doc #>> array['error_counts',qid] ~ '^[0-9]{1,16}$'
                then (doc #>> array['error_counts',qid])::bigint else 0 end;
      if kind = 'error' then
        n := n + 1;
      elsif op->>'value' ~ '^[0-9]{1,16}$' then
        -- Only pre-operation offline caches contain absolute counts.
        n := greatest(n, (op->>'value')::bigint);
        snapshot := true;
      else raise exception 'Invalid count' using errcode = '22023'; end if;
      doc := jsonb_set(doc, array['error_counts',qid], to_jsonb(least(n,9007199254740991)));
    elsif kind = 'tag' and op->>'field' in ('tag_star','tag_key','tag_hard')
          and jsonb_typeof(op->'value') = 'boolean' then
      if jsonb_typeof(doc #> array['tags',qid]) is distinct from 'object' then
        doc := jsonb_set(doc, array['tags',qid], '{}');
      end if;
      doc := jsonb_set(doc, array['tags',qid,op->>'field'], op->'value');
    elsif kind = 'reported' then
      doc := jsonb_set(doc, array['reported_questions',qid], 'true');
    elsif kind = 'note' and jsonb_typeof(op->'value') = 'string'
          and char_length(op->>'value') <= 2000 and jsonb_typeof(op->'base') = 'string' then
      current_note := coalesce(doc #>> array['notes',qid], '');
      if conflicts ? qid or current_note not in (op->>'base',op->>'value') then
        conflicts := jsonb_set(conflicts, array[qid], to_jsonb(current_note));
        continue;
      end if;
      doc := jsonb_set(doc, array['notes',qid], op->'value');
    else
      raise exception 'Invalid progress field' using errcode = '22023';
    end if;

    insert into private_security.progress_receipts values(caller,receipt);
    changed := true;
  end loop;
  if changed then
    rev := rev + 1;
    doc := jsonb_set(doc, '{last_updated}', to_jsonb((extract(epoch from now()) * 1000)::bigint));
    update public.user_progress set progress_data = doc, revision = rev, updated_at = now()
      where user_id = caller;
  end if;

  return jsonb_build_object('revision', rev, 'conflicts', conflicts,
    'progress_data', case when snapshot then doc end);
end;
$$;

create or replace function private_security.sync_quiz_results_core(p_owner uuid, p_updates jsonb, p_refresh boolean)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  caller uuid := private_security.require_current_user();
  item record;
  max_time bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint + 300000;
begin
  perform private_security.enter_account(caller);
  if caller is distinct from p_owner then
    raise exception 'Account changed' using errcode = '42501';
  end if;
  if jsonb_typeof(p_updates) is distinct from 'object' or octet_length(p_updates::text) > 32000
    or (select count(*) from jsonb_object_keys(p_updates)) > 100
  then raise exception 'Invalid results' using errcode = '22023'; end if;

  for item in select * from jsonb_each(p_updates) order by key loop
    if jsonb_typeof(item.value) <> 'array' or jsonb_array_length(item.value) <> 2
       or jsonb_typeof(item.value->0) <> 'number' or item.value->>0 !~ '^[1-9][0-9]{0,15}$'
       or jsonb_typeof(item.value->1) <> 'boolean'
       or not private_security.owns_question(caller,item.key)
    then raise exception 'Invalid result' using errcode = '22023'; end if;
    insert into private_security.latest_quiz_results as r (user_id, question_id, answered_at, correct)
    values (caller, item.key, least(max_time, (item.value->>0)::bigint), (item.value->>1)::boolean)
    on conflict(user_id, question_id) do update
    set answered_at = excluded.answered_at, correct = excluded.correct
    where r.answered_at < excluded.answered_at;
  end loop;
  return coalesce((
    select jsonb_object_agg(question_id, jsonb_build_array(answered_at, correct))
    from private_security.latest_quiz_results where user_id = caller and (p_refresh or p_updates ? question_id)
  ), '{}');
end;
$$;

create or replace function private_security.check_quiz_snapshot(s jsonb, subject text)
returns void language plpgsql set search_path = ''
as $$
declare
  ids jsonb := s->'ids';
  answers jsonb := s->'answers';
  entry record;
begin
  if jsonb_typeof(s) <> 'object' or octet_length(s::text) > 393216
    or not (s ?& array['v','id','bank','ids','index','mode','memorize','answers'])
    or s - array['v','id','bank','ids','index','mode','memorize','answers'] <> '{}'
    or s->'v' <> '1' or coalesce(s->>'id','') !~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
    or jsonb_typeof(s->'bank') <> 'string' or s->>'bank' !~ '^[a-zA-Z0-9+/]{64}$'
    or coalesce(s->>'mode','') not in ('sequence','random')
    or jsonb_typeof(s->'memorize') <> 'boolean'
    or jsonb_typeof(ids) <> 'array' or jsonb_typeof(answers) <> 'object'
    or jsonb_typeof(s->'index') <> 'number' or s->>'index' !~ '^[0-9]{1,4}$'
  then raise exception 'Invalid quiz snapshot' using errcode = '22023'; end if;

  if jsonb_array_length(ids) not between 1 and 2000
    or (s->>'index')::int >= jsonb_array_length(ids)
    or (select count(distinct id)
        from jsonb_array_elements_text(ids) as items(id)
        where private_security.owns_question(auth.uid(),id,subject)) <> jsonb_array_length(ids)
  then raise exception 'Invalid quiz order' using errcode = '22023'; end if;

  for entry in select * from jsonb_each(answers) loop
    if not (ids ? entry.key) or jsonb_typeof(entry.value) <> 'array'
      or jsonb_array_length(entry.value) not between 1 and 7
      or coalesce(entry.value->>0,'') not in ('viewed','pending','correct','wrong')
      or (entry.value->>0 = 'viewed') <> (s->'memorize' = 'true')
      or (entry.value->>0 in ('viewed','pending') and jsonb_array_length(entry.value) <> 1)
      or exists (select from jsonb_array_elements_text(entry.value - 0) as option(value)
                 where value is null or value not in ('A','B','C','D','E','F','正确','错误'))
    then raise exception 'Invalid quiz answer' using errcode = '22023'; end if;
  end loop;
end;
$$;

create or replace function private_security.sync_quiz_session_core(
  p_owner uuid, p_subject text, p_expected bigint, p_change uuid, p_snapshot jsonb
) returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  caller uuid := private_security.require_current_user();
  saved private_security.quiz_sessions%rowtype;
  accepted boolean := false;
begin
  perform private_security.enter_account(caller);
  if caller is distinct from p_owner then
    raise exception 'Account changed' using errcode = '42501';
  end if;
  if p_subject is null or (p_subject not in ('maogai','mayuan') and not exists (
    select from private_security.banks b where b.user_id=caller and b.id=p_subject and b.ready
      and (p_snapshot is null or b.hash=p_snapshot->>'bank')))
    or (p_change is null) <> (p_expected is null) or p_expected < 0
    or (p_change is null and p_snapshot is not null)
  then raise exception 'Invalid quiz request' using errcode = '22023'; end if;

  if p_change is null then
    select * into saved from private_security.quiz_sessions
      where user_id = caller and subject = p_subject;
  else
    if p_snapshot is not null then
      perform private_security.check_quiz_snapshot(p_snapshot, p_subject);
    end if;
    insert into private_security.quiz_sessions (user_id, subject)
      values (caller, p_subject) on conflict do nothing;
    select * into saved from private_security.quiz_sessions
      where user_id = caller and subject = p_subject for update;
    if saved.last_change = p_change then
      -- The last response may have been lost.
      accepted := true;
    elsif saved.revision = p_expected then
      update private_security.quiz_sessions
         set revision = revision + 1, snapshot = p_snapshot,
             last_change = p_change, updated_at = clock_timestamp()
       where user_id = caller and subject = p_subject returning * into saved;
      accepted := true;
    end if;
  end if;
  return jsonb_build_object(
    'revision', coalesce(saved.revision, 0), 'accepted', accepted,
    'updatedAt', (extract(epoch from saved.updated_at) * 1000)::bigint,
    'snapshot', case when not accepted then saved.snapshot end
  );
end;
$$;

create or replace function private_security.report_question_attempt_core(
  p_question_id text, p_is_correct boolean
) returns void language plpgsql security definer set search_path = ''
as $function$
declare
  v_user uuid := private_security.require_current_user();
begin
  perform private_security.enter_account(v_user);
  if p_is_correct is null or not exists (
    select 1 from private_security.valid_questions where question_id = p_question_id
  ) then
    raise exception 'Invalid question or result.' using errcode = '22023';
  end if;

  insert into public.user_question_reports (user_id, question_id)
    values (v_user, p_question_id) on conflict (user_id, question_id) do nothing;
  if not found then return; end if;

  insert into public.global_question_stats as stats (question_id, total_attempts, error_attempts, updated_at)
    values (p_question_id, 1, case when p_is_correct then 0 else 1 end, now())
    on conflict (question_id) do update
    set total_attempts = stats.total_attempts + 1,
        error_attempts = stats.error_attempts + excluded.error_attempts,
        updated_at = now();
end
$function$;
