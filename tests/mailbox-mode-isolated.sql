do $$
declare r text; p text;
begin
  if not (select relrowsecurity from pg_class join pg_namespace n on n.oid=relnamespace where n.nspname='public' and relname='ops_mailbox_mode') then raise exception 'RLS not enabled'; end if;
  foreach r in array array['anon','authenticated'] loop
    foreach p in array array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] loop
      if has_table_privilege(r,'public.ops_mailbox_mode',p) then raise exception 'unexpected % table privilege %',r,p; end if;
    end loop;
    if has_function_privilege(r,'public.set_ops_mailbox_mode(text,boolean,text)','EXECUTE') then raise exception 'unexpected % rpc execute',r; end if;
  end loop;
  foreach p in array array['SELECT','INSERT','UPDATE'] loop
    if not has_table_privilege('service_role','public.ops_mailbox_mode',p) then raise exception 'missing service role privilege %',p; end if;
  end loop;
  foreach p in array array['DELETE','TRUNCATE','REFERENCES','TRIGGER'] loop
    if has_table_privilege('service_role','public.ops_mailbox_mode',p) then raise exception 'extra service role privilege %',p; end if;
  end loop;
  if not has_function_privilege('service_role','public.set_ops_mailbox_mode(text,boolean,text)','EXECUTE') then raise exception 'RPC not accessible'; end if;
  if (select prosecdef from pg_proc join pg_namespace n on n.oid=pronamespace where n.nspname='public' and proname='set_ops_mailbox_mode') then raise exception 'security definer'; end if;
end $$;
set role service_role;
do $$
begin
  if not public.set_ops_mailbox_mode('100000000000000001',true,'100000000000000001') then raise exception 'initial enable failed'; end if;
  if not public.set_ops_mailbox_mode('100000000000000001',false,'100000000000000003') then raise exception 'newer off failed'; end if;
  if public.set_ops_mailbox_mode('100000000000000001',true,'100000000000000002') then raise exception 'older enable applied'; end if;
  if public.set_ops_mailbox_mode('100000000000000001',true,'100000000000000003') then raise exception 'equal revision applied'; end if;
  if (select enabled from public.ops_mailbox_mode where operator_id='100000000000000001') then raise exception 'state overwritten'; end if;
end $$;
reset role;
select 'mailbox migration isolated ACL + revision checks passed' as result;
