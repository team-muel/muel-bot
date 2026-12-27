-- Additive operator-only mailbox preference. No DM body or agent identity.
-- A missing row means off; a failed read is never treated as off.
create table public.ops_mailbox_mode (
  operator_id text primary key check (operator_id ~ '^[1-9][0-9]{16,19}$'),
  enabled boolean not null default false,
  revision text not null check (revision ~ '^[1-9][0-9]{16,19}$')
);
alter table public.ops_mailbox_mode enable row level security;
revoke all on public.ops_mailbox_mode from public, anon, authenticated, service_role;
grant select, insert, update on public.ops_mailbox_mode to service_role;

-- Discord interaction snowflakes are ordered numeric revisions. Keep the
-- confirmed later action even if an earlier HTTP request completes late.
-- An equal/replayed or older revision is a no-op across process instances.
create function public.set_ops_mailbox_mode(p_operator_id text, p_enabled boolean, p_revision text)
returns boolean
language sql
security invoker
set search_path = pg_catalog, public
as $$
  with changed as (
    insert into public.ops_mailbox_mode as m (operator_id, enabled, revision)
    values (p_operator_id, p_enabled, p_revision)
    on conflict (operator_id) do update
      set enabled = excluded.enabled, revision = excluded.revision
      where m.revision::numeric < excluded.revision::numeric
    returning 1
  )
  select exists(select 1 from changed);
$$;
revoke all on function public.set_ops_mailbox_mode(text, boolean, text) from public, anon, authenticated, service_role;
grant execute on function public.set_ops_mailbox_mode(text, boolean, text) to service_role;
