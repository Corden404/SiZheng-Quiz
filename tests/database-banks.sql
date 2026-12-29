begin;
insert into auth.users(id,email,created_at,updated_at) values
('00000000-0000-0000-0000-000000000001','one@example.test',now(),now()),
('00000000-0000-0000-0000-000000000002','two@example.test',now(),now());
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-000000000001"}',true);
insert into private_security.bank_email_access(user_id,verified_at) values(auth.uid(),now());
select public.manage_private_bank(auth.uid(),'reserve','b'||repeat('1',32),
  jsonb_build_object('hash',repeat('a',64),'bytes',10000000,'title','题库','count',2000));
select public.manage_private_bank(auth.uid(),'publish','b'||repeat('1',32));
do $$
begin
  begin
    perform public.manage_private_bank(auth.uid(),'reserve','b'||repeat('2',32),
      jsonb_build_object('hash',repeat('b',64),'bytes',1,'title','新','count',1));
    raise exception 'quota bypass';
  exception when raise_exception then if sqlerrm <> 'Bank quota exceeded' then raise; end if; end;
end $$;
set local role authenticated;
do $$
declare b text:='b'||repeat('1',32); q text:=b||':2000'; snap jsonb;
begin
  if public.prepare_account()#>>'{banks,0,id}' is distinct from b then raise exception 'missing title'; end if;
  select jsonb_build_object('v',1,'id',gen_random_uuid(),'bank',repeat('a',64),'mode','sequence',
    'memorize',false,'ids',jsonb_agg(b||':'||i),'index',1999,
    'answers',jsonb_object_agg(b||':'||i,'["correct","A","B","C","D","E","F"]'::jsonb))
    into snap from generate_series(1,2000) i;
  perform public.sync_quiz_session(auth.uid(),b,0,gen_random_uuid(),snap);
  perform public.apply_progress_operations(auth.uid(),jsonb_build_array(jsonb_build_object(
    'id',q,'op',gen_random_uuid(),'kind','note','base','','value','private')),0);
  perform public.sync_quiz_results(auth.uid(),jsonb_build_object(q,jsonb_build_array(1,true)),false);
  begin perform public.report_question_attempt(q,true); raise exception 'public stats leak';
  exception when invalid_parameter_value then null; end;
  perform set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-000000000002"}',true);
  if public.prepare_account()->'banks' <> '[]'::jsonb then raise exception 'catalog leak'; end if;
  begin perform public.manage_private_bank(auth.uid(),'read',b);raise exception 'service function exposed';
  exception when insufficient_privilege then null; end;
  begin perform public.sync_quiz_session(auth.uid(),b);raise exception 'session leak';
  exception when invalid_parameter_value then null; end;
  begin perform public.sync_quiz_results(auth.uid(),jsonb_build_object(q,jsonb_build_array(1,true)),false);
    raise exception 'foreign id accepted'; exception when invalid_parameter_value then null; end;
end $$;
reset role;
select public.manage_private_bank('00000000-0000-0000-0000-000000000001','delete','b'||repeat('1',32));
do $$begin
  if exists(select from private_security.quiz_sessions where subject like 'b%')
    or exists(select from private_security.latest_quiz_results where question_id like 'b%:%')
    or exists(select from public.user_progress where progress_data->'notes' ? ('b'||repeat('1',32)||':2000'))
  then raise exception 'orphan records';end if;
end $$;
rollback;
