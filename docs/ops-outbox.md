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

## Send a note (legacy text)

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

## Private Dot / ChatGPT delivery

Use the same operator-only queue from a trusted Supabase connector when the
operator requests a delivery. No Discord recipient or guild channel is accepted
from the producer. Do not expose service-role credentials or add an anonymous
HTTP enqueue endpoint. The `kind` value is a provenance label (e.g. `dot` or
`chatgpt`), **not** proof of identity; only trusted operator-controlled writers
may insert. Existing internal alerts retain their original kinds.

Apply `20261212181800_ops_outbox_render_parts.sql` before using the new columns
and deploy the new worker before enqueueing new formats. Old workers ignore
presentation fields. An old text-only producer continues to work unchanged.

| Format | Behavior |
| --- | --- |
| `text` (default) | Markdown title/body/link; splits into <=1900 character DMs |
| `auto` | Short unstructured note: text; structured or longer note: card |
| `card` | Shared Discord Components V2 renderer; same card layout as community posts |
| `embed` | Shared legacy Discord embed renderer |
| `file` | Locally generated UTF-8 Markdown attachment from the title/body/link |

`render_parts` is optional for auto/card/embed. Without it, a generic rich card
is generated from title/body/link, with long bodies split into follow-up cards.
With it, the array is the complete presentation; title/body/link are queue
metadata/legacy fallback and do not get duplicated. Each part becomes a
separate DM, in order. Allowed kinds: text, info-card, rich-card,
announcement-card, youtube-community-post-card, release-note-card, video-card.
At most 8 parts. Structured fields have conservative size limits; oversized
or malformed intents are rejected before any DM. Use separate text parts or a
file for long reports. HTTPS image links and read-only link buttons are allowed;
custom IDs, select menus, arbitrary Discord payloads and remote file fetching are
not. The file mode does not upload arbitrary binary files.

Example (only after both migration and deploy):

```sql
insert into public.ops_outbox (kind, title, body, link, format, render_parts, dedupe_key)
values ('dot', 'Private report', 'Report summary', 'https://example.com/report',
  'card', '[{"type":"rich-card","title":"Private report","body":"Report summary",
    "tone":"neutral","sections":[{"header":"Next","content":"Review the result"}],
    "linkButton":{"label":"Open report","url":"https://example.com/report"}}]'::jsonb,
  'example-report-unique-key')
on conflict (dedupe_key) do nothing;
```

Do not use a real recipient ID in SQL or source code. The bot must retain
the operator's already configured environment allowlist. Send only when the
operator requests it or has explicitly authorized an automated notification.

## Personal mailbox mode

