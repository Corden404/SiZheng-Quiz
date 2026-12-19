-- Bookmarks refer to the published version only. A withdrawal removes every reference.
create table private_security.note_bookmarks (
  user_id uuid not null references auth.users(id) on delete cascade,
  note_id uuid not null references public.public_notes(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, note_id)
);
alter table private_security.note_bookmarks enable row level security;
revoke all on private_security.note_bookmarks from public, anon, authenticated;
create index note_bookmarks_note_idx on private_security.note_bookmarks (note_id);
create index if not exists public_notes_question_idx on public.public_notes (question_id);

create or replace function private_security.browse_public_notes_core(
  p_question_id text, p_search text, p_sort text, p_scope text, p_page integer
) returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  caller uuid := private_security.require_current_user();
  term text := lower(trim(coalesce(p_search, '')));
  result jsonb;
begin
  if p_sort is null or p_sort not in ('popular','latest')
     or p_scope is null or p_scope not in ('question','mine','saved')
     or p_page is null or p_page < 1 or length(term) > 100
     or (p_scope <> 'saved' and not exists (
       select 1 from private_security.valid_questions where question_id = p_question_id
     )) then
    raise exception 'Invalid note filters' using errcode = '22023';
  end if;

  with matches as (
    select n.id, n.question_id, profile.display_name, n.content, n.created_at,
      (select count(*)::integer from public.note_likes l where l.note_id = n.id) as likes,
      n.user_id = caller as is_mine,
      exists(select 1 from public.note_likes l where l.note_id = n.id and l.user_id = caller) as is_liked_by_me,
      b.note_id is not null as is_saved, b.created_at as saved_at
    from public.public_notes n
    join private_security.profiles profile on profile.user_id = n.user_id
    left join private_security.note_bookmarks b on b.note_id = n.id and b.user_id = caller
    where case when p_scope = 'saved' then b.note_id is not null
               else n.question_id = p_question_id and (p_scope <> 'mine' or n.user_id = caller) end
      and strpos(lower(n.content), term) > 0
  ), page as (
    select *, row_number() over (
      order by case when p_sort = 'popular' then likes end desc,
               case when p_scope = 'saved' then saved_at end desc, created_at desc, id
    ) as position
    from matches
    order by position
    limit 3 offset (p_page::bigint - 1) * 3
  )
  select jsonb_build_object(
    'total', (select count(*) from matches),
    'items', coalesce((select jsonb_agg(to_jsonb(p) - 'position' - 'saved_at' order by p.position) from page p), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

create or replace function private_security.set_note_bookmark_core(p_note_id uuid, p_saved boolean)
returns boolean language plpgsql security definer set search_path = ''
as $$
declare
  caller uuid := private_security.require_current_user();
begin
  if p_saved is null or p_note_id is null then
    raise exception 'Invalid bookmark' using errcode = '22023';
  end if;
  if p_saved then
    insert into private_security.note_bookmarks (user_id, note_id)
    values (caller, p_note_id) on conflict do nothing;
  else
    delete from private_security.note_bookmarks where user_id = caller and note_id = p_note_id;
  end if;
  return p_saved;
end;
$$;

create or replace function public.browse_public_notes(
  p_question_id text, p_search text, p_sort text, p_scope text, p_page integer
) returns jsonb language sql stable security invoker set search_path = ''
as $$
  select private_security.browse_public_notes_core(p_question_id, p_search, p_sort, p_scope, p_page);
$$;

create or replace function public.set_note_bookmark(p_note_id uuid, p_saved boolean)
returns boolean language sql security invoker set search_path = ''
as $$
  select private_security.set_note_bookmark_core(p_note_id, p_saved);
$$;

revoke execute on function private_security.browse_public_notes_core(text,text,text,text,integer),
  private_security.set_note_bookmark_core(uuid,boolean), public.browse_public_notes(text,text,text,text,integer),
  public.set_note_bookmark(uuid,boolean) from public, anon;
grant execute on function private_security.browse_public_notes_core(text,text,text,text,integer),
  private_security.set_note_bookmark_core(uuid,boolean), public.browse_public_notes(text,text,text,text,integer),
  public.set_note_bookmark(uuid,boolean) to authenticated;
notify pgrst, 'reload schema';
