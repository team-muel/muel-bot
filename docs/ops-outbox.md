# Operator outbox (ops_outbox)

Muel Bot can DM short internal notes to **one** operator: Claude Duet reports,
runtime alerts (for example a YouTube delivery stuck in `pending`). Nothing here
reaches guild channels or other users.

## Enable

1. Apply `supabase/migrations/20261212090000_ops_outbox.sql` (additive).
2. Set `OPS_OPERATOR_DISCORD_USER_ID` on the Render service to the operator's
   Discord user id (17–20 digits). Unset = poller off; nothing is sent.
3. Deploy. The log shows `[ops-outbox] started`.

The operator must share a server with the bot and allow DMs from server members.

## Send a note

Insert a row with the service role (Supabase SQL editor or connector):

```sql
insert into public.ops_outbox (kind, title, body, link)
values ('claude_duet', '제목', '본문 (최대 12000자)', 'https://claude.ai/...');
```

- `link` is optional and must start with `https://`.
- `dedupe_key` (optional, unique) makes repeats a no-op:
  `... on conflict (dedupe_key) do nothing`.
- The recipient is never read from the row.

The poller (every `OPS_OUTBOX_POLL_MS`, default 30s) claims up to 5 rows,
splits each into ≤1900-character DMs and sends them with mentions disabled.

## Delivery states

| delivered_at | claimed_at | last_error | Meaning |
| --- | --- | --- | --- |
| null | null | null | queued |
| null | null | set | send failed before any DM; retried (max 5 attempts) |
| null | set | `partial send: ...` | some chunks sent, then failed; **not retried** |
| null | set | null | claimed, outcome write failed or still sending; not retried |
| set | set | null | delivered (`message_ids` lists every DM) |

Delivery is at-most-once: a claimed row is never re-claimed automatically.
To retry a stuck row after checking the operator's DMs:

```sql
update public.ops_outbox set claimed_at = null, last_error = null
 where id = '<id>' and delivered_at is null;
```

## Check

```sql
select id, kind, title, created_at, delivered_at, attempts, last_error
  from public.ops_outbox order by created_at desc limit 20;
```
