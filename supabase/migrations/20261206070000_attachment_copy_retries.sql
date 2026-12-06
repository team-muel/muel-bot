-- Additive retry metadata. Deploy this migration before the updated worker.
-- Existing pending objects remain eligible immediately; stored keys are untouched.
alter table archive.attachments
  add column if not exists copy_attempts integer not null default 0,
  add column if not exists copy_last_attempt_at timestamptz,
  add column if not exists copy_next_attempt_at timestamptz,
  add column if not exists copy_last_error text;

create index if not exists archive_attachments_copy_retry_idx
  on archive.attachments (copy_next_attempt_at nulls first, id)
  where stored_object_key is null;

-- One immutable claim per approved canary. A crash or uncertain completion
-- must never reset its budget or replay it after a process restart.
create table if not exists archive.attachment_copy_canary_runs (
  run_id text primary key check (run_id ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$'),
  guild_id text not null references archive.guilds(guild_id),
  attachment_ids bigint[] not null,
  max_files integer not null check (max_files between 1 and 5),
  max_bytes bigint not null check (max_bytes between 1 and 10485760),
  claimed_at timestamptz not null default now(),
  completed_at timestamptz,
  result jsonb,
  check (cardinality(attachment_ids) between 1 and max_files),
  check (0 < all(attachment_ids))
);

alter table archive.attachment_copy_canary_runs enable row level security;
revoke all on archive.attachment_copy_canary_runs from public, anon, authenticated, service_role;
grant select, insert, update on archive.attachment_copy_canary_runs to service_role;

comment on table archive.attachment_copy_canary_runs is
  'Do not delete/reuse run IDs to retry: every claim consumes one approval, including crashes. New runs need new approval.';
