\set ON_ERROR_STOP on
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
create schema extensions;
create extension pgcrypto with schema extensions;
create schema mafia;
create schema vault;
-- Stub only the Vault engine: values generated here are isolated synthetic credentials.
create table vault.decrypted_secrets(id uuid default gen_random_uuid(),name text,decrypted_secret text);
create function vault.create_secret(new_secret text,new_name text,description text) returns uuid
language sql as $$ insert into vault.decrypted_secrets(name,decrypted_secret) values(new_name,new_secret) returning id $$;
grant usage on schema mafia,extensions,vault to service_role;
grant usage on schema mafia to anon,authenticated;
grant select on vault.decrypted_secrets to service_role;
alter default privileges in schema mafia grant execute on functions to anon,authenticated,service_role;
\ir ../../supabase/migrations/20270102121000_gomdori_vault_cron_gate.sql
do $$ begin
  if (select count(*) from vault.decrypted_secrets where name='phase_advance_cron_secret' and decrypted_secret ~ '^[a-f0-9]{64}$')<>1 then raise exception 'provision failed'; end if;
  if has_function_privilege('anon','mafia.verify_phase_advance_cron_digest(text)','EXECUTE') or has_function_privilege('authenticated','mafia.verify_phase_advance_cron_digest(text)','EXECUTE') or not has_function_privilege('service_role','mafia.verify_phase_advance_cron_digest(text)','EXECUTE') then raise exception 'ACL failed'; end if;
end $$;
create temp table original as select id,extensions.digest(decrypted_secret,'sha256') as digest from vault.decrypted_secrets;
\ir ../../supabase/migrations/20270102121000_gomdori_vault_cron_gate.sql
do $$ begin
  if (select count(*) from vault.decrypted_secrets)<>1 or not exists (select 1 from original o join vault.decrypted_secrets v using(id) where o.digest=extensions.digest(v.decrypted_secret,'sha256')) then raise exception 'not idempotent'; end if;
end $$;
set role service_role;
do $$
declare d text;
begin
  select encode(extensions.digest(decrypted_secret,'sha256'),'hex') into d from vault.decrypted_secrets where name='phase_advance_cron_secret';
  if mafia.verify_phase_advance_cron_digest(d) is distinct from true then raise exception 'correct digest rejected'; end if;
  if mafia.verify_phase_advance_cron_digest(case left(d,1) when 'a' then 'b' else 'a' end||right(d,63)) is distinct from false then raise exception 'wrong digest accepted'; end if;
  if mafia.verify_phase_advance_cron_digest(null) is distinct from false or mafia.verify_phase_advance_cron_digest('') is distinct from false or mafia.verify_phase_advance_cron_digest(repeat('x',64)) is distinct from false or mafia.verify_phase_advance_cron_digest(d||E'\n') is distinct from false then raise exception 'invalid digest accepted'; end if;
end $$;
reset role;
-- Even a mistaken grant alone cannot authorize an authenticated caller.
grant execute on function mafia.verify_phase_advance_cron_digest(text) to authenticated;
set role authenticated;
do $$ begin if mafia.verify_phase_advance_cron_digest(repeat('a',64)) is distinct from false then raise exception 'role guard failed'; end if; end $$;
reset role;
revoke execute on function mafia.verify_phase_advance_cron_digest(text) from authenticated;
insert into vault.decrypted_secrets(name,decrypted_secret) values('phase_advance_cron_secret',repeat('b',64));
set role service_role;
do $$ begin if mafia.verify_phase_advance_cron_digest(repeat('a',64)) is distinct from false then raise exception 'duplicate accepted'; end if; end $$;
reset role;
delete from vault.decrypted_secrets;
set role service_role;
do $$ begin if mafia.verify_phase_advance_cron_digest(repeat('a',64)) is distinct from false then raise exception 'missing accepted'; end if; end $$;
reset role;
insert into vault.decrypted_secrets(name,decrypted_secret) values('phase_advance_cron_secret','malformed-synthetic');
set role service_role;
do $$ begin if mafia.verify_phase_advance_cron_digest(encode(extensions.digest('malformed-synthetic','sha256'),'hex')) is distinct from false then raise exception 'malformed accepted'; end if; end $$;
reset role;
