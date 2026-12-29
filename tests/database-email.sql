begin;
do $test$
declare
  u uuid:=gen_random_uuid(); email text:='new@example.test'; b text:='b'||repeat('5',32);
  meta jsonb:=jsonb_build_object('title','test','count',1,'bytes',500,'hash',repeat('a',64));
  claims jsonb:=jsonb_build_object('sub',u,'email',email,'phone','','user_metadata',
    jsonb_build_object('email_verified',true,'bank_email_verified',true));
  proof jsonb:=jsonb_build_array(jsonb_build_object('method','otp','timestamp',floor(extract(epoch from now()))));
begin
  insert into auth.users(id,email,email_confirmed_at) values(u,email,now());
  if has_table_privilege('authenticated','private_security.bank_email_access','select,insert,update,delete')
    or has_function_privilege('anon','private_security.bank_email_verified()','execute')
    then raise exception 'unprotected entitlement'; end if;
  perform set_config('request.jwt.claims',(claims||'{"amr":[{"method":"password","timestamp":1}]}')::text,true);
  if public.prepare_account()->>'bank_email_verified' is distinct from 'false' then raise exception 'auto-confirm gave access';end if;
  perform public.sync_quiz_session(u,'maogai',0,gen_random_uuid(),null);
  begin
    perform public.manage_private_bank(u,'reserve',b,meta);
    raise exception 'unverified upload allowed';
  exception when insufficient_privilege then
    if sqlerrm<>'Bank email verification required' then raise; end if;
  end;
  perform set_config('request.jwt.claims',(claims||jsonb_build_object('amr',proof,'email','different@example.test'))::text,true);
  if private_security.bank_email_verified() then raise exception 'wrong address'; end if;
  perform set_config('request.jwt.claims',(claims||jsonb_build_object('amr',proof,'phone','1234'))::text,true);
  if private_security.bank_email_verified() then raise exception 'phone OTP'; end if;
  perform set_config('request.jwt.claims',(claims||'{"amr":[{"method":"magiclink","timestamp":1000}]}')::text,true);
  if private_security.bank_email_verified() then raise exception 'old challenge'; end if;
  perform set_config('request.jwt.claims',(claims||jsonb_build_object('amr',proof))::text,true);
  if public.prepare_account()->>'bank_email_verified' is distinct from 'true' then raise exception 'valid OTP ignored';end if;
  perform set_config('request.jwt.claims',claims::text,true);
  if not private_security.bank_email_verified() then raise exception 'lost proof on new session';end if;
  perform public.manage_private_bank(u,'reserve',b,meta);
  update auth.users set email='changed@example.test' where id=u;
  begin
    perform public.manage_private_bank(u,'publish',b);
    raise exception 'address change not enforced at publish';
  exception when insufficient_privilege then null; end;
  perform public.manage_private_bank(u,'abort',b);
  update auth.users set email='new@example.test' where id=u;
  perform set_config('request.jwt.claims',(claims||jsonb_build_object('amr',proof))::text,true);
  if private_security.bank_email_verified() then raise exception 'old email proof replayed';end if;
  delete from auth.users where id=u;
  if exists(select from private_security.bank_email_access where user_id=u) then raise exception 'stale email entitlement';end if;
end $test$;
rollback;
