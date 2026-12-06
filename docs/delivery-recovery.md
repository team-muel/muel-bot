# Attachment and YouTube delivery recovery

This change addresses MUE-120 and MUE-44. A scheduled tick, a delivery claim,
and a complete external delivery are separate events.

## Rollout order

1. Review and apply only `20261206070000_attachment_copy_retries.sql` and
   `20261206071000_youtube_delivery_receipts.sql` to the intended project.
   These are additive changes; they preserve attachment keys and historical
   claims. Existing delivery timestamps remain historical claim evidence only.
2. Deploy the corresponding application commit after both migrations succeed.
   The existing Render service deploys from `master`; merging starts a rollout.
3. Verify the deployed commit, then inspect the rows below. No production
   migration, deployment, or test Discord message was performed during patch
   preparation. Any canary that sends a Discord message needs an approved
   destination and payload.

## Attachment copies

A stale Discord URL now triggers an uncached, forced message fetch. An existing
attachment ID must match exactly: a different file with the same name is not
an acceptable substitute. Cross-guild source reads are rejected.

Failures persist `copy_attempts`, `copy_last_attempt_at`, `copy_next_attempt_at`,
and `copy_last_error`. Retries back off from one minute up to one day. New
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
uploads; confirm a stored key and retrieval after the approved rollout. A
source deleted from Discord remains an explicit failed item, not a recovered
file. Do not relabel it as copied or delete its metadata to make a count fall.

## YouTube delivery ledger

| State | Meaning | Automatic resend |
| --- | --- | --- |
| `legacy_claimed` | Old code reserved the item before sending; completion unknown | No |
| `pending` | One caller owns the claim; complete delivery is not established | No |
| `uncertain` | A send or receipt checkpoint failed; saved receipts identify known sends | No |
| `delivered` | Every required root/overflow send returned a receipt and completion was saved | No |

Only `delivered` may advance a source cursor when a claim already exists.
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
  partial success counts, and Supabase restrictions.
- Both migrations were applied/reapplied to a local Postgres WASM fixture based
  on the observed production columns. Existing objects and historical claims
  survived. This does not replace a full Supabase migration-chain reset.
- The host blocks the `tsx` CLI IPC socket. Its smoke commands were run with
  `node --import tsx` instead; CI retains the repository's normal commands.

Keep the additive columns and receipt data on rollback. Do not re-enable the
old YouTube monitor against pending/uncertain rows without reconciliation: the
old implementation treats a claim as complete. Disable that monitor while
resolving a rollback; prefer a corrective forward release. Archive copy failure
can be paused independently without discarding pending metadata.
