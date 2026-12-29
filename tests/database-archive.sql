begin;
insert into auth.users(id,email,created_at) values ('12345678-1234-4123-8123-123456789012','archive@example.test',now()-interval '200 days');
select set_config('request.jwt.claims','{"sub":"12345678-1234-4123-8123-123456789012"}',true);
insert into private_security.bank_email_access(user_id,verified_at) values(auth.uid(),now());

do $test$
declare
 u uuid:=auth.uid(); b text:='b'||repeat('3',32); q text:=b||':1';
 job jsonb; cold uuid; token uuid; doc jsonb; newfile uuid:=gen_random_uuid();
 info jsonb:='{"blocks":1,"digest":"test","key":"v1"}'; before_total int;
begin
  if has_function_privilege('authenticated','public.claim_quiz_archive(uuid,boolean)','execute')
     or has_function_privilege('anon','public.finish_quiz_archive(uuid,uuid,uuid,text,jsonb)','execute') then
    raise exception 'Archive endpoint exposed'; end if;
  perform public.manage_private_bank(u,'reserve',b,jsonb_build_object('hash',repeat('a',64),'bytes',100,'title','图文','count',1));
  perform public.manage_private_bank(u,'publish',b);
  perform public.apply_progress_operations(u,jsonb_build_array(jsonb_build_object(
    'id',q,'op',gen_random_uuid(),'kind','note','base','','value','个人笔记')),0);
  perform public.sync_quiz_results(u,jsonb_build_object(q,jsonb_build_array(100,true)),false);
  perform public.sync_quiz_session(u,b,0,gen_random_uuid(),null);
  perform public.report_question_attempt('导论-单选-02',true);
  select total_attempts into before_total from public.global_question_stats where question_id='导论-单选-02';

  update private_security.lifecycle set last_active_at=now()-interval '90 days'+interval '1 second' where user_id=u;
  perform private_security.start_archive_batch('active',1);
  if public.claim_quiz_archive(null,true) is not null then raise exception 'early claim'; end if;
  update private_security.lifecycle set last_active_at=now()-interval '90 days' where user_id=u;
  perform private_security.start_archive_batch('active',1);
  job:=public.claim_quiz_archive(null,true);
  if job->>'state' is distinct from 'archiving' then raise exception 'not claimed'; end if;
  perform public.prepare_account();
  if public.finish_quiz_archive(u,(job->>'id')::uuid,(job->>'lease')::uuid,'archive',info) then
    raise exception 'cancelled generation committed'; end if;
  perform public.claim_quiz_archive(null,true);
  if not exists(select from private_security.archive_batch where stopped='cancelled')
    then raise exception 'return did not stop batch'; end if;
  perform private_security.start_archive_batch('active',2);

  update private_security.lifecycle set last_active_at=now()-interval '91 days' where user_id=u;
  job:=public.claim_quiz_archive(null,true);
  cold:=(job->>'id')::uuid; token:=(job->>'lease')::uuid; doc:=job->'doc';
  if not public.finish_quiz_archive(u,cold,token,'archive',info) then raise exception 'failed cutover'; end if;
  if exists(select from public.user_progress where user_id=u) or exists(select from private_security.banks where user_id=u)
    then raise exception 'hot data still visible'; end if;
  begin perform public.apply_progress_operations(u,'[]',null); raise exception 'stale client wrote to archive';
    exception when sqlstate '55000' then null; end;
  if public.prepare_account()->>'state'<>'restoring' then raise exception 'return not queued'; end if;
  job:=public.claim_quiz_archive(u,false);
  perform public.prepare_account();
  if public.claim_quiz_archive(u,false) is not null then raise exception 'duplicate restore'; end if;
  token:=(job->>'lease')::uuid;
  doc:=jsonb_set(doc,'{banks,0,file_id}',to_jsonb(newfile));
  perform public.quiz_archive_cleanup('stage',array[u||'/'||newfile]);
  if not public.finish_quiz_archive(u,cold,token,'restore',doc) then raise exception 'failed restore'; end if;
  if public.finish_quiz_archive(u,cold,token,'restore',doc) then raise exception 'duplicate finalization'; end if;
  if exists(select from private_security.file_cleanup where path=u||'/'||newfile)
    or not exists(select from private_security.archive_cleanup where generation=cold)
    or not exists(select from private_security.quiz_sessions where user_id=u and subject=b and revision=1)
    or not exists(select from private_security.progress_receipts where user_id=u)
    or not exists(select from private_security.latest_quiz_results where user_id=u and question_id=q)
    or not exists(select from public.user_progress where user_id=u and progress_data#>>array['notes',q]='个人笔记')
  then raise exception 'incomplete restore'; end if;
  perform public.report_question_attempt('导论-单选-02',true);
  if (select total_attempts from public.global_question_stats where question_id='导论-单选-02')<>before_total
    then raise exception 'statistics counted twice'; end if;

  update private_security.lifecycle set last_active_at=now()-interval '91 days' where user_id=u;
  job:=public.claim_quiz_archive(null,true);
  cold:=(job->>'id')::uuid;token:=(job->>'lease')::uuid;
  delete from auth.users where id=u;
  if public.finish_quiz_archive(u,cold,token,'archive',info)
    or not exists(select from private_security.archive_cleanup where generation=cold)
  then raise exception 'deletion did not invalidate old generation'; end if;
end $test$;

-- An incomplete upload must leave source rows intact. A failed restore must
-- keep the existing generation, reject late writers and allow eventual deletion.
do $test$
declare
  u uuid:=auth.uid(); job jsonb; data jsonb; cold uuid; token uuid;
  info jsonb:='{"blocks":1,"digest":"test","key":"v1"}';
begin
  insert into auth.users(id,email) values (u,'retry@example.test');
  perform public.claim_quiz_archive(null,true);
  perform private_security.start_archive_batch('active',2);
  perform public.sync_quiz_session(u,'maogai',0,gen_random_uuid(),null);
  update private_security.lifecycle set last_active_at=now()-interval '91 days' where user_id=u;
  job:=public.claim_quiz_archive(null,true);
  cold:=(job->>'id')::uuid; token:=(job->>'lease')::uuid;
  if not public.finish_quiz_archive(u,cold,token,'retry')
    or public.finish_quiz_archive(u,cold,token,'archive',info)
    or not exists(select from private_security.quiz_sessions where user_id=u)
    or public.claim_quiz_archive(null,true) is not null then
    raise exception 'partial archive improperly committed or retried immediately';
  end if;
  if not exists(select from private_security.archive_batch where stopped='copy_failed' and completed=0)
    then raise exception 'copy failure did not pause'; end if;
  perform private_security.start_archive_batch('active',2);
  job:=public.claim_quiz_archive(null,true);
  if cold=(job->>'id')::uuid or not exists(select from private_security.archive_cleanup where generation=cold)
    then raise exception 'failed generation retained'; end if;
  cold:=(job->>'id')::uuid; data:=job->'doc';
  if not public.finish_quiz_archive(u,cold,(job->>'lease')::uuid,'archive',info)
    then raise exception 'archive retry failed'; end if;
  perform public.prepare_account();
  job:=public.claim_quiz_archive(u,false);
  token:=(job->>'lease')::uuid;
  if not public.finish_quiz_archive(u,cold,token,'retry')
    or public.finish_quiz_archive(u,cold,token,'restore',data)
    or exists(select from private_security.quiz_sessions where user_id=u)
    or public.prepare_account()->>'state'<>'restoring' then
    raise exception 'failed restore exposed a partial session';
  end if;
  if not exists(select from private_security.archive_batch where stopped='restore_failed')
    then raise exception 'restore failure did not pause'; end if;
  update private_security.lifecycle set retry_at=now() where user_id=u;
  job:=public.claim_quiz_archive(u,false);
  if (job->>'id')::uuid is distinct from cold or (job->>'lease')::uuid=token
    then raise exception 'restore lost its source or reused its lease'; end if;
  delete from auth.users where id=u;
  if public.finish_quiz_archive(u,cold,(job->>'lease')::uuid,'restore',data)
    or not exists(select from private_security.archive_cleanup where generation=cold)
    or exists(select from private_security.quiz_sessions where user_id=u)
    then raise exception 'restore resurrected a deleted user'; end if;
end $test$;
rollback;
