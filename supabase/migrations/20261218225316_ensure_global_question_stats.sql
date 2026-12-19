-- The original aggregate and RPCs were provisioned outside of migrations.
-- Keep the deployed signatures and accumulated counts.
create table if not exists public.global_question_stats (
  question_id text primary key,
  total_attempts integer not null default 0,
  error_attempts integer not null default 0,
  updated_at timestamptz default now()
);
alter table public.global_question_stats enable row level security;
revoke all on public.global_question_stats, public.user_question_reports
  from public, anon, authenticated;

create or replace function private_security.report_question_attempt_core(
  p_question_id text, p_is_correct boolean
) returns void language plpgsql security definer set search_path = ''
as $function$
declare
  v_user uuid := private_security.require_current_user();
begin
  if p_is_correct is null or not exists (
    select 1 from private_security.valid_questions where question_id = p_question_id
  ) then
    raise exception 'Invalid question or result.' using errcode = '22023';
  end if;

  insert into public.user_question_reports (user_id, question_id)
    values (v_user, p_question_id) on conflict (user_id, question_id) do nothing;
  if not found then return; end if;

  insert into public.global_question_stats as stats (question_id, total_attempts, error_attempts, updated_at)
    values (p_question_id, 1, case when p_is_correct then 0 else 1 end, now())
    on conflict (question_id) do update
    set total_attempts = stats.total_attempts + 1,
        error_attempts = stats.error_attempts + excluded.error_attempts,
        updated_at = now();
end
$function$;

create or replace function public.report_question_attempt(p_question_id text, p_is_correct boolean)
returns void language sql security invoker set search_path = ''
as $function$
  select private_security.report_question_attempt_core(p_question_id, p_is_correct);
$function$;

create or replace function private_security.high_error_questions_core(
  p_min_attempts integer, p_limit integer, p_min_error_rate numeric
) returns table (question_id text, total_attempts integer, error_attempts integer, error_rate numeric)
language sql stable security definer set search_path = ''
as $function$
  select s.question_id, s.total_attempts, s.error_attempts,
         round(s.error_attempts::numeric * 100 / nullif(s.total_attempts, 0), 2) as error_rate
  from public.global_question_stats s
  join private_security.valid_questions q on q.question_id = s.question_id
  where s.total_attempts >= greatest(1, coalesce(p_min_attempts, 10))
    and s.error_attempts >= s.total_attempts * coalesce(p_min_error_rate, 0.20)
  order by error_rate desc, s.total_attempts desc, s.question_id
  limit greatest(0, coalesce(p_limit, 50));
$function$;

-- Bind the core function at creation so anon needs no private schema usage.
create or replace function public.get_high_error_questions(
  p_min_attempts integer default 10, p_limit integer default 50, p_min_error_rate numeric default 0.20
) returns table (question_id text, total_attempts integer, error_attempts integer, error_rate numeric)
language sql stable security invoker set search_path = ''
begin atomic
  select * from private_security.high_error_questions_core(p_min_attempts, p_limit, p_min_error_rate);
end;

revoke execute on function private_security.report_question_attempt_core(text, boolean),
  public.report_question_attempt(text, boolean), private_security.high_error_questions_core(integer, integer, numeric),
  public.get_high_error_questions(integer, integer, numeric) from public, anon, authenticated;
grant execute on function private_security.report_question_attempt_core(text, boolean),
  public.report_question_attempt(text, boolean) to authenticated;
grant execute on function private_security.high_error_questions_core(integer, integer, numeric),
  public.get_high_error_questions(integer, integer, numeric) to anon, authenticated;

notify pgrst, 'reload schema';
