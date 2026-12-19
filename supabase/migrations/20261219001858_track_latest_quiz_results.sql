create table private_security.latest_quiz_results (
  user_id uuid not null references auth.users(id) on delete cascade,
  question_id text not null references private_security.valid_questions(question_id),
  answered_at bigint not null,
  correct boolean not null,
  primary key(user_id, question_id)
);
alter table private_security.latest_quiz_results enable row level security;
revoke all on private_security.latest_quiz_results from public, anon, authenticated;

create function private_security.sync_quiz_results_core(p_owner uuid, p_updates jsonb, p_refresh boolean)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  caller uuid := private_security.require_current_user();
  item record;
  max_time bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint + 300000;
begin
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
       or not exists (select from private_security.valid_questions where question_id = item.key)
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

create function public.sync_quiz_results(p_owner uuid, p_updates jsonb, p_refresh boolean)
returns jsonb language sql security invoker set search_path = ''
as $$ select private_security.sync_quiz_results_core(p_owner,p_updates,p_refresh); $$;

revoke execute on function private_security.sync_quiz_results_core(uuid,jsonb,boolean),
  public.sync_quiz_results(uuid,jsonb,boolean) from public, anon;
grant execute on function private_security.sync_quiz_results_core(uuid,jsonb,boolean),
  public.sync_quiz_results(uuid,jsonb,boolean) to authenticated;
notify pgrst, 'reload schema';
