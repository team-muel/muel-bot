-- Index tuning from the 2026-12-28 capacity review.

set local lock_timeout = '5s';

-- 1. claim_pending_jobs polls about every 5 seconds. muel_jobs_fetch_idx only
--    covers pending/failed rows, so the stale-running branch of the OR forced a
--    sequential scan on every poll. Covering it lets the planner BitmapOr both.
create index if not exists muel_jobs_running_locked_idx
  on public.muel_jobs (locked_at)
  where status = 'running';

-- 2. Drop two archive.messages indexes (about 51 MB) that are not used.
--    content_trgm: 0 scans since 2025-12-08. searchArchive filters
--      v_messages.rendered_text, which this index on content cannot serve.
--    guild_channel_created: 2 scans. idx_messages_channel_created
--      (channel_id, created_at) serves the same channel-scoped queries.
--    No data is removed. To restore:
--      create index archive_messages_content_trgm_idx on archive.messages
--        using gin (content extensions.gin_trgm_ops)
--        where content is not null and tombstoned = false;
--      create index archive_messages_guild_channel_created_idx
--        on archive.messages (guild_id, channel_id, created_at desc);
drop index if exists archive.archive_messages_content_trgm_idx;
drop index if exists archive.archive_messages_guild_channel_created_idx;

-- 3. On-demand index suggestions. It runs no background worker and depends on
--    hypopg, which is already installed.
create extension if not exists index_advisor with schema extensions;
