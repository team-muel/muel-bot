-- Runs only for a future explicit deletion. No sweep of historical data.
create or replace function public.cleanup_deleted_muel_note()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  delete from public.weave_nodes
   where source_kind = 'user_memo' and owner_user_id = old.discord_user_id
     and source_ref->>'muel_user_memos_id' = old.id::text;

  -- RI-3 created a standalone entry. Never infer ownership from matching text alone.
  if old.ingested_entry_id is not null then
    delete from public.muel_memory_entries as entry
     where entry.id = old.ingested_entry_id and entry.chat_id is null
       and entry.message_id is null and entry.content = btrim(old.content)
       and not exists (select 1 from public.muel_user_memos m where m.ingested_entry_id = entry.id)
       and not exists (select 1 from public.weave_nodes w
                        where w.source_ref->>'muel_memory_entries_id' = entry.id::text);
  end if;
  return old;
end;
$$;
revoke all on function public.cleanup_deleted_muel_note() from public, anon, authenticated;
grant execute on function public.cleanup_deleted_muel_note() to service_role;
drop trigger if exists cleanup_deleted_muel_note on public.muel_user_memos;
create trigger cleanup_deleted_muel_note after delete on public.muel_user_memos
  for each row execute function public.cleanup_deleted_muel_note();
