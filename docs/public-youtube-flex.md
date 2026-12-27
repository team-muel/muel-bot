# P2 public YouTube/Flex backlog contract — dormant

Read-only source review of `youtubeMonitor.ts` and `youtubeCommunityEditor.ts`:
the current post's AI edit happens before the delivery claim, send and cursor
advance (3-minute source-row deadline; regular tick about 5 minutes).
Do not introduce Flex/Batch latency into that path. Private DM subscriptions
share the monitor. A cached `muel_youtube_items` row is keyed by item kind
and YouTube ID and does not by itself prove approved, public, nonpersonal
provenance. No production source count or eligibility was asserted.

`publicYoutubeFlex.ts` is pure, disconnected mock-only infrastructure for a
**post-delivery, age >=24h** optional public recap. Only an authorized and
reviewed allowlist of exact official channel IDs, verified public channel/post
URL and matching content hash, verified already-delivered public receipt and
nonpersonal review bound to that same hash can qualify. The proof fields are
not a verifier: a future trusted provenance adapter must produce them, never
accept claims from untrusted requests. Extra fields (user/guild/recipient IDs,
DMs, comments, private data) reject; regex checks are conservative, not a
substitute for review. Source text alone plus fixed instructions is sent to
the mock adapter. No user context, cache, cursor, ledger, Discord side effects.

REQUIRED before connecting a real API: reviewed durable lease/attempt ledger,
approved fixed source inventory, trusted provenance adapter, approved budget,
authenticated Tier/quotas, exact provider actual usage accounting, output
schema and factual review, and operational kill switch. There is no live
adapter, runtime import or automatic trigger. The process-local scaffold
demonstrates concurrency 1, explicit job/token budgets and 900s timeout ceiling
with actual AbortSignal; a timed-out request holds the slot until the adapter
settles and becomes ambiguous. Ambiguous/failed/tier mismatch never reruns,
falls back to Standard, or applies a result. Local in-memory reservation is
demonstration only, not restart-safe or authoritative billing. Results require
manual review, never send/update delivery or cursor. Do not change general
worker deadlines or AI-Q/DM lanes. No production migration or calls.

Official docs checked 2026-12-27: [Flex](https://aistudio.google.com/docs/flex-inference)
is preview, best effort, recommends allowing a long patience window. Unsupported
model/tier can bill as Standard; permit only the reviewed model
`gemini-3.5-flash-lite` and check actual returned tier and model before accepting
results. If the provider cannot attest actual tier, stop; checking a local
request field is not billing evidence. Price for paid Standard $0.30 input,
$2.50 output per million tokens (thinking included), Batch/Flex $0.15/$1.25
[price table](https://aistudio.google.com/docs/pricing#gemini-3.5-flash-lite).
Flex has no free tier. No actual account quotas verified. No model/paid usage
or real source access in tests.

## Source verification and durable claim prototype (isolated only)

Read-only production schema inspection (2026-12-27) verified current `sources`
has user/guild/destination IDs and URL, `muel_youtube_items` has mutable
source ID, YouTube channel, description and URL, and `muel_youtube_deliveries`
has source/item IDs, destination, status, receipts and delivery time. There is
no independently verified public destination field or delivered content hash.
Therefore **zero records have been proven eligible**, not a claim that zero
eligible records exist. No production row bodies or IDs were queried.

`publicYoutubeFlexResolver.ts` isolates a server-owned trusted review reader:
only opaque review IDs accepted, missing/invalid/revoked evidence fails closed.
Its reader has no production implementation. The PostgreSQL17 test-only
`tests/regression/public-youtube-flex-schema.sql` illustrates the required
actual joins and separate authority. It refuses any DB named other than
`flex_contract_test`, creates synthetic representations of inspected columns,
and remains OUTSIDE `supabase/migrations`; do not install in production.
Review authority, separate from worker, records approved official channel,
exact source URL/id, independent public destination and nonpersonal decision,
verified delivered content revision hash, receipt hash/delivery time and expiry.
Existing cache alone is insufficient, no evidence can be manufactured from it.
Resolver checks all fields, DM-source exclusion, current content/receipt
revision, active source, policy/expiry/revocation; emits only public post
fields, no destination/owner IDs or receipts. Worker must still apply the TS
nonpersonal/shape gate before any future processing.

The isolated durable claim fixture uses a private schema, nonlogin owner,
RLS plus explicit ACL revocation even with broad default grants, worker-only
narrow functions and separate reviewer-only policy/approval writes. Transaction-
serialized reserve independently checks current proof and configured caps; UTC
daily job/reserved token sums persist, dedupe by public URL/revision/model/prompt,
one outstanding reservation and idempotent finalize. Ambiguous rows remain
blocked; no automatic release/retry or provider calls. Budget is a conservative
local token reservation, not actual billing. A real rollout would require
reviewed durable production migration, verified distinct roles (not generic
service role), secure evidence issuance and revocation workflow, source/receipt
proof and revalidation right before provider send, approved budget plus exact
usage tracking and actual response tier, a real cancellation reconciliation and
operator disposition path. None exists yet; these tests cannot establish
actual data eligibility or model behavior. Synthetic Postgres fixture only.

### Privacy quality target (Lumo)

[Proton Lumo's explanation](https://proton.me/support/lumo-privacy) and
[privacy policy](https://proton.me/lumo/privacy-policy) describe minimized
collection, content deletion after processing, zero-access encryption for
saved history, and optional sharing/feedback exceptions. We aspire to
purpose-bound processing and no raw content logs. The P2 prototype keeps
only metadata/hash in review and attempt tables, limits review validity to
24 hours, and requires current approval immediately before mock execution and
again before accepting results. The durable recheck RPC returns only a boolean;
revoked/expired/changed proof rejects finalization. The existing cache is
outside this scaffold; a real provider request can entail processing and
retention we cannot control. No assertion of Proton-equivalent no-logs,
zero-access, no-training, or actual deletion by Gemini is made. A production
rollout requires verified processor terms and retention configuration, review
purpose and sharing boundaries, raw input/output TTL and deletion enforcement
including all queues/logs, and explicit approval. Neither this mock nor the
SQL fixture enables or stores external raw results.

**Additional activation gate — immutable one-shot evidence binding.** The
prototype dedupes by URL/content hash/model/prompt and rechecks current reviewed
evidence. A production attempt must also persist the exact immutable review
revision (including channel/source identity, verified public destination and
delivery receipt/revision, allowed purpose, approval time and expiry) at claim.
Reviews used for an attempt must be versioned, with revocation monotonic and
no in-place repurposing or reapproval of a consumed proof. Recheck that same
binding before send and result acceptance; a new approval cannot revive a
revoked/ambiguous attempt or change its recipient/purpose. This lifecycle is
not yet implemented in production, and fixture reviewer writes are not a
substitute for authenticated evidence issuance. Until a separately reviewed
durable one-shot mapping exists, no live adapter or actual queued task may be
enabled.
