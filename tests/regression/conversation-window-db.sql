-- Isolated Postgres only. Run after the migration, with the Supabase roles created.
\set ON_ERROR_STOP on
do $$ begin
  if has_table_privilege('anon','public.muel_context_window_prefs','select')
    or has_table_privilege('authenticated','public.muel_context_window_prefs','insert')
    or has_table_privilege('service_role','public.muel_context_window_prefs','truncate') then raise exception 'ACL violation'; end if;
  if not (select relrowsecurity from pg_class where oid='public.muel_context_window_prefs'::regclass) then raise exception 'RLS off'; end if;
end $$;
set role service_role;
insert into public.muel_context_window_prefs(user_id,opted_out) values('100000000000000001',true);
insert into public.muel_context_window_prefs(user_id,forget_before) values('100000000000000001',now())
  on conflict(user_id) do update set forget_before=excluded.forget_before;
do $$ begin
  if not (select opted_out and forget_before is not null from public.muel_context_window_prefs) then raise exception 'clear changed the opt-out'; end if;
  begin
    insert into public.muel_context_window_prefs(user_id) values('not-an-id');
    raise exception 'bad id accepted';
  exception when check_violation then null; end;
end $$;
reset role;
