-- Admin dashboard settings (web login, /admin).
--
-- IMPORTANT: per supabase/migrations/README.md this folder is NOT the
-- Supabase CLI migration history. The canonical migration for this table
-- belongs in muel-bot's supabase/migrations/. This file is the idempotent
-- SQL-Editor copy so the shape can be reviewed and applied deliberately;
-- it has NOT been applied by adding it here.
--
-- One row = one module setting at one layer:
--   scope_type 'guild'   -> scope_id = guild_id (server default)
--   scope_type 'channel' -> scope_id = channel id (override / channel type)
--   scope_type 'user'    -> scope_id = Discord user id (personal, self only)
-- Module/setting keys and value shapes are validated against
-- src/config/admin-modules.ts in the API; the checks below are a backstop,
-- not the registry. This table holds operator configuration only — no
-- community content, no memory, nothing behind the privacy hold.

create table if not exists public.muel_admin_settings (
  guild_id text not null,
  scope_type text not null,
  scope_id text not null,
  module_key text not null,
  setting_key text not null,
  value jsonb not null,
  updated_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (guild_id, scope_type, scope_id, module_key, setting_key),
  constraint muel_admin_settings_scope_check
    check (scope_type in ('guild', 'channel', 'user')),
  constraint muel_admin_settings_guild_scope_check
    check (scope_type <> 'guild' or scope_id = guild_id),
  constraint muel_admin_settings_snowflake_check
    check (
      guild_id ~ '^[0-9]{15,22}$'
      and scope_id ~ '^[0-9]{15,22}$'
      and updated_by ~ '^[0-9]{15,22}$'
    ),
  constraint muel_admin_settings_key_check
    check (
      module_key ~ '^[a-z0-9][a-z0-9-]{0,63}$'
      and setting_key ~ '^[a-z0-9][a-z0-9-]{0,63}$'
    ),
  constraint muel_admin_settings_value_check
    check (jsonb_typeof(value) in ('boolean', 'string'))
);

alter table public.muel_admin_settings enable row level security;

-- Server-only table: intentionally no anon/authenticated policies.
-- muel-tree reads/writes it with the service role behind the admin
-- route guard; muel-bot reads it the same way and must re-validate
-- channel.guild_id before acting on a channel-layer row.

create index if not exists muel_admin_settings_guild_idx
  on public.muel_admin_settings (guild_id, scope_type);

create or replace function public.touch_muel_admin_settings_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists touch_muel_admin_settings_updated_at
  on public.muel_admin_settings;
create trigger touch_muel_admin_settings_updated_at
  before update on public.muel_admin_settings
  for each row
  execute function public.touch_muel_admin_settings_updated_at();
