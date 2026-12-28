# Attachment and YouTube delivery recovery

This change addresses MUE-120 and MUE-44. A scheduled tick, a delivery claim,
and a complete external delivery are separate events.

## Rollout order

1. Keep attachment copying **disabled** for the first deployment. This release
   changes the default from continuous copying to disabled. Message ingestion,
   backfill, and the other Archivist functions remain independently enabled.
2. Review and apply only `20261206070000_attachment_copy_retries.sql` and
   `20261206071000_youtube_delivery_receipts.sql` to the intended project.
   These are additive changes; they preserve attachment keys and historical
   claims. The first migration also creates the service-role-only canary claim
   ledger. Existing delivery timestamps remain historical claim evidence only.
3. Deploy the corresponding application commit after both migrations succeed
   and `ARCHIVE_ATTACHMENT_COPY_MODE=disabled` has been verified for every
   instance. An explicit old `continuous` setting overrides the new default.
   The existing Render service deploys from `master`; merging starts a rollout.
4. Verify the deployed commit and `attachmentCopy.mode=disabled`, and that all
   old/continuous processes have exited or drained before authorizing a canary.
   An old deployment does not understand the new switch; setting it alone
   cannot stop an already running old worker. Then follow the bounded trial
   procedure below, or retain disabled mode pending a broader decision.
5. No production
   migration, deployment, or test Discord message was performed during patch
   preparation. Any canary that sends a Discord message needs an approved
   destination and payload.

### Attachment copy modes

`ARCHIVE_ATTACHMENT_COPY_MODE` is read at process startup. Missing means
`disabled`; any invalid mode or canary configuration stops this worker with
an observable error. It never falls back to continuous copying.

| Mode | Actual boundary |
| --- | --- |
| `disabled` (default) | No attachment copy client, target query, download, upload, or timer is started. Other Archivist work continues. |
| `canary` | One explicitly selected, persistently claimed run; no continuous backlog query, timer, automatic retry, or fallback. |
| `continuous` (explicit only) | Immediate first batch, up to 25 eligible rows per batch, then repeated ticks (default 30 seconds between batches). No total file/byte cap: the entire eligible backlog and future rows may be copied. |

The old interval setting changes only the delay after a continuous batch;
`ENABLE_ARCHIVE_BACKFILL=false` does not pause copying. Do not remove storage
credentials to control copying: primary `ARCHIVE_OBJECT_*` values have legacy
`NCP_*` fallbacks. Use the explicit mode without disabling message ingestion.
There is no hot pause endpoint: changing a mode requires restarting/deploying
the process and verifying the old worker has stopped.

### Bounded canary, then stop for a separate decision

1. In disabled mode, select and approve exact `archive.attachments.id` values
   and the existing destination bucket/access scope. Inspect only metadata to
   select known-size files. No automatic first-page or unknown-size substitute
   is allowed. The order in the approved ID list is the processing order.
2. After approval, configure **one new run ID**, mode `canary`, and these limits:

   | Setting | Recommended first trial |
   | --- | --- |
   | `ARCHIVE_ATTACHMENT_CANARY_RUN_ID` | A new approval-specific name, 1–80 letters/digits/periods/underscores/hyphens, starting with a letter or digit |
   | `ARCHIVE_ATTACHMENT_CANARY_IDS` | The explicitly approved comma-separated attachment IDs, at most 3 |
   | `ARCHIVE_ATTACHMENT_CANARY_MAX_FILES` | `3` (default; validation permits only 1–5) |
   | `ARCHIVE_ATTACHMENT_CANARY_MAX_BYTES` | `10485760` = 10 MiB (default and maximum; may be reduced) |

3. Restart/deploy the already-reviewed version with that configuration only
   after verifying no continuous worker remains. This run claims its ID in
   `archive.attachment_copy_canary_runs` **before any attachment request**.
   Duplicate claims and claim errors make no attachment requests. A crash,
   restart, uncertain completion, or second instance cannot reuse the claim.
4. Observe the completed result and object keys. `attachmentCopy.running=false`
   with `mode=canary` means this one-shot worker stopped; `lastCanary` reports
   attempted/copied/failed, `bytesRead`, `bytesUploaded`, and skipped IDs/reasons.
   The database result is durable. A missing completion means reconcile the
   specific run; it is not permission to delete the claim or retry automatically.
5. Return the mode to `disabled` for subsequent deployments. A failed/skipped
   file remains pending with its source metadata. Neither it nor any of the
   other pending rows will be selected in the background by canary mode.
   A new run ID or explicit `continuous` mode requires a separate decision.

Unknown/invalid sizes and sizes exceeding the remaining allowance are skipped
**before source download**, with reasons retained. Each attempted file consumes
one file slot even if it fails. Response `Content-Length` is an early rejection
check, never the enforcement mechanism. Native byte-stream reads request no
more than the remaining byte allowance; an oversized/mismatched body is stopped
and not uploaded. Failed responses and expired-URL refresh responses consume
the same cumulative allowance. A response without bounded byte-read support
fails closed. If the allowance is exhausted before EOF can be proved, the run
does not probe an extra byte; even a file ending exactly at the limit may fail.
Select files comfortably below 10 MiB rather than promising an exact-fit copy.

