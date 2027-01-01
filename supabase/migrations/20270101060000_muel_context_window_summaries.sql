-- DM conversation summaries, so a restart does not lose them. Approved by Kim on
-- 2027-01-01 KST: summaries only, never raw messages, at most 72 hours.
-- message_ids lets a deleted Discord message take its summary with it.
-- Service role only. pg_cron is already enabled; no new extension.
create table if not exists public.muel_context_window_summaries (
  user_id text not null check (user_id ~ '^[1-9][0-9]{16,19}$'),
  topic integer not null check (topic > 0),
  summary text not null check (char_length(summary) between 1 and 4000),
  folded_entries integer not null check (folded_entries > 0),
  message_ids text[] not null,
  started_at timestamptz not null,
  updated_at timestamptz not null,
  expires_at timestamptz not null,
  primary key (user_id, topic),
  check (expires_at <= started_at + interval '72 hours' and expires_at <= updated_at + interval '24 hours')
);
alter table public.muel_context_window_summaries enable row level security;
revoke all on public.muel_context_window_summaries from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.muel_context_window_summaries to service_role;

-- Rows go even when the bot is down. The margin is one run, so none outlives its time.
do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('muel_context_window_expire', '*/10 * * * *',
      $job$delete from public.muel_context_window_summaries where expires_at <= now() + interval '10 minutes'$job$);
  end if;
end $$;
