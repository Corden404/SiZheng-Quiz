-- With Auth auto-confirm enabled, email_confirmed_at alone is not proof of inbox access.
-- Keep this tiny entitlement outside archived learning data. No raw email is duplicated.
create table private_security.bank_email_access (
  user_id uuid primary key references auth.users(id) on delete cascade,
  changed_at timestamptz not null default '-infinity',
  verified_at timestamptz
);
alter table private_security.bank_email_access enable row level security;
revoke all on private_security.bank_email_access from public, anon, authenticated;

-- Run before switching off signup confirmation. Keep prior completed email challenges.
insert into private_security.bank_email_access(user_id, verified_at)
  select id, email_confirmed_at from auth.users
  where email is not null and confirmation_sent_at <= email_confirmed_at;

create function private_security.reset_bank_email() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  insert into private_security.bank_email_access(user_id, changed_at)
    values(new.id,clock_timestamp())
    on conflict(user_id) do update set verified_at=null, changed_at=excluded.changed_at;
  return new;
end;
$$;
revoke execute on function private_security.reset_bank_email() from public, anon, authenticated;
create trigger bank_email_changed after update of email on auth.users
  for each row when (old.email is distinct from new.email)
  execute function private_security.reset_bank_email();

-- Auth signs the top-level AMR claim. Password signup, token refresh alone, URL
-- fragments and editable user_metadata cannot grant access. Phone sign-in is disabled.
create function private_security.bank_email_verified() returns boolean
language plpgsql security definer set search_path='' as $$
declare
  u uuid:=private_security.require_current_user();
  claims jsonb:=auth.jwt();
  proof_time timestamptz;
begin
  if exists(select from private_security.bank_email_access where user_id=u and verified_at is not null)
    then return true; end if;
  if nullif(claims->>'email','') is null or nullif(claims->>'phone','') is not null
    or jsonb_typeof(claims->'amr') is distinct from 'array' then return false; end if;
  select max(to_timestamp((a->>'timestamp')::bigint)) into proof_time
    from jsonb_array_elements(claims->'amr') a
    where a->>'method' in ('magiclink','otp') and a->>'timestamp' ~ '^[0-9]{1,11}$';
  if proof_time is null or proof_time < now()-interval '1 hour' or proof_time>now()+interval '1 minute'
    then return false; end if;
  perform 1 from auth.users where id=u and email=claims->>'email' and nullif(phone,'') is null
    and email_confirmed_at is not null for share;
  if not found then return false; end if;
  insert into private_security.bank_email_access(user_id,verified_at) values(u,now())
    on conflict(user_id) do update set verified_at=excluded.verified_at
    where private_security.bank_email_access.changed_at<proof_time;
  return found;
end;
$$;
revoke execute on function private_security.bank_email_verified() from public,anon,authenticated;
grant execute on function private_security.bank_email_verified() to authenticated;
create or replace function public.prepare_account() returns jsonb
language sql security invoker set search_path='' as $$
  select private_security.prepare_account() ||
    jsonb_build_object('bank_email_verified',private_security.bank_email_verified());
$$;

-- Normal uploads reserve a pending row, then publish it. Check both steps.
-- A verified archive restores already-published rows directly, even after a change of email.
create function private_security.guard_bank_upload() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if (tg_op='INSERT' and not new.ready) or (tg_op='UPDATE' and new.ready and not old.ready) then
    perform 1 from private_security.bank_email_access
      where user_id=new.user_id and verified_at is not null for share;
    if not found then raise exception 'Bank email verification required' using errcode='42501'; end if;
  end if;
  return new;
end;
$$;
revoke execute on function private_security.guard_bank_upload() from public,anon,authenticated;
create trigger guard_bank_upload before insert or update of ready on private_security.banks
  for each row execute function private_security.guard_bank_upload();
notify pgrst,'reload schema';