The **10 MiB bound is application response payload consumed across this run**,
including failures, with successful upload payload no larger than that bound.
The S3 client performs at most one PUT attempt per selected file; its automatic
retries are disabled for canaries. HTTP/TLS overhead, transport prefetch/buffers,
Discord message-refresh metadata, provider operations, storage retention, and
separate verification reads are not a money or total network-traffic hard cap.
Do not describe this as a fixed maximum bill. A key/metadata check establishes
less than a full retrieval test; scope any additional retrieval separately.

```sql
select run_id, guild_id, attachment_ids, max_files, max_bytes,
       claimed_at, completed_at, result
from archive.attachment_copy_canary_runs
order by claimed_at desc
limit 5;
```

Stopping attachment copying does not stop YouTube or other bot automations.
Their operational scope must be handled separately. No production settings,
credentials, service state, migrations, or message delivery were changed while
documenting these controls.

## Attachment copies

A stale Discord URL now triggers an uncached, forced message fetch. An existing
attachment ID must match exactly: a different file with the same name is not
an acceptable substitute. Cross-guild source reads are rejected.

Failures persist `copy_attempts`, `copy_last_attempt_at`, `copy_next_attempt_at`,
and `copy_last_error`. In continuous mode, retries back off from one minute up to one day. New
unattempted rows remain eligible while failing early rows wait, including after
a restart. Successful object writes still use the same deterministic key.
`attachmentCopyStatus.lastBatch` reports attempted/copied/failed separately;
`lastCompletedAt` means the batch ended, not that all copies succeeded.

```sql
select count(*) as total,
       count(stored_object_key) as copied,
       count(*) filter (where stored_object_key is null) as pending
from archive.attachments;

select id, copy_attempts, copy_last_attempt_at, copy_next_attempt_at, copy_last_error
from archive.attachments
where stored_object_key is null
order by copy_next_attempt_at nulls first, id
limit 25;
```

The patch does not prove that the configured object-storage target accepts
uploads; confirm a stored key and retrieval within the explicitly approved
operating scope above. A source deleted from Discord remains an explicit failed item, not a recovered
file. Do not relabel it as copied or delete its metadata to make a count fall.

## YouTube delivery ledger

| State | Meaning | Automatic resend |
| --- | --- | --- |
| `legacy_claimed` | Old code reserved the item before sending; completion unknown | No (settled as `skipped` when next seen) |
| `pending` | One caller owns the claim; complete delivery is not established | No |
| `uncertain` | A send or receipt checkpoint failed; saved receipts identify known sends | No |
| `delivered` | Every required root/overflow send returned a receipt and completion was saved | No |
| `skipped` | Deliberately not sent (operator decision, or a legacy claim settled automatically); `delivered_at` stays null | No |
| `released` | Discord refused every send attempt with HTTP 429 (historical rows: proven absent after a restart) | Yes, when the block ends, if it is still the item being sent (re-claimed as `pending`) |

Only `delivered` and `skipped` may advance a source cursor when a claim already
exists. The old reserve-then-send code was at-most-once, so when the monitor
meets a `legacy_claimed` row it marks it `skipped` with a `last_error` note,
queues one operator DM (`ops_outbox`, kind `youtube_legacy_skip`), and moves on
to the next item instead of blocking the source. It never re-sends that item.
To skip one stuck item by hand (for example a `pending` claim you have checked
is absent and do not want sent):

```sql
update public.muel_youtube_deliveries
set status = 'skipped', last_error = 'operator skip: <reason>'
where source_id = <id> and youtube_id = '<youtube id>' and status <> 'delivered';
```

A video payload is constructed before reserving its delivery; local render failures
therefore leave no pending claim, and the next scheduled tick may try again. The
community path already composes its messages before claiming. Once a Discord send
has been invoked, a rejected promise, timeout or empty receipt is not sufficient
proof of a definitive refusal (the REST client may have made earlier attempts).
Those claims remain uncertain and cannot be automatically replayed.

### Discord blocks this host's address

On 2026-12-26 and 12-27 Discord answered every REST route from the Render host
with HTTP 429, about one hour of `Retry-After` and no rate-limit headers. Five
such hours were logged in two days; the deliveries claimed inside them all
finished within seconds of the block ending (up to 46 minutes late). Free and
standard Render services share outbound addresses, so another tenant's traffic
can cause this. The response does not say who caused it: compare
`ownInvalidRequestsLast10Minutes` in the `[discord] REST blocked for this host`
log with Discord's limit of 10,000 invalid requests per 10 minutes.

While a block is known the monitor does not claim, edit or send anything; the
source shows `deferred_discord_block`. If the send itself discovers the block,
the claim becomes `released`, because a 429 is a definite refusal. A send whose
earlier attempt timed out or got a 5xx stays `uncertain`. The monitor runs again
two seconds after the block ends. This makes a block safe across restarts; it
does not shorten it. That needs a different outbound address.

