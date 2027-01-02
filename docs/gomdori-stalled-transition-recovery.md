# MUE-53 stalled transition: observation and recovery contract (draft)

## Proven source boundary (d51e5de8)
The scheduler claims an expired phase by setting ended_at before calculation. The night branch consumes deferred actions, writes player counters/alive state, inserts public/private events, and updates match engine state as separate DB calls. The morning branch may consume eclipse/extendNight, revive two players and eliminate Mizlet. Vote may consume counters before writing the final verdict; verdict may decrement an execution shield or eliminate the candidate before durable verdict summary. Re-running can repeat shields, consumption, and events. A subsequent phase insert, status update, and phase_started event are also three independent calls. Terminal game_ended is inserted **after** winner/status changes. No current marker proves that every effect was committed. A timeout after ten seconds is not a fence: the original request may still be running.

The new RPC only observes, in a consistent statement snapshot, up to 20 active matches ordered by internal UUID. It never examines actions, player role/faction/engine_state, event payload, or chats. It has no automatic caller, cron or notification and stores nothing. Pagination is keyset-based and reports has_more; it is not a single global snapshot across pages. A transition may be in flight, even when older than 30 seconds. ALIGNED_NOT_PROOF means one open phase aligned with match status and no aged missing start-event signal; it is not proof of effect correctness. NO_PHASE, MULTIPLE_OPEN, CLOSED_NO_OPEN, OPEN_STATUS_MISMATCH and START_EVENT_NOT_OBSERVED are review candidates only, not permission to resume or abort. Recent closed phases are separated from aged candidates. Terminal status is intentionally excluded; this RPC cannot validate winner/event atomicity or identify dropped terminal events. Sample internal identifiers must stay in authorized operational context; no public logs.

## Future safe continuation design (not implemented)
1. Build pure phase-result plan from a revision-bound snapshot with exact phase ID, status, roster and accepted action set. No external/provider effects.
2. Claim+commit a guarded transaction (one owner/phase constraint, expected prior status/revision, no terminal transition, no concurrent new phase), applying every effect, result events, and a durable publication intent together. Store only necessary plan/digest; avoid extra retention of player data. All error checks, including existing ignored deduce lookup failure, become required. A commit-ack ambiguity must be resolved by reading the exact unique checkpoint; absence does not prove that a pre-existing legacy phase had no effects.
3. Publish successor row + match status + event atomically using checkpoint ID/token, expected revision and terminal recheck. Repeated invocation returns the same successor/event, never executes result effects again. If no compatible committed checkpoint, stop with explicit AMBIGUOUS_PARTIAL_EXECUTION; never guess result, advance mechanically, replay partially applied effects or automatically abort.
4. Terminal transitions need the same atomicity for winner/status/end event. Existing abandon sweep is separate policy and is not changed by this draft.

### Required failpoints before authorizing any recovery
- Crash before claim: normal single claim.
- Crash immediately after legacy ended_at, before computation: ambiguous; no replay until a new atomic contract proves zero effects.
- Crash between counter/role writes and events: ambiguous, never advance or recalculate.
- Transaction fails before checkpoint commit: no partial effects under new atomic contract, retry only revision-matched operation.
- Commit succeeds but response is lost: read exact checkpoint and digest, no result replay.
- Crash after committed effects+intent but before atomic publication: retry publication only.
- Publication transaction fails after phase insert/status/event write: entire transaction rolls back; checkpoint remains.
- Publication acknowledgement lost or concurrent retry: exactly one new phase and start event, status consistent.
- Terminal or different/newer phase/revision appears: reject publication, never reopen.
- Existing role privacy and concurrent match-start/roster changes remain separate blockers. No new authorization for production/operational SQL.

## Verification
The isolated Postgres fixture checks classification, explicit ACL under permissive default privileges, read-only/no notification behavior, and bounded pagination. It does not claim actual live stalled match repair, provider behavior, Discord screen, or the proposed future write contract. No production migration, API call, merge or deployment performed.
