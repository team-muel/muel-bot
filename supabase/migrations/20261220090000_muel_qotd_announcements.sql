-- Server-scheduled posts: "오늘의 질문" (question of the day) and recurring
-- server announcements. Both are configured only by members with Manage Server
-- through slash commands; the bot never reads replies or channel chatter for
-- them. Stored text is exactly what a member typed into a command.
--
-- muel_scheduled_runs is the at-most-once ledger: one row per
-- (kind, ref_id, occurrence_key) is claimed before the Discord send. A claim is
-- released for retry only when no message went out; after a restart, pending
-- claims are settled by looking for the bot's own message in the channel
-- (see src/scheduledPosts/engine.ts). Service role only. Additive; drop the
-- four tables to revert.

create table if not exists public.muel_qotd_configs (
  guild_id text primary key check (guild_id ~ '^\d{17,20}$'),
  channel_id text not null check (channel_id ~ '^\d{17,20}$'),
  post_hour smallint not null default 21 check (post_hour between 0 and 23),
  post_minute smallint not null default 0 check (post_minute between 0 and 59),
  timezone text not null default 'Asia/Seoul' check (char_length(timezone) between 1 and 64),
  open_thread boolean not null default true,
  enabled boolean not null default true,
  set_by_user_id text check (set_by_user_id is null or set_by_user_id ~ '^\d{17,20}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.muel_qotd_questions (
  id bigint generated always as identity primary key,
  guild_id text not null check (guild_id ~ '^\d{17,20}$'),
  question text not null check (char_length(question) between 1 and 300),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  suggested_by_user_id text check (suggested_by_user_id is null or suggested_by_user_id ~ '^\d{17,20}$'),
  reviewed_by_user_id text check (reviewed_by_user_id is null or reviewed_by_user_id ~ '^\d{17,20}$'),
  reviewed_at timestamptz,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists muel_qotd_questions_queue_idx
  on public.muel_qotd_questions (guild_id, status, created_at)
  where used_at is null;

create table if not exists public.muel_announcements (
  id bigint generated always as identity primary key,
  guild_id text not null check (guild_id ~ '^\d{17,20}$'),
  channel_id text not null check (channel_id ~ '^\d{17,20}$'),
  title text check (title is null or char_length(title) between 1 and 100),
  body text not null check (char_length(body) between 1 and 1800),
  -- bit 0 = Monday ... bit 6 = Sunday
  days_mask smallint not null check (days_mask between 1 and 127),
  post_hour smallint not null check (post_hour between 0 and 23),
  post_minute smallint not null default 0 check (post_minute between 0 and 59),
  timezone text not null default 'Asia/Seoul' check (char_length(timezone) between 1 and 64),
  mention_role_id text check (mention_role_id is null or mention_role_id ~ '^\d{17,20}$'),
  enabled boolean not null default true,
  created_by_user_id text check (created_by_user_id is null or created_by_user_id ~ '^\d{17,20}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists muel_announcements_guild_idx on public.muel_announcements (guild_id, id);

create table if not exists public.muel_scheduled_runs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('qotd', 'announcement')),
  ref_id text not null check (char_length(ref_id) between 1 and 40),
  occurrence_key text not null check (char_length(occurrence_key) between 1 and 64),
  guild_id text not null check (guild_id ~ '^\d{17,20}$'),
  channel_id text not null check (channel_id ~ '^\d{17,20}$'),
  status text not null default 'pending' check (status in ('pending', 'posted', 'released', 'failed')),
  question_id bigint references public.muel_qotd_questions (id) on delete set null,
  attempts integer not null default 1 check (attempts between 1 and 20),
  claimed_at timestamptz not null default now(),
  posted_at timestamptz,
  message_id text check (message_id is null or message_id ~ '^\d{17,20}$'),
  thread_id text check (thread_id is null or thread_id ~ '^\d{17,20}$'),
  last_error text check (last_error is null or char_length(last_error) <= 500),
  unique (kind, ref_id, occurrence_key)
);

create index if not exists muel_scheduled_runs_pending_idx
  on public.muel_scheduled_runs (claimed_at)
  where status = 'pending';

alter table public.muel_qotd_configs enable row level security;
alter table public.muel_qotd_questions enable row level security;
alter table public.muel_announcements enable row level security;
alter table public.muel_scheduled_runs enable row level security;

revoke all on public.muel_qotd_configs from public, anon, authenticated;
revoke all on public.muel_qotd_questions from public, anon, authenticated;
revoke all on public.muel_announcements from public, anon, authenticated;
revoke all on public.muel_scheduled_runs from public, anon, authenticated;

grant select, insert, update, delete on public.muel_qotd_configs to service_role;
grant select, insert, update, delete on public.muel_qotd_questions to service_role;
grant select, insert, update, delete on public.muel_announcements to service_role;
grant select, insert, update on public.muel_scheduled_runs to service_role;
