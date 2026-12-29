begin;
insert into storage.objects(bucket_id,name,metadata) values
  ('quiz-backup','synthetic','{"size":101}'),('quiz-private','synthetic','{"size":50}');
insert into private_security.file_cleanup(path,due) values ('synthetic',now()-interval '11 minutes');
do $test$
declare m jsonb:=public.quiz_archive_health();
begin
  if has_function_privilege('anon','public.quiz_archive_health()','execute')
    or has_function_privilege('authenticated','public.quiz_archive_health()','execute')
    or not has_function_privilege('service_role','public.quiz_archive_health()','execute')
    then raise exception 'unexpected monitoring permissions'; end if;
  if not m @> '{"storage_bytes":151,"cold_payload_estimate_bytes":136,"overdue_cleanup":1,"missing_backups":0}'
    or (m->>'database_bytes')::bigint <= 0 then raise exception 'invalid metrics %',m; end if;
end $test$;
rollback;
