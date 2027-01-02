-- MUE-53 alternative cron credential architecture. Draft: approval before application.
-- Generate in DB only. Never emit raw value or UUID. Existing value is never overwritten.
do $$
declare n bigint; valid boolean;
begin
  perform pg_catalog.pg_advisory_xact_lock(286,53);
  select count(*),coalesce(bool_and(length(decrypted_secret)=64 and decrypted_secret ~ '^[0-9a-f]{64}$'),false)
    into n,valid from vault.decrypted_secrets where name='phase_advance_cron_secret';
  if n=0 then
    perform vault.create_secret(
      pg_catalog.encode(extensions.gen_random_bytes(32),'hex'),
      'phase_advance_cron_secret',
      'Gomdori internal scheduler authentication');
  elsif n<>1 or not valid then
    raise exception 'Gomdori cron credential must be unique and canonical; no change made';
  end if;
end $$;

-- Explicit exposed-mafia RPC: invoker only (service_role already has Vault SELECT).
-- No new Vault permissions. Independently verify current_user and explicit ACL.
-- Edge passes SHA-256 digest only (not raw scheduler key), result is boolean.
create or replace function mafia.verify_phase_advance_cron_digest(p_digest text)
returns boolean language plpgsql stable security invoker
set search_path=pg_catalog
as $$
declare n bigint; secret_text text; expected bytea; supplied bytea; diff int:=0; i int;
begin
  if current_user is distinct from 'service_role' then return false; end if;
  if p_digest is null or length(p_digest)<>64 or p_digest !~ '^[0-9a-f]{64}$' then return false; end if;
  select count(*),max(decrypted_secret) into n,secret_text
    from vault.decrypted_secrets where name='phase_advance_cron_secret';
  if n<>1 or secret_text is null or length(secret_text)<>64 or secret_text !~ '^[0-9a-f]{64}$' then return false; end if;
  expected:=extensions.digest(pg_catalog.convert_to(secret_text,'UTF8'),'sha256');
  supplied:=pg_catalog.decode(p_digest,'hex');
  -- Fixed 32-byte loop, no early branch on mismatching bytes. This reduces
  -- comparison timing leakage; PostgreSQL execution is not certified constant-time.
  for i in 0..31 loop
    diff:=diff | (pg_catalog.get_byte(expected,i) # pg_catalog.get_byte(supplied,i));
  end loop;
  return diff=0;
end $$;
revoke all on function mafia.verify_phase_advance_cron_digest(text) from public,anon,authenticated;
grant execute on function mafia.verify_phase_advance_cron_digest(text) to service_role;
