# Adaptive community cards

YouTube community cards can choose their layout from what the post contains.
The choice is made by rules; no model call is added.

1. `src/rendering/contentSignals.ts` reads dates, links and length.
2. `src/rendering/adaptiveLayout.ts` picks blocks from a fixed set and returns a plan.
3. `src/rendering/discordLayout.ts` turns the plan into Components V2 and throws
   if it does not fit Discord's limits (40 components, 4,000 characters).
4. `src/youtubeCommunityCard.ts` orders what to try. The fixed card is always last.

## Settings

| Variable | Values | Effect |
| --- | --- | --- |
| `DISCORD_ADAPTIVE_LAYOUT` | `off`, `shadow` (default), `on` | `shadow` sends the fixed card and records the choice. `on` sends the adaptive card. |
| `DISCORD_COLLAPSIBLE` | `false` (default), `true` | Puts the rest of a long post in a Collapsible instead of a thread. Needs `on`. |

Both need `DISCORD_COMPONENTS_V2` to be `community` or `cards`. No migration or data change is
involved in going back, but the two values differ:

- `shadow` returns community posts to the fixed card and keeps recording. The Home
  pilot below stays on if `DISCORD_ADAPTIVE_HOME_ENABLED=true`.
- `off` stops every adaptive path, including the Home pilot and `/위키`.

Change `render.yaml` to the same value when the change is meant to last.

## What the rules do

- **Schedule:** "label: dates" lines move to the top with a Discord countdown.
  Dates in a list stay in place and gain a countdown. Dates in a sentence stay
  in the body and are repeated at the top.
- **Links:** up to two useful links become buttons. A line that is only
  "label: URL" is replaced by its button. Credits and shortened URLs never become buttons.
- **Images:** two, or six and more, form a grid. Three to five get a large first image.

A date is ignored when its weekday does not match, its time zone is not
UTC+9 (KST/JST), it has already passed, or the line holds more than two dates.
A missing year is resolved to the date nearest to the time of delivery.

## Delivery safety

The ledger claim is taken once, before any send. The next layout is tried only
after Discord answers HTTP 400, which means it created no message. Timeouts and
5xx answers may have created one, so they are never resent and follow
[delivery recovery](delivery-recovery.md).

## Reviewing recorded choices

`layout` holds the latest observation per community item (not per destination).
It records `analysis` (success/failed), `plan` (usable/unusable/not_attempted),
and `trials` (which layouts fitted Discord's limits and why not) before sending,
then the final `outcome`. `sent` means the primary, overflow and final ledger
checkpoint all completed. `uncertain` states which phase failed, and
`primary: accepted` may coexist with a failed overflow or checkpoint. A pending
or missing outcome is not delivery evidence. The per-source
`muel_youtube_deliveries` ledger remains the authoritative destination-level
record. Metadata write failures are warnings, never resend triggers. In shadow
mode the actual payload remains fixed, even when adaptive plans are usable.

```sql
select created_at, channel_title, title, metadata->'layout' as layout
  from public.muel_youtube_items
 where kind = 'community_post' and metadata ? 'layout'
 order by created_at desc limit 50;
```

## Exact Home pilot and /위키

Use server-only `DISCORD_ADAPTIVE_HOME_ENABLED=true` with the already provisioned
`MUEL_MEMBER_LEFT_HOME_GUILD_ID` and `MUEL_MEMBER_LEFT_HOME_CHANNEL_ID`. Both
must match the previously approved Home constants and the **actual** interaction/delivery destination. An otherwise valid but unapproved configured pair fails closed. Missing/malformed IDs
fail closed; a DM, other channel or other guild never enters this override.
The global `DISCORD_ADAPTIVE_LAYOUT` is `on` in production since 2026-12-31, so
eligible community posts try the adaptive card first, in any channel, and use the
fixed card when no adaptive plan is usable or Discord refuses it. While it is `on`,
this pilot changes only /위키. Keep `DISCORD_COLLAPSIBLE=false` and Components V2 enabled. With IDs configured but pilot disabled, wiki plans
are shadow-built, not sent. Set the pilot flag to false to roll back the
pilot; this does not turn off community cards while the global value is `on`.
Explicit global `off` disables both.

Home YouTube community deliveries may use adaptive (non-collapsible) cards.
Only Home /위키 detailed pages test native Collapsible for the existing bounded,
sanitized excerpt. Search consent, ephemeral reply, exact owner/message/revision,
source links, attribution and table previews remain unchanged. A definite HTTP
400 falls back to the original fixed layout in the same ephemeral message;
other errors never trigger a layout resend. No new model calls or source data
are sent, and no privacy hold setting changes.

Each community outcome is logged with mode, usable trials, component/text size
and final verdict (counts/enums only), independent of the latest-item cache.
Wiki logs distinguish planned usability, actual fixed/collapsible and definite
refusal fallback vs uncertain edit. No raw search terms, text, IDs, or URLs are
added to these new outcome logs; legacy community renderer warnings are unchanged. A successful API response does not prove client rendering:
operator Home live verification is still required.
