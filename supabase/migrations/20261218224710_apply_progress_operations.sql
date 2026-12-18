-- Roll out with the operation-aware client. Older clients retain local edits
-- but cannot overwrite a newer device's progress with a whole-row upsert.
alter table public.user_progress add column if not exists revision bigint not null default 0;
revoke all on public.user_progress from public, anon, authenticated;
grant select on public.user_progress to authenticated;

create table private_security.progress_receipts (
  user_id uuid not null references auth.users(id) on delete cascade,
  operation_id uuid not null,
  primary key (user_id, operation_id)
);
alter table private_security.progress_receipts enable row level security;
revoke all on private_security.progress_receipts from public, anon, authenticated;

create function private_security.apply_progress_core(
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
    if receipt is null or not exists (
      select 1 from private_security.valid_questions where question_id = qid
    ) then raise exception 'Invalid progress operation' using errcode = '22023'; end if;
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

create function public.apply_progress_operations(
  p_owner uuid, p_operations jsonb, p_expected bigint default null
) returns jsonb language sql security invoker set search_path = ''
as $$
  select private_security.apply_progress_core(p_owner, p_operations, p_expected);
$$;

revoke execute on function private_security.apply_progress_core(uuid,jsonb,bigint) from public, anon;
revoke execute on function public.apply_progress_operations(uuid,jsonb,bigint) from public, anon;
grant execute on function private_security.apply_progress_core(uuid,jsonb,bigint) to authenticated;
grant execute on function public.apply_progress_operations(uuid,jsonb,bigint) to authenticated;
notify pgrst, 'reload schema';
