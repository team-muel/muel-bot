-- Additive operator-only presentation envelope. Existing rows remain text.
alter table public.ops_outbox
  add column if not exists format text not null default 'text',
  add column if not exists render_parts jsonb;

alter table public.ops_outbox
  add constraint ops_outbox_format_check
    check (format in ('text', 'auto', 'card', 'embed', 'file')),
  add constraint ops_outbox_render_parts_check
    check (render_parts is null or (
      format in ('auto', 'card', 'embed') and
      jsonb_typeof(render_parts) = 'array' and
      octet_length(render_parts::text) <= 65536
    ));

-- Keep the existing security boundary; no grants to user-facing roles.
alter table public.ops_outbox enable row level security;
revoke all on public.ops_outbox from public, anon, authenticated;
grant select, insert, update on public.ops_outbox to service_role;
revoke all on function public.claim_ops_outbox(integer) from public, anon, authenticated;
grant execute on function public.claim_ops_outbox(integer) to service_role;
-- claim_ops_outbox returns SETOF public.ops_outbox, so its result includes the new columns.
notify pgrst, 'reload schema';
