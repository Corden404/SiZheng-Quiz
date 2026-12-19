begin;
insert into auth.users (id,email) values
 ('00000000-0000-4000-8000-0000000000a1','a@example.test'),
 ('00000000-0000-4000-8000-0000000000b2','b@example.test');

set local role authenticated;
do $$
declare
  a uuid := '00000000-0000-4000-8000-0000000000a1';
  b uuid := '00000000-0000-4000-8000-0000000000b2';
  change uuid := gen_random_uuid();
  s jsonb := jsonb_build_object('v',1,'id',gen_random_uuid(),'bank',repeat('a',64),
    'ids',array['导论-单选-02','导论-单选-01'],'index',1,'mode','random','memorize',false,
    'answers','{"导论-单选-02":["correct","B"]}'::jsonb);
  response jsonb;
  bad jsonb;
begin
  perform set_config('request.jwt.claims',jsonb_build_object('sub',a)::text,true);
  if has_function_privilege('anon','public.sync_quiz_session(uuid,text,bigint,uuid,jsonb)','execute')
    or has_table_privilege('authenticated','private_security.quiz_sessions','select,insert,update,delete')
  then raise exception 'Session grants are too broad'; end if;

  begin
    perform public.sync_quiz_session(b,'maogai');
    raise exception 'Wrong owner read allowed';
  exception when insufficient_privilege then null; end;

  foreach bad in array array[
    s || '{"draft":"private"}', s || '{"index":2}', s || '{"ids":["导论-单选-02","导论-单选-02"]}',
    s || '{"ids":["mayuan-导论-单选-01","导论-单选-02"]}', s || '{"answers":{"other":["wrong"]}}',
    s || '{"answers":{"导论-单选-01":["correct","free text"]}}', s || '{"answers":{"导论-单选-01":["viewed"]}}'
  ] loop
    begin
      perform public.sync_quiz_session(a,'maogai',0,gen_random_uuid(),bad);
      raise exception 'Malformed record accepted';
    exception when sqlstate '22023' then null; end;
  end loop;

  response := public.sync_quiz_session(a,'maogai',0,change,s);
  if response->>'accepted' <> 'true' or response->>'revision' <> '1'
    or public.sync_quiz_session(a,'maogai',0,change,s)->>'revision' <> '1'
    or public.sync_quiz_session(a,'maogai')->'snapshot' is distinct from s
    or public.sync_quiz_session(a,'mayuan')->>'snapshot' is not null
  then raise exception 'Session write/read, retry, or subject isolation failed'; end if;

  response := public.sync_quiz_session(a,'maogai',0,gen_random_uuid(),null);
  if response->>'accepted' <> 'false' or response->'snapshot' is distinct from s
  then raise exception 'Stale completion erased newer work'; end if;
  perform public.sync_quiz_session(a,'maogai',1,gen_random_uuid(),null);
  response := public.sync_quiz_session(a,'maogai',1,gen_random_uuid(),s);
  if response->>'accepted' <> 'false' or response->>'snapshot' is not null or response->>'revision' <> '2'
  then raise exception 'Offline client resurrected a completed round'; end if;
  perform set_config('request.jwt.claims',jsonb_build_object('sub',b)::text,true);
  if public.sync_quiz_session(b,'maogai')->>'revision' <> '0'
  then raise exception 'Account isolation failed'; end if;
end;
$$;
reset role;
delete from auth.users where id = '00000000-0000-4000-8000-0000000000a1';
do $$ begin
  if exists (select from private_security.quiz_sessions where user_id='00000000-0000-4000-8000-0000000000a1')
  then raise exception 'Deleted account left a saved round'; end if;
end; $$;
rollback;
