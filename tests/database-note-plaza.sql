begin;
insert into auth.users (id,email)
select ('00000000-0000-4000-8000-0000000000d' || i)::uuid, 'reader' || i || '@example.test'
from generate_series(1,5) as i;
set local role authenticated;
do $$
declare
  note uuid;
  first_page jsonb;
  second_page jsonb;
  uid text := '00000000-0000-4000-8000-0000000000d';
  q text := '导论-单选-01';
begin
  if has_function_privilege('anon','public.browse_public_notes(text,text,text,text,integer)','EXECUTE')
     or has_function_privilege('anon','public.set_note_bookmark(uuid,boolean)','EXECUTE')
     or has_table_privilege('authenticated','private_security.note_bookmarks','SELECT') then
    raise exception 'unexpected permissions';
  end if;
  for i in 1..5 loop
    perform set_config('request.jwt.claims', jsonb_build_object('sub',uid||i,'role','authenticated')::text,true);
    note := public.upsert_public_note(q,'测试解析 '||i||case when i=5 then ' 100%_ABC' else '' end);
  end loop;
  perform set_config('request.jwt.claims', jsonb_build_object('sub',uid||1,'role','authenticated')::text,true);
  perform public.toggle_public_note_like(note);
  perform public.set_note_bookmark(note,true);
  perform public.set_note_bookmark(note,true);
  first_page := public.browse_public_notes(q,'测试解析','popular','question',1);
  second_page := public.browse_public_notes(q,'测试解析','popular','question',2);
  if first_page->>'total' <> '5' or jsonb_array_length(first_page->'items') <> 3
     or jsonb_array_length(second_page->'items') <> 2
     or exists (select 1 from jsonb_array_elements(first_page->'items') a,
       jsonb_array_elements(second_page->'items') b where a->>'id' = b->>'id')
     or first_page#>>'{items,0,id}' <> note::text
     or first_page#>>'{items,0,is_liked_by_me}' <> 'true'
     or first_page#>>'{items,0,is_saved}' <> 'true'
     or (first_page#>'{items,0}') ?| array['email','user_email','user_id','saved_at']
     then raise exception 'page mismatch % %',first_page,second_page; end if;
  if public.browse_public_notes(q,'','latest','mine',1)->>'total' <> '1'
     or public.browse_public_notes(q,'%_abc','latest','question',1)->>'total' <> '1'
     or public.browse_public_notes(null,'','latest','saved',1)->>'total' <> '1'
     then raise exception 'filter mismatch'; end if;
  begin
    perform public.browse_public_notes(q,'','latest','question',0);
    raise exception 'invalid page accepted';
  exception when invalid_parameter_value then null; end;
  perform set_config('request.jwt.claims', jsonb_build_object('sub',uid||5,'role','authenticated')::text,true);
  perform public.set_note_bookmark(note,false);
  if public.browse_public_notes(null,'','latest','saved',1)->>'total' <> '0'
     then raise exception 'cross-account read'; end if;
  perform set_config('request.jwt.claims', jsonb_build_object('sub',uid||1,'role','authenticated')::text,true);
  if public.browse_public_notes(null,'','latest','saved',1)->>'total' <> '1'
     then raise exception 'cross-account write'; end if;
  perform public.set_note_bookmark(note,false);
  if public.browse_public_notes(null,'','latest','saved',1)->>'total' <> '0'
     then raise exception 'bookmark removal failed'; end if;
  perform public.set_note_bookmark(note,true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub',uid||5,'role','authenticated')::text,true);
  perform public.withdraw_public_note(note);
  perform set_config('request.jwt.claims', jsonb_build_object('sub',uid||1,'role','authenticated')::text,true);
  if public.browse_public_notes(null,'','latest','saved',1)->>'total' <> '0'
     then raise exception 'withdrawn note still visible'; end if;
end;
$$;
rollback;
