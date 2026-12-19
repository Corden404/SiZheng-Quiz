-- Public notes and private progress have separate lifetimes.
create or replace function private_security.withdraw_public_note_core(p_note_id uuid)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  caller uuid := private_security.require_current_user();
begin
  delete from public.public_notes
  where id = p_note_id and user_id = caller;
  return found;
end;
$$;

create or replace function public.withdraw_public_note(p_note_id uuid)
returns boolean
language sql security invoker set search_path = ''
as $$
  select private_security.withdraw_public_note_core(p_note_id);
$$;

revoke execute on function private_security.withdraw_public_note_core(uuid) from public, anon;
revoke execute on function public.withdraw_public_note(uuid) from public, anon;
grant execute on function private_security.withdraw_public_note_core(uuid) to authenticated;
grant execute on function public.withdraw_public_note(uuid) to authenticated;
notify pgrst, 'reload schema';
