-- Metadata-only private-game mode gate. Apply after the game and mailbox schemas,
-- before any beta enrollment. Never seed reconstructed historical boundaries.
begin;
do $$ begin
  if exists(select 1 from public.fake_ai_accounts where mode_revision>0) then
    raise exception 'game mode history cannot be reconstructed; review required';
  end if;
end $$;
create table public.fake_ai_mode_boundaries (
  actor_id text not null references public.fake_ai_accounts(user_id),
  revision numeric(20,0) not null,
  active boolean not null,
  primary key(actor_id,revision)
);
alter table public.fake_ai_mode_boundaries enable row level security;
revoke all on public.fake_ai_mode_boundaries from public,anon,authenticated,service_role;

-- Serialize both table writers before row locks; game actions already take this
-- same lock. This closes simultaneous game-on/mailbox-on, including separate
-- runtimes, without broadening mailbox grants or replacing its existing RPC.
create function public.fake_ai_mode_lock() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(286240);
  return null;
end $$;
revoke all on function public.fake_ai_mode_lock() from public,anon,authenticated,service_role;
create trigger fake_ai_mailbox_lock before insert or update on public.ops_mailbox_mode
for each statement execute function public.fake_ai_mode_lock();
create trigger fake_ai_account_lock before insert or update on public.fake_ai_accounts
for each statement execute function public.fake_ai_mode_lock();

create function public.fake_ai_check_mailbox() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.opted_in and exists(select 1 from public.ops_mailbox_mode where operator_id=new.user_id and enabled) then
    raise exception 'disable mailbox before game';
  end if;
  return new;
end $$;
revoke all on function public.fake_ai_check_mailbox() from public,anon,authenticated,service_role;
create trigger fake_ai_check_mailbox before insert or update of opted_in on public.fake_ai_accounts
for each row execute function public.fake_ai_check_mailbox();
create function public.fake_ai_check_game() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.enabled and exists(select 1 from public.fake_ai_accounts where user_id=new.operator_id and opted_in) then
    raise exception 'disable game before mailbox';
  end if;
  return new;
end $$;
revoke all on function public.fake_ai_check_game() from public,anon,authenticated,service_role;
create trigger fake_ai_check_game before insert or update of enabled on public.ops_mailbox_mode
for each row execute function public.fake_ai_check_game();

create function public.fake_ai_record_mode_boundary() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op='INSERT' then
    if not new.opted_in then return new; end if;
  elsif old.opted_in is not distinct from new.opted_in then
    return new;
  end if;
  insert into public.fake_ai_mode_boundaries(actor_id,revision,active)
    values(new.user_id,new.mode_revision,new.opted_in);
  return new;
end $$;
revoke all on function public.fake_ai_record_mode_boundary() from public,anon,authenticated,service_role;
create trigger fake_ai_record_mode_boundary after insert or update of opted_in on public.fake_ai_accounts
for each row execute function public.fake_ai_record_mode_boundary();

-- Returns one boolean only. No cleanup, mutation, text, credit, or counterpart.
-- Current active state OR the historical state at the event: conservative
-- suppression while participation is active, permanent suppression of the
-- protected interval after withdrawal and across operator transcript backfill.
create function public.fake_ai_mode_active(p_actor text,p_event text default null)
returns boolean language plpgsql stable security definer set search_path='' as $$
declare event_min numeric; event_max numeric;
begin
  if p_actor is null or p_actor !~ '^[1-9][0-9]{16,19}$' or
     (p_event is not null and p_event !~ '^[1-9][0-9]{16,19}$') then
    raise exception 'invalid game mode lookup';
  end if;
  if p_event is not null then
    -- Discord snowflake worker/sequence bits are not a reliable ordering
    -- between a message and a separate interaction in the same millisecond.
    -- Suppress the entire boundary millisecond if any part was active.
    event_min:=floor(p_event::numeric/4194304)*4194304;
    event_max:=event_min+4194303;
  end if;
  return coalesce((select opted_in from public.fake_ai_accounts where user_id=p_actor),false)
    or (p_event is not null and (
      coalesce((select active from public.fake_ai_mode_boundaries where actor_id=p_actor
        and revision<event_min order by revision desc limit 1),false)
      or exists(select 1 from public.fake_ai_mode_boundaries where actor_id=p_actor
        and revision between event_min and event_max and active)));
end $$;
revoke all on function public.fake_ai_mode_active(text,text) from public,anon,authenticated,service_role;
grant execute on function public.fake_ai_mode_active(text,text) to service_role;
commit;
