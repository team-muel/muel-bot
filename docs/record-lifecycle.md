# Privacy hold and delivery changes

The Gateway accepts explicit mentions, replies, commands and direct messages. The limited model request has only current text and a client handle. It skips persisted context, personalization, tools, grounding and fallback providers. The separate operator DM integration and the single configured Archivist guild keep their own controls. Rolling papers no longer have a public browse or publish path. Previously posted Discord messages are unaffected.

## Release order

1. Release the privacy hold first. Confirm the deployed commit in Render and check health and readiness. Verify the notice via a direct mention if command registration is off. Keep the existing command registration switch unchanged outside a deliberate rollout.
2. Apply the direct note cleanup migration and the archive rich payload migration before this application revision. Both can be replayed. Neither scans or deletes historical rows at install time. The new archive RPC is required. A missing RPC is an error so workers can retry without advancing the cursor.
3. Release the Bot changes and the matching Tree personal records UI. Verify the two services with separate test identities. Do not use real conversations for testing.
4. Roll back application callers first if needed. Keep the hold. After callers are gone, the new archive RPC can be dropped. Removing the note trigger stops cleanup of future explicit deletes. It cannot restore previously deleted data.

## Boundaries

- Direct memo deletion removes matching owner and source nodes. The standalone ingestion entry is removed only if its exact link, content and origin agree and no other reference remains. Embeddings follow the foreign key cascade. Ambiguous copies, exports and backups need separate review.
- Archive rich payloads use one transaction and a consistent parent lock order. A stale snapshot or tombstoned parent is skipped. The parent message and attachment writes are separate operations. This change does not promise atomicity across them.
- The Discord thread fallback runs only if opening the thread fails. Once delivery starts, a partial send must surface as a failure. The YouTube ledger continues to own replay and reconciliation.

## Verification

Run npm ci, npm run typecheck, npm run build and DISCORD_BOT_TOKEN=smoke-test-dummy npm run test:smoke. With @electric-sql/pglite@0.6.3 available as a test-only dependency, run node tests/database/run.mjs. This uses disposable fixtures, replays both migrations twice and checks isolation, retry, rollback and grants.

The hold remains independent of the product settings. Restoring automatic processing requires verified server boundaries, user choices, retention and erasure procedures. Neither the hold nor these migrations purge old chat history.
