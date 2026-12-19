begin;
insert into auth.users (id,email) values ('00000000-0000-4000-8000-0000000000a1','a@example.test');
insert into public.user_progress(user_id,progress_data) values
  ('00000000-0000-4000-8000-0000000000a1','{"error_counts":{"导论-单选-01":5}}');

set local role authenticated;
do $$
declare
  owner_id uuid := '00000000-0000-4000-8000-0000000000a1';
  response jsonb;
  first_batch jsonb := '[
    {"op":"00000000-0000-4000-8000-000000000001","kind":"error","id":"导论-单选-01"},
    {"op":"00000000-0000-4000-8000-000000000002","kind":"tag","field":"tag_star","id":"导论-单选-01","value":true}
  ]';
begin
  perform set_config('request.jwt.claims',jsonb_build_object('sub',owner_id,'role','authenticated')::text,true);
  response := public.apply_progress_operations(owner_id,first_batch,0);
  if response->>'revision' <> '1' or response->>'progress_data' is not null then
    raise exception 'expected a compact acknowledgement';
  end if;
  -- Response lost; retry after a different client edited another question.
  response := public.apply_progress_operations(owner_id,'[
    {"op":"00000000-0000-4000-8000-000000000003","kind":"note","base":"","value":"B","id":"导论-单选-02"}
  ]',0);
  if response#>>'{progress_data,tags,导论-单选-01,tag_star}' is distinct from 'true' then
    raise exception 'different device removed star'; end if;
  response := public.apply_progress_operations(owner_id,first_batch,0);
  if response#>>'{progress_data,error_counts,导论-单选-01}' is distinct from '6'
    or response->>'revision' <> '2' then raise exception 'increment was lost or counted twice'; end if;
  response := public.apply_progress_operations(owner_id,'[
    {"op":"00000000-0000-4000-8000-000000000004","kind":"note","base":"","value":"A","id":"导论-单选-02"},
    {"op":"00000000-0000-4000-8000-000000000005","kind":"tag","field":"tag_key","id":"导论-单选-01","value":true}
  ]',0);
  if response#>>'{conflicts,导论-单选-02}' is distinct from 'B'
    or response#>>'{progress_data,notes,导论-单选-02}' is distinct from 'B'
    or response#>>'{progress_data,tags,导论-单选-01,tag_key}' is distinct from 'true'
    or response#>>'{progress_data,tags,导论-单选-01,tag_star}' is distinct from 'true'
    then raise exception 'conflict affected another field'; end if;
  response := public.apply_progress_operations(owner_id,'[
    {"op":"00000000-0000-4000-8000-000000000006","kind":"note","base":"B","value":"A","id":"导论-单选-02"}
  ]');
  if response#>>'{progress_data,notes,导论-单选-02}' is distinct from 'A'
    then raise exception 'explicit resolution failed'; end if;
  begin
    perform public.apply_progress_operations('00000000-0000-4000-8000-0000000000b2',first_batch);
    raise exception 'wrong owner was allowed';
  exception when insufficient_privilege then null; end;
  if has_table_privilege('authenticated','public.user_progress','insert,update,delete')
    or has_function_privilege('anon','public.apply_progress_operations(uuid,jsonb,bigint)','execute')
    then raise exception 'old mutation path still open'; end if;
end;
$$;
rollback;
