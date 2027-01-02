-- Isolated database only (see .github/workflows/admin-auth-db.yml). Synthetic rows.
\set ON_ERROR_STOP 1

create function pg_temp.h(n int) returns text language sql as $$ select lpad(to_hex(n), 64, '0') $$;
create function pg_temp.tx(n int, body text default 'sealed', ttl interval default '4 minutes') returns text
  language sql as $$ select public.muel_admin_auth_admit_transaction(pg_temp.h(n), pg_temp.h(0), body, now() + ttl) $$;
create function pg_temp.ses(n int, account int, body text default 'sealed', ttl interval default '29 minutes') returns text
  language sql as $$ select public.muel_admin_auth_admit_session(pg_temp.h(n), pg_temp.h(account), body, now() + ttl) $$;
create function pg_temp.denied(statement text) returns void language plpgsql as $$
begin
  execute statement;
  raise exception 'expected permission denied: %', statement;
exception when insufficient_privilege then null;
end $$;

-- Only service_role can reach the store, and it cannot go around the limits.
do $$
declare r text; t text; f text;
begin
  foreach t in array array['muel_admin_oauth_transactions', 'muel_admin_sessions'] loop
    foreach r in array array['anon', 'authenticated'] loop
      assert not has_table_privilege(r, 'public.' || t, 'select,insert,update,delete,truncate,references,trigger'), r || ' ' || t;
    end loop;
    assert has_table_privilege('service_role', 'public.' || t, 'select');
    assert has_table_privilege('service_role', 'public.' || t, 'delete');
    assert not has_table_privilege('service_role', 'public.' || t, 'insert,update,truncate'), 'direct write ' || t;
    assert (select relrowsecurity from pg_class where oid = ('public.' || t)::regclass), 'rls ' || t;
  end loop;
  foreach f in array array['muel_admin_auth_admit_transaction(text,text,text,timestamptz)',
    'muel_admin_auth_admit_session(text,text,text,timestamptz)', 'muel_admin_auth_purge()'] loop
    assert not has_function_privilege('anon', 'public.' || f, 'execute'), f;
    assert not has_function_privilege('authenticated', 'public.' || f, 'execute'), f;
  end loop;
end $$;

set role service_role;
select pg_temp.denied($q$insert into public.muel_admin_sessions values (repeat('a',64), repeat('b',64), 'x', now(), now() + interval '1 minute')$q$);
select pg_temp.denied('truncate public.muel_admin_sessions');
select pg_temp.denied('select public.muel_admin_auth_purge()');

-- Byte limits count bytes, not characters, and an overlong expiry is clamped.
do $$ begin
  assert pg_temp.tx(1, repeat('x', 4096)) = 'ok';
  assert pg_temp.tx(2, repeat('x', 4097)) = 'payload_too_large';
  assert pg_temp.tx(2, repeat('가', 1366)) = 'payload_too_large';
  assert pg_temp.tx(2, 'x', '-1 second') = 'invalid';
  assert pg_temp.tx(1) = 'duplicate';
  assert public.muel_admin_auth_admit_transaction('bad',pg_temp.h(0),'x',now()+interval '1 minute')='invalid';
  assert pg_temp.ses(1, 1, repeat('x', 8192)) = 'ok';
  assert pg_temp.ses(2, 1, repeat('x', 8193)) = 'payload_too_large';
  assert pg_temp.ses(1,1)='duplicate';
  assert public.muel_admin_auth_admit_session(pg_temp.h(2),'bad','x',now()+interval '1 minute')='invalid';
  assert pg_temp.tx(3, 'x', '1 day') = 'ok';
  assert pg_temp.ses(3, 3, 'x', '1 day') = 'ok';
  assert (select expires_at <= created_at + interval '5 minutes' from public.muel_admin_oauth_transactions where handle_hash = pg_temp.h(3));
  assert (select expires_at <= created_at + interval '30 minutes' from public.muel_admin_sessions where session_id_hash = pg_temp.h(3));
end $$;

-- Two sessions per account, then refusal without eviction; logout frees a place.
do $$ begin
  assert pg_temp.ses(4, 1) = 'ok';
  assert pg_temp.ses(5, 1) = 'account_full';
  assert (select count(*) from public.muel_admin_sessions where account_hash = pg_temp.h(1)) = 2;
  delete from public.muel_admin_sessions where session_id_hash = pg_temp.h(4);
  assert pg_temp.ses(5, 1) = 'ok';
end $$;

-- 64 rows in all, then refusal with every live row kept.
delete from public.muel_admin_sessions;
delete from public.muel_admin_oauth_transactions;
do $$ begin
  for i in 1..64 loop
    assert pg_temp.tx(i) = 'ok';
    assert pg_temp.ses(i, i) = 'ok';
  end loop;
  assert pg_temp.tx(65) = 'full';
  assert pg_temp.ses(65, 65) = 'full';
  assert (select count(*) from public.muel_admin_oauth_transactions) = 64;
  assert (select count(*) from public.muel_admin_sessions) = 64;
end $$;
reset role;

-- Expired rows give their places back on the next sign-in, and the purge takes
-- only expired rows.
update public.muel_admin_sessions set created_at = now() - interval '31 minutes', expires_at = now() - interval '1 minute'
  where session_id_hash <= pg_temp.h(10);
update public.muel_admin_oauth_transactions set created_at = now() - interval '6 minutes', expires_at = now() - interval '1 minute'
  where handle_hash <= pg_temp.h(10);
set role service_role;
do $$ begin
  assert pg_temp.ses(65, 65) = 'ok';
  assert (select count(*) from public.muel_admin_sessions) = 55;
end $$;
reset role;
select public.muel_admin_auth_purge();
do $$ begin
  assert (select count(*) from public.muel_admin_oauth_transactions) = 54;
  assert (select count(*) from public.muel_admin_sessions) = 55;
end $$;
truncate public.muel_admin_sessions, public.muel_admin_oauth_transactions;
