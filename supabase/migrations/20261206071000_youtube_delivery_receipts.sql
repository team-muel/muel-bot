-- A claim is not proof of delivery. Preserve historical rows as ambiguous;
-- never replay them automatically or relabel them as verified deliveries.
alter table public.muel_youtube_deliveries
  alter column delivered_at drop not null,
  alter column delivered_at drop default,
  add column if not exists status text not null default 'legacy_claimed',
  add column if not exists claimed_at timestamptz not null default now(),
  add column if not exists message_receipts jsonb not null default '[]'::jsonb,
  add column if not exists last_error text;

update public.muel_youtube_deliveries
  set claimed_at = delivered_at
  where status = 'legacy_claimed' and delivered_at is not null;

comment on column public.muel_youtube_deliveries.status is
  'legacy_claimed=historical claim only; pending=reserved; uncertain=requires reconciliation; delivered=all send receipts saved';
comment on column public.muel_youtube_deliveries.delivered_at is
  'Only status=delivered verifies completion. Historical legacy_claimed timestamps were recorded before send.';
