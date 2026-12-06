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
