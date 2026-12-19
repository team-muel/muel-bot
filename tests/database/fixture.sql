-- Run only in a disposable empty database.
create role authenticated;
create role anon;
create role service_role;
create schema archive;
create table public.muel_user_memos(id uuid primary key, discord_user_id text, content text, ingested_entry_id uuid);
create table public.muel_memory_entries(id uuid primary key, chat_id uuid, message_id text, content text);
create table public.weave_nodes(source_kind text, owner_user_id text, source_ref jsonb);
create table archive.messages(message_id text primary key, guild_id text, tombstoned boolean, edited_at timestamptz);
