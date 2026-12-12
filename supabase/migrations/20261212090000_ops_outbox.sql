-- Operator outbox: short internal notes (reports, alerts) that Muel Bot DMs
-- to exactly one operator. The recipient is NEVER stored here; the bot reads
-- it from OPS_OPERATOR_DISCORD_USER_ID. Rows are written with the service
-- role only (Supabase connector, internal alerts).
--
-- Delivery is at-most-once: claim_ops_outbox() stamps claimed_at under
-- FOR UPDATE SKIP LOCKED, and a claimed row is only released for retry when
-- no Discord message was sent yet. Additive; drop table + function to revert.

create table if not exists public.ops_outbox (
  id uuid primary key default gen_random_uuid(),
  kind text not null default 'note'
    check (kind ~ '^[a-z0-9_]{1,40}$'),
  title text not null check (char_length(title) between 1 and 200),
  body text not null default '' check (char_length(body) <= 12000),
  link text check (link is null or (link ~ '^https://' and char_length(link) <= 500)),
  dedupe_key text unique check (dedupe_key is null or char_length(dedupe_key) <= 200),
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  attempts integer not null default 0,
  delivered_at timestamptz,
  message_ids jsonb not null default '[]'::jsonb,
  last_error text
);

create index if not exists ops_outbox_undelivered_idx
  on public.ops_outbox (created_at)
  where delivered_at is null;

alter table public.ops_outbox enable row level security;
revoke all on public.ops_outbox from public, anon, authenticated;
grant select, insert, update on public.ops_outbox to service_role;

create or replace function public.claim_ops_outbox(p_limit integer default 5)
returns setof public.ops_outbox
language sql
security invoker
set search_path = public
as $$
  update public.ops_outbox o
     set claimed_at = now(),
         attempts = o.attempts + 1
   where o.id in (
     select id
       from public.ops_outbox
      where delivered_at is null
        and claimed_at is null
        and attempts < 5
      order by created_at
      limit greatest(1, least(coalesce(p_limit, 5), 20))
      for update skip locked
   )
  returning o.*;
$$;

revoke all on function public.claim_ops_outbox(integer) from public, anon, authenticated;
grant execute on function public.claim_ops_outbox(integer) to service_role;
