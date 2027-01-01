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

do $$ begin
  if has_table_privilege('anon','public.muel_context_window_summaries','select')
    or has_table_privilege('authenticated','public.muel_context_window_summaries','select')
    or has_table_privilege('service_role','public.muel_context_window_summaries','truncate') then raise exception 'ACL violation'; end if;
  if not (select relrowsecurity from pg_class where oid='public.muel_context_window_summaries'::regclass) then raise exception 'RLS off'; end if;
end $$;
set role service_role;
insert into public.muel_context_window_summaries values
  ('100000000000000001',1,'synthetic',2,array['1','2'],now(),now(),now()+interval '24 hours');
do $$ begin
  begin
    insert into public.muel_context_window_summaries values
      ('100000000000000001',2,'too long',2,array['3'],now()-interval '60 hours',now(),now()+interval '24 hours');
    raise exception 'kept past 72 hours';
  exception when check_violation then null; end;
  delete from public.muel_context_window_summaries where message_ids @> array['2'];
  if exists (select 1 from public.muel_context_window_summaries) then raise exception 'deleted message kept its summary'; end if;
end $$;
reset role;
