begin;
insert into auth.users (id,email) values
('00000000-0000-4000-8000-0000000000a1','a@example.test'),
('00000000-0000-4000-8000-0000000000b2','b@example.test');

set local role authenticated;
do $$
declare
  note uuid;
begin
  perform set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-0000000000a1","role":"authenticated"}',true);
  note := public.upsert_public_note('导论-单选-01','published');
  perform set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-0000000000b2","role":"authenticated"}',true);
  perform public.toggle_public_note_like(note);
  if public.withdraw_public_note(note) then raise exception 'other user removed a publication'; end if;
  perform set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-0000000000a1","role":"authenticated"}',true);
  if not public.withdraw_public_note(note) then raise exception 'author could not withdraw'; end if;
  if exists (select 1 from public.get_public_notes('导论-单选-01') where id=note)
    then raise exception 'withdrawn publication still visible'; end if;
end;
$$;
rollback;
