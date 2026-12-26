-- Cross-version at-most-once guard for automatic announcements. Both the old
-- YYYY-MM-DDTHH:MM and the new YYYY-MM-DD keys share this local-date prefix.
-- Apply before the new scheduler starts. The preflight and unique-index
-- creation fail if history already contains duplicates; never delete or
-- rewrite rows to force the migration through.
set local lock_timeout = '5s';

create unique index if not exists muel_scheduled_runs_announcement_day_uidx
  on public.muel_scheduled_runs (ref_id, (left(occurrence_key, 10)))
  where kind = 'announcement';

-- QOTD (including date#manual-confirmation-key) is intentionally excluded.
