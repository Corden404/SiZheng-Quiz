-- Run on an isolated database with no pending archive jobs.
begin;
do $test$
declare
  u uuid; j jsonb; n integer;
begin
  if has_function_privilege('service_role','private_security.finish_quiz_archive(uuid,uuid,uuid,text,jsonb)','execute')
    or has_function_privilege('service_role','private_security.start_archive_batch(text,integer,boolean)','execute')
    or has_table_privilege('authenticated','private_security.archive_batch','update')
    then raise exception 'batch guard exposed'; end if;
  for n in 1..11 loop
    u:=gen_random_uuid();
    insert into auth.users(id,email,created_at) values(u,u||'@example.test',now()-interval '190 days');
    insert into private_security.lifecycle(user_id,last_active_at) values(u,now()-interval '91 days')
      on conflict(user_id) do update set last_active_at=excluded.last_active_at;
    insert into public.user_question_reports(user_id,question_id) select u,'sample-'||i from generate_series(1,n) i;
  end loop;
  if public.claim_quiz_archive(null,true) is not null then raise exception 'unarmed'; end if;
  begin
    perform private_security.start_archive_batch('verify',11);
    raise exception 'limit exceeded';
  exception when check_violation then null; end;
  perform private_security.start_archive_batch('verify',10,true);
  for n in reverse 11..2 loop
    j:=public.claim_quiz_archive(null,true);
    if jsonb_array_length(j#>'{doc,reports}') is distinct from n then raise exception 'incorrect order'; end if;
    if public.claim_quiz_archive(null,true) is not null then raise exception 'concurrent claim'; end if;
    if not public.finish_quiz_archive((j->>'owner')::uuid,(j->>'id')::uuid,(j->>'lease')::uuid,'verify')
      then raise exception 'verification failed'; end if;
  end loop;
  if public.claim_quiz_archive(null,true) is not null or not exists(
    select from private_security.archive_batch where claimed=10 and completed=10 and stopped='limit' and flight is null)
    then raise exception 'batch overrun'; end if;
  perform private_security.start_archive_batch('verify',2);
  j:=public.claim_quiz_archive(null,true);
  if j is null or public.finish_quiz_archive((j->>'owner')::uuid,(j->>'id')::uuid,(j->>'lease')::uuid,
      'archive','{"blocks":1,"digest":"bad","key":"v1"}') then raise exception 'verify cutover'; end if;
  if not exists(select from private_security.archive_batch where stopped='mode_mismatch')
    or not exists(select from public.user_question_reports where user_id=(j->>'owner')::uuid)
    then raise exception 'unsafe mode mismatch'; end if;
  perform private_security.start_archive_batch('verify',2);
  j:=public.claim_quiz_archive(null,true);
  update private_security.lifecycle set retry_at=now()-interval '1 second' where generation=(j->>'id')::uuid;
  perform public.claim_quiz_archive(null,false);
  if not exists(select from private_security.archive_batch where stopped='timeout' and flight is null)
    or not exists(select from private_security.archive_cleanup where generation=(j->>'id')::uuid)
    or public.finish_quiz_archive((j->>'owner')::uuid,(j->>'id')::uuid,(j->>'lease')::uuid,'verify')
    then raise exception 'timeout not fenced'; end if;
  perform private_security.start_archive_batch('verify',1);
  update private_security.archive_batch set started_at=now()-interval '31 minutes' where singleton;
  perform public.claim_quiz_archive(null,true);
  if not exists(select from private_security.archive_batch where stopped='expired' and claimed=0)
    then raise exception 'expired'; end if;
  perform private_security.start_archive_batch('active',1);
  j:=public.claim_quiz_archive(null,true);
  update private_security.archive_batch set stopped='manual' where singleton;
  if j is null or public.finish_quiz_archive((j->>'owner')::uuid,(j->>'id')::uuid,(j->>'lease')::uuid,
      'archive','{"blocks":1,"digest":"bad","key":"v1"}') then raise exception 'manual stop ignored'; end if;
  if not exists(select from public.user_question_reports where user_id=(j->>'owner')::uuid)
    then raise exception 'manual stop did not protect hot rows'; end if;
  perform private_security.start_archive_batch('verify',1);
  j:=public.claim_quiz_archive(null,false);
  if j is not null or not exists(
    select from private_security.archive_batch where stopped='off' and claimed=0)
    then raise exception 'off switch ignored'; end if;
  perform private_security.start_archive_batch('verify',1);
  insert into private_security.file_cleanup(path,due) values('batch-test',now()-interval '11 minutes');
  perform public.claim_quiz_archive(null,true);
  if not exists(select from private_security.archive_batch where stopped='overdue' and claimed=0)
    then raise exception 'bad health'; end if;
end $test$;
rollback;