### Claims orphaned by a restart

A Discord send can remain in flight long after the row deadline. Process age is
not a distributed sender lease; a restart or rolling deployment alone cannot
prove that an earlier send is dead or missing. Once a new process has run for
5 minutes, each tick
scans a rotating page of up to 5 pending claims made before this process
started, excluding rows with receipts from recovery. A process-local keyset cursor (claim time, source ID, item ID)
wraps to the start so oldest inconclusive/partial claims do not permanently
hide later ones, even as previously scanned rows settle. It checks each eligible claim by reading the real delivery channel for the bot's own message that
carries the item, from one minute before the claim, up to 500 messages.
Reconciliation uses the immutable claim channel ID, refuses missing or changed
destinations and mismatched guild/DM owner scope, and never creates a DM to look
for old receipts. Future claims save the actual resolved channel ID. Updates
condition on the original claim, target and still-empty receipt array; a late
receipt wins over an orphan release:

- exact guild video/Shorts card found (same immutable channel, bot author,
  canonical YouTube URL, video-card footer and link button; bot has ViewChannel
  and ReadMessageHistory): `delivered` with those receipts; not resent;
- private, community or unknown delivery: left `pending` for operator
  reconciliation without attempting history reads. A root message alone cannot
  prove required overflow, and historical private targets can be unproven;
- absent or inconclusive: left `pending` for the operator. Missing history
  permission may return an empty page, and deletion or delayed sends mean that
  even readable empty history never proves non-delivery. No automatic release.

Each confirmed recovery queues one operator DM (`youtube_orphan_recovered`).
Previously released rows retain their state contract; the reconciler no
longer creates new released rows on missing messages. Claims with saved
receipts and `uncertain` claims are never touched automatically.

A stale-delivery notice uses only the ledger's actual kind, destination and
claim timestamp. Pending/uncertain notices require the configured age threshold;
a stale source error alone cannot create a synthetic "unknown" or "3 hours"
notice. A blocked legacy claim is looked up separately and must still be old and
unresolved. Video candidates now check the ledger before repeated watch requests
or metadata enrichment; confirmed deliveries advance the cursor and subsequent
items resume normally, while ambiguous claims still fail closed.

Ledger read/write failure blocks a new send. Each actual returned Discord
message ID and channel ID is checkpointed before completion. A failed overflow
chunk propagates an error; it does not trigger a duplicate inline continuation.
A successful earlier item remains in `sent` even if a later item fails. A
Supabase restriction stops new rows and drains already-started rows before
releasing the tick guard.

```sql
select status, count(*) from public.muel_youtube_deliveries group by status;

select source_id, youtube_id, status, claimed_at, delivered_at,
       message_receipts, last_error
from public.muel_youtube_deliveries
where status <> 'delivered'
order by claimed_at
limit 25;
```

This is deliberately not an automatic replay policy. Discord and Postgres do
not share a transaction. For a pending/uncertain/historical claim, reconcile the
specific source and Discord destination first. Confirm all expected chunks
before marking it delivered. If delivery is proven absent, an explicitly
approved retry may clear that one claim. If only some chunks exist, preserve
their receipts and arrange only the missing continuation. Never clear or replay
all historical claims. A process crash can leave `pending` for this same reason.

`lastTickStatus=error` now includes row failures instead of reporting success.
`lastTickFailed` and actual checked/sent counts describe the tick. Disabled
community monitoring is `disabled_community`; a scrape with no observable item
is `no_item_observed`, not proof that a source has no posts. Feed HTTP failures
remain errors. Weave records carry the root Discord message ID but remain an
independent best-effort index, not proof of delivery.

## Validation and rollback boundary

- TypeScript typecheck and the complete smoke test command set pass locally.
- Added behavioral regressions cover stale URL refresh, exact identity, retry
  fairness/checkpoints, claim errors, partial overflow, recorded receipts,
  partial success counts, Supabase restrictions, disabled/invalid controls,
  exact canary IDs, consumed-byte limits, and restart-proof canary claims.
- Both migrations were applied/reapplied to a local Postgres WASM fixture based
  on the observed production columns. Existing objects and historical claims
  survived. Canary run uniqueness, file/byte constraints, RLS, and service-role
  grants were verified locally. This does not replace a full Supabase migration-chain reset.
- The host blocks the `tsx` CLI IPC socket. Its smoke commands were run with
  `node --import tsx` instead; CI retains the repository's normal commands.

Keep the additive columns, canary claims, and receipt data on rollback. An older
application ignores the new copy mode and may restart continuous copying; do
not roll back into that behavior without the broader operating approval.
Do not re-enable the
old YouTube monitor against pending/uncertain rows without reconciliation: the
old implementation treats a claim as complete. Disable that monitor while
resolving a rollback; prefer a corrective forward release. There is no runtime
attachment-only pause control; use the verified operating boundaries above
without discarding pending metadata.
