-- Operator DM transcript: every message in the one DM channel between Muel Bot
-- and the operator (OPS_OPERATOR_DISCORD_USER_ID), in both directions, so the
-- conversation can be verified later without trusting anyone's summary.
-- No other DM is stored. Service role only. Additive; drop to revert.

-- Provenance for outbox writers. `kind` is a self-declared label; this records
-- which database role actually inserted the row (service_role = an API key
-- such as the bot or a connector; postgres = SQL editor / management API).
-- Existing rows stay null (unknown); only new inserts get the role.
alter table public.ops_outbox add column if not exists created_by_role text;
alter table public.ops_outbox alter column created_by_role set default current_user;

create table if not exists public.ops_dm_log (
  discord_message_id text primary key check (discord_message_id ~ '^\d{17,20}$'),
  channel_id text not null check (channel_id ~ '^\d{17,20}$'),
  direction text not null check (direction in ('in', 'out')),
  author_id text not null check (author_id ~ '^\d{17,20}$'),
  content text not null default '' check (char_length(content) <= 4000),
  -- Embeds/components (cards) and attachment names, capped by the writer.
  payload jsonb not null default '{}'::jsonb,
  reply_to_message_id text check (reply_to_message_id is null or reply_to_message_id ~ '^\d{17,20}$'),
  sent_at timestamptz not null,
  edited_at timestamptz,
  deleted_at timestamptz,
  received_at timestamptz not null default now(),
  -- 'live' (gateway event) or 'backfill' (history read after a restart).
  captured_by text not null default 'live' check (captured_by in ('live', 'backfill')),
  webhook_status text check (webhook_status is null or char_length(webhook_status) <= 200)
);

create index if not exists ops_dm_log_sent_idx on public.ops_dm_log (channel_id, sent_at desc);
create index if not exists ops_dm_log_reply_idx on public.ops_dm_log (reply_to_message_id)
  where reply_to_message_id is not null;
create index if not exists ops_outbox_message_ids_idx on public.ops_outbox using gin (message_ids);

alter table public.ops_dm_log enable row level security;
revoke all on public.ops_dm_log from public, anon, authenticated;
grant select, insert, update on public.ops_dm_log to service_role;

-- Each DM line joined to the outbox row that produced it (out) or that it
-- replies to (in). security_invoker keeps the table's service-role-only access.
create or replace view public.ops_dm_conversation
with (security_invoker = true) as
select
  l.sent_at,
  l.direction,
  l.discord_message_id,
  l.reply_to_message_id,
  l.content,
  l.payload,
  l.edited_at,
  l.deleted_at,
  l.captured_by,
  l.webhook_status,
  coalesce(sent_by.id, replied_to.id) as outbox_id,
  coalesce(sent_by.kind, replied_to.kind) as outbox_kind,
  coalesce(sent_by.title, replied_to.title) as outbox_title,
  coalesce(sent_by.created_by_role, replied_to.created_by_role) as outbox_created_by_role
from public.ops_dm_log l
left join public.ops_outbox sent_by
  on l.direction = 'out' and sent_by.message_ids ? l.discord_message_id
left join public.ops_outbox replied_to
  on l.direction = 'in' and l.reply_to_message_id is not null
  and replied_to.message_ids ? l.reply_to_message_id;

revoke all on public.ops_dm_conversation from public, anon, authenticated;
grant select on public.ops_dm_conversation to service_role;