The configured operator can use `/편지함` in the one-to-one Muel bot DM to
view status without changing it, explicitly `/편지함 동작:켜기` (or the inactive
status card's 켜기 button) to enable mailbox-only mode,
or `/편지함 동작:끄기` (or the active card's 끄기 button) to disable it.
Cached legacy `끄기:true` can only disable; false or omitted never enables.
Legacy pickers without `동작` can still show the read-only status and then use
its explicit 켜기 button; no command re-registration is needed for this path.
The button carries the original status interaction's ordered revision, and the
server checks that the click is later, the caller is the registered operator
in BOT_DM, and the current mailbox is off. The existing atomic revision check
rejects a stale offer after any later confirmed toggle; repeated clicks cannot
re-enable after a later off. A failed storage read never offers enable. The
existing off button remains an explicit escape action, even when storage is
unavailable.
An unrecognized or conflicting action is a private error and never mutates state. The command is
registered for BOT_DM only; a separate server-side gate requires the configured
operator and prevents other handled commands/components and conversational AI
in that DM while enabled. It never changes command access for other users or
guilds. Discord's native command picker and auto-launched Activity entry points
are controlled by Discord, not this mode; global command visibility cannot be
toggled for just one user's DM. See [application command contexts/permissions](https://docs.discord.com/developers/interactions/application-commands#contexts).

Apply the additive `20261227004142_ops_mailbox_mode.sql` migration before
deploy. It stores only the operator ID, enabled boolean and numeric-ordered
Discord interaction snowflake revision, with RLS enabled and service-role-only
SELECT/INSERT/UPDATE. The service-role-only invoker RPC conditionally upserts
only a strictly newer revision; a delayed or replayed earlier enable cannot
overwrite a newer confirmed off. HTTP signatures expire after 5 minutes.
State persists across restarts. Read
failure blocks only that operator's other DM commands; the off command remains
available to retry. Normal outbox delivery and separate operator DM logging
continue unchanged whether the mode is on or off; no privacy hold release.
Rollback: retain the additive table/RPC and state. After publishing the new
action manifest, do not roll back directly to a pre-MUE-127 binary: it can
interpret a cached new disable action as legacy implicit enable. Use a forward
fix or first prepare a compatible rollback build retaining the safe parser and
verify both old/new payloads. Do not drop or revert the migration during rolling deployment.

The slash confirmation is a local Muel card (MUEL / PRIVATE DELIVERY), not a
test sent by ChatGPT. For an actual external connection test use the existing
trusted Supabase outbox route. The two dedicated kinds are
`private_delivery_chatgpt` and `private_delivery_irene`; both require
`format='embed'` and no custom render_parts, so arbitrary payload text cannot
override the connection-test attribution. The fixed card reads the declared
label from that kind and explicitly marks it as a producer declaration, not
authenticated individual agent identity. The existing DB role and service
credentials authorize queue writes but do not prove an individual agent.

Example for an **authorized** operator-requested connection test (do not run
automatically on deployment or from the slash handler):

```sql
insert into public.ops_outbox (kind, title, body, format, dedupe_key)
values ('private_delivery_chatgpt', 'Muel · 개인 채널 연결 확인', '', 'embed',
        'private-delivery-chatgpt-unique-request-id')
on conflict (dedupe_key) do nothing;
```

Irene can use the same queue with kind `private_delivery_irene` and its own
dedupe key. Ordinary reports still use the existing embed/card render_parts
format. No new public API or recipient field is introduced.

## Delivery states

| delivered_at | claimed_at | last_error | Meaning |
| --- | --- | --- | --- |
| null | null | null | queued |
| null | null | set | send failed before any DM; retried (max 5 attempts) |
| null | set | `invalid payload: ...` | invalid presentation; fix the row before manual retry |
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

## Operator DM transcript and replies (ops_dm_log)

Apply `20261213013000_ops_dm_log.sql`, then deploy. While
`OPS_OPERATOR_DISCORD_USER_ID` is set, the bot records every message in its
own DM channel with that operator, in both directions:

- `direction='out'`: anything the bot sent there (outbox notes, Muel chat
  replies, alerts). `direction='in'`: anything the operator wrote.
- Live gateway events are stored as they happen. On every start the bot reads
  the DM history after the newest stored line (the first start reads from the
  beginning, up to 500 messages), so lines sent while it was offline are not
  lost (`captured_by='backfill'`). Edits and deletions are marked.
- Messages in any other channel, and lines by anyone but the operator or the
  bot, are dropped before they are read. Table and view are service-role only.

`ops_outbox.created_by_role` records the database role that inserted a note
(new rows only). `kind` stays a self-declared label.

Read the conversation with what produced each line, or what a reply answers:

```sql
select sent_at, direction, outbox_kind, outbox_title, content, reply_to_message_id, webhook_status
  from public.ops_dm_conversation order by sent_at desc limit 50;
```

Verify a single note against Discord: its `message_ids` must appear in
`ops_dm_log` as `out` lines; a reply to it carries one of those ids in
`reply_to_message_id`.

### Transcript ≠ AI conversation context (privacy hold)

The operator transcript is a separately scoped operational record, not an AI
memory. It does not feed `generateMuelReply`. While the fail-closed privacy
hold is active, the direct reply path sends only the current request's minimized
text to one configured provider; no archive/DB history, preceding outbox alert,
referenced Discord message, card content, or image is loaded for that reply.
A previous DM being recorded in `ops_dm_log` does not imply it is accessible to
the responding model. The optional webhook's replied-note lookup enriches only
the webhook, not the chat model.

When asking about a prior alert, the operator can identify the minimum
non-sensitive detail in the current message (for example an error code or
approximate time). The bot should explain the restriction in its own casual
voice and never request the full transcript, secrets, or personal data.
The registered operator can explicitly reply to a delivered YouTube stale-delivery
alert with a status/reason question. In that exact BOT_DM, same-channel reference,
Muel locally resolves the outbox `message_ids` receipt and reads only `kind`,
`dedupe_key` and the exact delivery ledger `status`. It does not fetch the card,
read a transcript or forward any of that metadata to AI. No implicit latest-message
lookup or retry action occurs. Explicit short alert-status questions with a missing,
invalid or ambiguous reference receive a deterministic not-found/unavailable reply,
not an AI guess; ordinary conversational replies without an explicit alert referent
remain on the normal current-text-only path.

Reintroducing previous message context requires a separate reviewed consent,
retention and provider-processing policy; do not bypass the hold.

### Reply webhook (optional, event-driven)

Set both `OPS_DM_WEBHOOK_URL` (https) and `OPS_DM_WEBHOOK_SECRET` on Render.
When the operator writes in the DM (live only, never for backfilled lines),
the bot POSTs once:

```json
{ "event": "operator_dm_message",
  "message": { "id": "...", "channel_id": "...", "content": "...", "sent_at": "...",
               "reply_to_message_id": "...", "attachments": [] },
  "in_reply_to": { "outbox_id": "...", "kind": "chatgpt", "title": "..." } }
```

Headers: `x-muel-timestamp` (unix seconds) and
`x-muel-signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>">`.
Receivers should verify the signature and reject timestamps older than a few
minutes. The result (`http 204 at ...` or `failed: ...`) is stored in
`ops_dm_log.webhook_status`; there is no retry. Supabase Database Webhooks or
Realtime on `ops_dm_log` (insert, `direction='in'`) are an alternative that
needs no bot change.
