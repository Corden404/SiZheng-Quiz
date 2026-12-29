-- Aggregate metrics only. Called by the scheduled Edge Function, never the browser.
create function public.quiz_archive_health() returns jsonb
language sql stable security definer set search_path='' as $$
  with objects as (
    select bucket_id, coalesce((metadata->>'size')::bigint,0) as bytes from storage.objects
  ), usage as (
    select coalesce(sum(bytes),0) as storage_bytes,
      -- Estimate Base64 payload from sealed backups, including retired copies.
      -- D1 indexes, free pages and failed writes require separate platform monitoring.
      coalesce(sum(4*((bytes+2)/3)) filter(where bucket_id='quiz-backup'),0) as cold_payload_estimate_bytes
    from objects
  )
  select jsonb_build_object(
    'database_bytes',pg_database_size(current_database()),
    'storage_bytes',storage_bytes,
    'cold_payload_estimate_bytes',cold_payload_estimate_bytes,
    'restoring',(select count(*) from private_security.lifecycle where state='restoring'),
    'overdue_jobs',(select count(*) from private_security.lifecycle
      where state in ('restoring','archiving') and retry_at<now()-interval '5 minutes'),
    'overdue_cleanup',(select count(*) from private_security.file_cleanup where due<now()-interval '10 minutes')
      + (select count(*) from private_security.archive_cleanup where due<now()-interval '10 minutes'),
    'missing_backups',(select count(*) from private_security.lifecycle l
      where l.state in ('archived','restoring') and not exists (
        select from storage.objects o where o.bucket_id='quiz-backup' and o.name=l.generation::text))
  ) from usage;
$$;
revoke execute on function public.quiz_archive_health() from public,anon,authenticated;
grant execute on function public.quiz_archive_health() to service_role;
notify pgrst,'reload schema';
