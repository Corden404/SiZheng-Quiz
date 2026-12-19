begin;
insert into auth.users(id,email) values ('00000000-0000-4000-8000-0000000000a1','result@example.test');
set local role authenticated;
do $$
declare
  a uuid := '00000000-0000-4000-8000-0000000000a1';
  r jsonb;
begin
  perform set_config('request.jwt.claims',jsonb_build_object('sub',a)::text,true);
  if has_function_privilege('anon','public.sync_quiz_results(uuid,jsonb,boolean)','execute')
     or has_table_privilege('authenticated','private_security.latest_quiz_results','select,insert,update,delete')
  then raise exception 'Unexpected access'; end if;
  perform public.sync_quiz_results(a,'{"导论-单选-01":[10,false],"导论-单选-02":[20,true]}',false);
  perform public.sync_quiz_results(a,'{"导论-单选-01":[30,true]}',false);
  r := public.sync_quiz_results(a,'{"导论-单选-01":[15,false]}',false);
  if r <> '{"导论-单选-01":[30,true]}'::jsonb or
     not public.sync_quiz_results(a,'{}',true) ? '导论-单选-02'
  then raise exception 'Stale or duplicate grade'; end if;
  begin
    perform public.sync_quiz_results(gen_random_uuid(),'{}',true);
    raise exception 'Wrong owner';
  exception when insufficient_privilege then null; end;
  begin
    perform public.sync_quiz_results(a,'{"unknown":[15,false]}',false);
    raise exception 'Wrong id';
  exception when sqlstate '22023' then null; end;
end;
$$;
rollback;
