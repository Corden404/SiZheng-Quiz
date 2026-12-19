begin;
insert into auth.users (id, email, created_at, updated_at) values
  ('00000000-0000-0000-0000-0000000000a1', 'user-a@example.test', now(), now()),
  ('00000000-0000-0000-0000-0000000000b2', 'user-b@example.test', now(), now());

do $permissions$
begin
  if has_function_privilege('anon', 'public.report_question_attempt(text,boolean)', 'execute')
     or has_table_privilege('authenticated', 'public.global_question_stats', 'insert,update,delete')
     or has_table_privilege('authenticated', 'public.user_question_reports', 'insert,update,delete') then
    raise exception 'Unexpected direct statistics privileges';
  end if;
end
$permissions$;

set local role authenticated;
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000a1"}', true);
select public.report_question_attempt('1-单选-01', false);
select public.report_question_attempt('1-单选-01', true);
do $invalid$
begin
  begin
    perform public.report_question_attempt('invalid', false);
    raise exception 'Invalid question accepted';
  exception when sqlstate '22023' then null;
  end;
end
$invalid$;

select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000b2"}', true);
select public.report_question_attempt('1-单选-01', true);
set local role anon;
do $ranking$
begin
  if not exists (
    select from public.get_high_error_questions(2, 50, 0.5)
    where question_id = '1-单选-01' and total_attempts = 2 and error_attempts = 1 and error_rate = 50
  ) or exists (select from public.get_high_error_questions(2, 50, 0.51))
    or exists (select from public.get_high_error_questions()) then
    raise exception 'Unexpected ranking, threshold or duplicate reports';
  end if;
end
$ranking$;
rollback;
