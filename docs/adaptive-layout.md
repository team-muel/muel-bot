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

Both need `DISCORD_COMPONENTS_V2` to be `community` or `cards`. To go back, set
`DISCORD_ADAPTIVE_LAYOUT` to `shadow` or `off`; no migration or data change is involved.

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

`layout` holds the choice, then after delivery `trials` (each layout, whether it
fitted Discord's limits, and why not) and `outcome` (`sent` with the layout Discord
took and any it refused, or `uncertain`). `error` means the post could not be
analysed; the fixed card went out anyway. No `outcome` means the process stopped
before recording it.

```sql
select created_at, channel_title, title, metadata->'layout' as layout
  from public.muel_youtube_items
 where kind = 'community_post' and metadata ? 'layout'
 order by created_at desc limit 50;
```
