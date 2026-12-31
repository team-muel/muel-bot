-- MUE-101 / MUE-85: intentionally minimal PostgreSQL fixture.
-- Never run against an existing project. The net function below only records
-- calls in a local table; pg_net, real Vault, pg_cron and HTTP are absent.
\set ON_ERROR_STOP on
begin;
do $$
begin
  if current_database() <> 'gomdori_idle_gate_test'
      or exists (select 1 from pg_namespace where nspname in ('mafia', 'vault', 'net', 'extensions'))
      or exists (select 1 from pg_extension where extname in ('pg_net', 'pg_cron', 'supabase_vault')) then
    raise exception 'requires fresh isolated gomdori_idle_gate_test database with no integration schemas/extensions';
  end if;
end
$$;
create role anon;
create role authenticated;
create schema mafia;
create schema vault;
create schema net;
create schema extensions;
create table mafia.matches (
  id bigint generated always as identity primary key,
  status text not null check (status in
    ('lobby', 'role_assign', 'night', 'night_resolve', 'day', 'vote', 'verdict', 'ended', 'aborted'))
);
create table vault.decrypted_secrets (name text primary key, decrypted_secret text);
create table net.fixture_requests (
  id bigint generated always as identity primary key,
  url text not null,
  headers jsonb not null,
  body jsonb not null
);
create function net.http_post(
  url text, body jsonb default '{}'::jsonb, headers jsonb default '{}'::jsonb
)
returns bigint
language sql
as $$
  insert into net.fixture_requests (url, headers, body) values ($1, $3, $2)
  returning id
$$;

-- Apply the repository's real migration, not a rewritten copy of the gate.
-- The structural test guards this reference against a newer definition.
\ir ../../supabase/migrations/20260907150000_gate_phase_advance_tick_on_active_matches.sql

insert into vault.decrypted_secrets values
  ('project_url', 'https://gomdori.invalid/'), ('phase_advance_cron_secret', 'synthetic-fixture');

select public.run_phase_advance_tick();
do $$
begin
  if exists (select 1 from net.fixture_requests) then
    raise exception 'empty state generated an HTTP request';
  end if;
end
$$;
select 'PASS empty: zero stub requests' as result;

insert into mafia.matches (status) values ('aborted'), ('ended');
select public.run_phase_advance_tick();
do $$
begin
  if exists (select 1 from net.fixture_requests) then
    raise exception 'terminal-only state generated an HTTP request';
  end if;
end
$$;
select 'PASS terminal-only: zero stub requests' as result;

-- Every real live status must resume the expected two routes, and every
-- subsequent terminal transition must stop them again. Clear only the recorder
-- inside this disposable fixture as each active status is exercised.
do $$
declare
  live_status text;
  live_id bigint;
  before_terminal bigint;
begin
  foreach live_status in array array['lobby', 'role_assign', 'night', 'night_resolve', 'day', 'vote', 'verdict']
  loop
    truncate net.fixture_requests;
    insert into mafia.matches (status) values (live_status) returning id into live_id;
    perform public.run_phase_advance_tick();
    if (select array_agg(url order by id) from net.fixture_requests)
         is distinct from array[
           'https://gomdori.invalid/functions/v1/phase-advance',
           'https://gomdori.invalid/functions/v1/match-ai-act'
         ]
      or exists (select 1 from net.fixture_requests
          where headers is distinct from '{"Content-Type":"application/json","x-cron-key":"synthetic-fixture"}'::jsonb
            or body is distinct from '{}'::jsonb) then
      raise exception 'unexpected request count, routes or fixture metadata for status %', live_status;
    end if;
    select count(*) into before_terminal from net.fixture_requests;
    update mafia.matches set status = 'ended' where id = live_id;
    perform public.run_phase_advance_tick();
    if (select count(*) from net.fixture_requests) <> before_terminal then
      raise exception 'terminal transition generated an additional HTTP request for status %', live_status;
    end if;
    raise notice 'PASS %: two stub requests, terminal transition zero additional', live_status;
  end loop;
end
$$;

-- With a live match and no configured project URL, skip rather than posting to
-- any default destination. Check absent and empty string independently.
insert into mafia.matches (status) values ('lobby');
delete from vault.decrypted_secrets where name = 'project_url';
do $$
declare
  before_tick bigint;
begin
  select count(*) into before_tick from net.fixture_requests;
  perform public.run_phase_advance_tick();
  if (select count(*) from net.fixture_requests) <> before_tick then
    raise exception 'missing project_url generated an HTTP request';
  end if;
  insert into vault.decrypted_secrets values ('project_url', '');
  perform public.run_phase_advance_tick();
  if (select count(*) from net.fixture_requests) <> before_tick then
    raise exception 'empty project_url generated an HTTP request';
  end if;
end
$$;
select 'PASS missing and empty URL: zero additional stub requests' as result;

-- The fixture only demonstrates function behavior under synthetic states. It
-- does not measure production invocations or attribute live scheduler traffic.
rollback;
