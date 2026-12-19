-- One unfinished practice per account and subject. Finishing clears the payload
-- but keeps the revision so an offline device cannot silently revive the round.
create table private_security.quiz_sessions (
  user_id uuid not null references auth.users(id) on delete cascade,
  subject text not null check (subject in ('maogai', 'mayuan')),
  revision bigint not null default 0,
  last_change uuid,
  snapshot jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, subject)
);
alter table private_security.quiz_sessions enable row level security;
revoke all on private_security.quiz_sessions from public, anon, authenticated;

-- Only question IDs, progress and submitted options are allowed in a snapshot.
-- In particular no free-form answers, drafts, notes, or entire question objects.
create function private_security.check_quiz_snapshot(s jsonb, subject text)
returns void language plpgsql set search_path = ''
as $$
declare
  ids jsonb := s->'ids';
  answers jsonb := s->'answers';
  entry record;
begin
  if jsonb_typeof(s) <> 'object' or octet_length(s::text) > 262144
    or not (s ?& array['v','id','bank','ids','index','mode','memorize','answers'])
    or s - array['v','id','bank','ids','index','mode','memorize','answers'] <> '{}'
    or s->'v' <> '1' or coalesce(s->>'id','') !~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
    or jsonb_typeof(s->'bank') <> 'string' or s->>'bank' !~ '^[a-zA-Z0-9+/]{64}$'
    or coalesce(s->>'mode','') not in ('sequence','random')
    or jsonb_typeof(s->'memorize') <> 'boolean'
    or jsonb_typeof(ids) <> 'array' or jsonb_typeof(answers) <> 'object'
    or jsonb_typeof(s->'index') <> 'number' or s->>'index' !~ '^[0-9]{1,4}$'
  then raise exception 'Invalid quiz snapshot' using errcode = '22023'; end if;

  if jsonb_array_length(ids) not between 1 and 1000
    or (s->>'index')::int >= jsonb_array_length(ids)
    or (select count(distinct id)
        from jsonb_array_elements_text(ids) as items(id)
        join private_security.valid_questions q on q.question_id = id
        where (id like 'mayuan-%') = (subject = 'mayuan')) <> jsonb_array_length(ids)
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

create function private_security.sync_quiz_session_core(
  p_owner uuid, p_subject text, p_expected bigint, p_change uuid, p_snapshot jsonb
) returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  caller uuid := private_security.require_current_user();
  saved private_security.quiz_sessions%rowtype;
  accepted boolean := false;
begin
  if caller is distinct from p_owner then
    raise exception 'Account changed' using errcode = '42501';
  end if;
  if p_subject is null or p_subject not in ('maogai','mayuan')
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

create function public.sync_quiz_session(
  p_owner uuid, p_subject text, p_expected bigint default null,
  p_change uuid default null, p_snapshot jsonb default null
) returns jsonb language sql security invoker set search_path = ''
as $$
  select private_security.sync_quiz_session_core(p_owner,p_subject,p_expected,p_change,p_snapshot);
$$;

revoke execute on function private_security.check_quiz_snapshot(jsonb,text),
  private_security.sync_quiz_session_core(uuid,text,bigint,uuid,jsonb),
  public.sync_quiz_session(uuid,text,bigint,uuid,jsonb) from public, anon, authenticated;
grant execute on function private_security.sync_quiz_session_core(uuid,text,bigint,uuid,jsonb),
  public.sync_quiz_session(uuid,text,bigint,uuid,jsonb) to authenticated;
notify pgrst, 'reload schema';
