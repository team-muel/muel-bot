# Muel Bot Deployment Operations

Last updated: 2026-09-07

## Runtime Boundary

`muel-bot` is the always-on Discord Gateway process for Muel infrastructure.
It can host both the Muel bot client and the Gomdori launcher client, but that
is an implementation detail. Product identity stays separate:

- Muel: platform, assistant, hub, Weave, subscriptions, memory/context spine.
- Gomdori: separate product experience using Muel infrastructure; current app
  is Gomdori Mafia at `https://muel-tree.vercel.app/game`.

## Current Hosting Decision

Use Render for the Discord Gateway process and Vercel for the web app.

Do not move the current `discord.js` Gateway bot to Vercel Functions. Vercel is
appropriate for HTTP request/response handlers and webhooks, but not for a
process that must keep a Discord websocket open indefinitely.

Render Free web services spin down after idle time, which disconnects the
Discord Gateway clients unless an external monitor keeps the service warm.

Current no-cost operating mode used Render Free plus UptimeRobot hitting
`https://muel-bot.onrender.com/health` every 5 minutes. That is an MVP keep-warm
workaround, not the production target.

For production-grade operation, use an always-on Render instance type.
`render.yaml` now targets `plan: starter`.

## Required Render Service Settings

- Service: `muel-bot`
- Service ID: `srv-d7srr3ugkk3c73djc320`
- Type: Web Service
- Runtime: Node
- Build command: `npm ci && npm run build`
- Start command: `npm start`
- Instance type: `starter` or higher
- Health check path: `/health`
- Readiness check: `/ready`
- Auto deploy: commit-triggered deploys from the linked Git branch

### Switching the chat provider

The running service has been configured with `MUEL_CHAT_PROVIDER=groq`
since 2026-12-26. Boot healthchecks and two linked, live explicit Discord
DM responses on 2026-12-27 confirmed the operational prerequisite (#335);
the hold deliberately does not record per-question provider identifiers.
The deprecated MindLogic integration is no longer wired into the Node/Render
runtime. Explicit retired or unknown provider values fail closed: set a
supported provider before changing a deployment. Preserve the existing
privacy hold and `GROQ_FALLBACK_ENABLED` semantics.

The separate Gomdori Supabase Edge Function uses its own provider environment
and is outside this Render retirement. Do not infer removal of its credentials
or deploy changes to it from this PR; its LLM path and heuristic fallback
require separate review.

Required environment variables:

- `DISCORD_BOT_TOKEN`
- `DISCORD_APPLICATION_PUBLIC_KEY`
- `GOMDORI_BOT_TOKEN`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `GOOGLE_GENERATIVE_AI_API_KEY` or `GEMINI_API_KEY`
- `HUB_URL=https://muel-tree.vercel.app`

Optional tuning variables:

- `MUEL_AI_MODEL`
- `MUEL_CHAT_PROVIDER`
- `GROQ_API_KEY` and `GROQ_CHAT_MODEL` (chat replies use them only when `MUEL_CHAT_PROVIDER=groq`; the boot healthcheck probes them whenever the key is set)
- `MUEL_HEAVY_PROVIDER`
- `NVIDIA_ENABLED` (default `false`; NVIDIA NIM is skipped everywhere unless `true`, even with a key stored)
- `NVIDIA_API_KEY` (only read when `NVIDIA_ENABLED=true`)
- `NVIDIA_HEAVY_MODEL`
- `MUEL_EMBEDDING_MODEL`
- `MUEL_EMBEDDING_DIMENSIONS`
- `NVIDIA_MODEL`
- `YOUTUBE_MONITOR_INTERVAL_MS`
- `YOUTUBE_MONITOR_CONCURRENCY` (default `3`; shared by source checks, WebSub renewal, and lifecycle row updates)
- `JOB_WORKER_CONCURRENCY` (default `2`; bounds claimed-job fan-out)
- `YOUTUBE_FETCH_TIMEOUT_MS`
- `ENABLE_JOB_WORKER`
- `ENABLE_YOUTUBE_MONITOR`
- `ENABLE_HTTP_INTERACTIONS`
- `REGISTER_DISCORD_COMMANDS_ON_READY` (default `false`; enable only for a deliberate command-definition rollout, then disable again)
- `REGISTER_MUEL_MAILBOX_COMMAND_ON_READY` (default `false`; opt-in one-deploy Muel-only `/편지함` single global command POST/upsert; save `false` after verified registration)
- `MENTION_REPLY_TIMEOUT_MS`
- `GOMDORI_APPLICATION_PUBLIC_KEY`

### NVIDIA model availability (2026-12-27)

The previously listed DeepSeek V4 Flash hosted free endpoint is deprecated
([NVIDIA catalog](https://build.nvidia.com/deepseek-ai/deepseek-v4-flash?nim=hosted)).
Both example/Blueprint model defaults now use the already configured
NVIDIA fallback `z-ai/glm-5.3-flash` ([NVIDIA catalog](https://build.nvidia.com/z-ai/glm-5-3-flash/build)),
which supports the free prototype endpoint, function calling and structured
output. Actual Muel healthchecks: 13/13 GLM successes, 12.6–157s
(mean 80.2s), vs 13/13 Not Found errors for the **live** explicitly configured
heavy model `nvidia/nemotron-3-ultra-550b-a55b`. NVIDIA's catalog still
lists that Nemotron endpoint as available; this is evidence of failure on
Muel's runtime, not universal retirement.

The operator approved direct Gemini as the heavy primary on 2026-12-27 KST,
matching the previous effective NVIDIA-heavy-then-Gemini behavior but
avoiding the failing Nemotron attempt. Align the Blueprint and live nonsecret
settings narrowly: `MUEL_HEAVY_PROVIDER=gemini`,
`NVIDIA_HEAVY_MODEL=z-ai/glm-5.3-flash`, preserving the already identical
`NVIDIA_MODEL` value. Both NVIDIA model IDs are identical, so one ordinary
GLM healthcheck suffices. GLM stays the existing optional NVIDIA fallback,
not the user-facing heavy primary: the 15-second mention deadline is shorter
than most observed GLM healthchecks. A healthcheck green does not prove
interactive speed. No full Blueprint sync, paid endpoint, new provider,
increased quota, secret change or privacy-hold release is implied.

Never print raw token values in chat, docs, logs, or screenshots.

Supabase Fair Use `402` responses activate a process-wide circuit breaker. Database-backed pollers and telemetry writes pause for 60 seconds initially and back off exponentially to 15 minutes; Discord mention replies degrade to stateless mode. The job worker, prompt overlay loader, and Archivist share recovery probes, and Archivist automatically retries initialization after the circuit closes. Inspect `/ready` fields `supabaseRestriction.nextProbeAt`, `jobWorker.currentDelayMs`, and `archivist.retryScheduled`; restarts reset the in-memory backoff.

## Current Health Checks

Use these checks after every deploy:

```powershell
Invoke-RestMethod https://muel-bot.onrender.com/health
Invoke-RestMethod https://muel-bot.onrender.com/ready | ConvertTo-Json -Depth 6
Invoke-RestMethod https://muel-bot.onrender.com/ | ConvertTo-Json -Depth 6
npm run typecheck
```

Supabase migrations, Edge Functions, and cron operations use
`docs/supabase-operations-playbook.md`. Follow that playbook when a change
touches `supabase/migrations`, `supabase/functions`, `pg_cron`, `pg_net`, or the
Gomdori `mafia` schema.

Expected runtime shape:

- `/health` returns `200 OK` when Muel and the configured Gomdori client are connected to Discord. Unexplained disconnections or pending logins return `503`. During an explicit Discord `Retry-After` interval it returns HTTP 200 with `ok: false`, `waitingForDiscord: true` and retry deadlines, so Render preserves the waiting process instead of repeating blocked login requests. This is process health, not command readiness.
- `/live` returns `200 OK` whenever the HTTP process is alive; do not use it as the Render deployment health check.
- `/ready` returns `200` when ready, `503` with `degradedReasons` when not.
- `/discord/interactions` is configured only when HTTP interactions are intentionally enabled.
- `/` and `/ready` publish selected service flags, stable degradation reasons and counters with caching disabled. Use the Render deployment record for the commit and restricted logs for connection details. Unknown routes return 404.
- Use the exact path `POST /admin/reregister-commands` with the header `Authorization: Bearer <MUEL_ADMIN_TOKEN>` for authorized manual registration. Never put the token in a URL.
- While the privacy hold is active, explicit text questions use only the configured chat provider. An unavailable provider can interrupt replies. Check the selected provider and its quota before rollout. Automatic Weave copies and shared video cache writes are paused. Verify YouTube delivery using the delivery ledger.

## 2026-09-05 Discord connection incident

The process stayed up with both clients at `wsStatus: 3`, no bot identity, and no login error. Gateway discovery diagnostics confirmed HTTP 429 for both clients with the same `Retry-After: 39832` seconds at 04:52 UTC. Thus server slash commands could not reach their handlers. The former unconditional `/health` concealed the outage. Shared egress throttling is possible, but the response alone does not establish who exhausted the limit. The command handler's separate DM support defect was fixed in #247.

Muel and Gomdori are small single-shard applications. Startup currently uses Discord's unauthenticated Get Gateway endpoint and a fixed single-shard adapter instead of Get Gateway Bot to avoid making the blocked authenticated discovery request during cold start. This is an operational workaround, not evidence that Discord session-start limits are irrelevant: the Identify allowance also applies to single-shard applications. Until the runtime preserves a real or deliberately conservative session budget, do not use repeated process restarts or reconnect cycles to bypass Gateway restrictions. The official `wss://gateway.discord.gg` URL remains the validated fallback. Other authenticated Discord REST routes are unchanged. Moving to a Render Pro workspace with dedicated outbound IPs is the infrastructure-level option if shared egress affects other Discord REST calls.

Command registration is disabled during ordinary startup. Existing global commands remain registered at Discord, so re-uploading the same manifest on every cold start only consumes REST capacity and used to block all runtime services behind the request. For **Muel-only** command-definition changes, either set `REGISTER_DISCORD_COMMANDS_ON_READY=true` for one deployment or call `/admin/reregister-commands` with the configured admin token, verify registration, then turn automatic registration off. For **Gomdori** command-definition changes such as `/게임`, `/도감`, or the Primary Entry Point, `/admin/reregister-commands` is not a valid rollout path because that endpoint currently registers Muel commands only. Use `REGISTER_DISCORD_COMMANDS_ON_READY=true` for one deliberate deployment, verify the Gomdori manifest after the configured Gomdori client reaches ready, then disable automatic registration again. Note that this flag is not Gomdori-scoped: when both bot tokens are configured it also runs `registerMuelCommands` on the Muel client's ready event (`src/index.ts`), which re-uploads Muel's global and owned-guild manifests and runs legacy cleanup — a cross-product external write. A failure on that Muel side marks `/ready` degraded. Treat a "Gomdori-only" rollout as a rollout of both manifests and verify the Muel manifest as well; there is currently no registration path scoped to a single product. YouTube monitoring, jobs, and Archivist now start before any optional registration request.

### Single-command Muel mailbox rollout

For the approved `/편지함` command only, leave
`REGISTER_DISCORD_COMMANDS_ON_READY=false` and set
`REGISTER_MUEL_MAILBOX_COMMAND_ON_READY=true` for one deliberate deployment.
The Muel ready hook posts exactly the approved BOT_DM manifest to Discord's
global command endpoint (single command upsert), preserving all other commands
and never touching Gomdori, guild commands or legacy cleanup. Verify the
`[discord] mailbox command registered` log (name, BOT_DM context, optional
string action option with exact 보기/켜기/끄기 choices). A response mismatch is a failed/unverified registration.
Save the narrow flag back to false after verification; no restart is needed to
disable this one-time ready hook for future deployments. Never enable both flags
for this narrow rollout. No secret values are read outside the existing client.
This does not change operator preference, privacy hold, or send a test DM.

## Known 2026-05-14 Finding

The bot was reachable after a cold request but needed about 27 seconds to wake.
That is the Render Free spin-up path, not a normal always-on bot state.

Render API confirmed the remote service still reports `plan=free` as of this
check. The remote health check path has been updated to `/health`.

UptimeRobot is already configured for `https://muel-bot.onrender.com/health`
with a 5-minute interval, so the current free-tier workaround is intentional.
Treat this as acceptable MVP/dev uptime, but not the same as a paid always-on
instance. If UptimeRobot is paused, rate-limited, or misses checks long enough,
the service can still sleep or recover through cold-start behavior.

The Gomdori client was logged in, but command registration reported:

```text
You cannot remove this app's Entry Point command in a bulk update operation.
Please include the Entry Point command in your update request or delete it separately.
```

The code now includes a Gomdori Primary Entry Point command in the bulk command
update. After the next Render deploy, confirm the root JSON no longer reports
that as `gomdori.loginError`.

## Escalation Rules

If the bot is offline:

1. Check `https://muel-bot.onrender.com/` and note cold-start latency.
2. Check the UptimeRobot monitor for pause state, interval, and recent incidents.
3. Check Render service state, latest deploy, and logs.
4. Confirm Render instance type or current keep-warm policy.
5. Confirm required env vars are present without exposing values.
6. Confirm both Discord applications still have valid bot tokens.
7. Run `npm run typecheck` locally before changing production code.
8. Redeploy through Git/Render after config or code changes.

If the bot must stay free:

- Keep UptimeRobot active against `/health` at a 5-minute interval or faster.
- Treat keep-alive pings as an MVP/dev workaround, not a production SLO.
- Convert only HTTP interaction/webhook surfaces to Vercel/Supabase Edge
  Functions.
- Keep Gateway-only features, such as message listeners and long-lived monitors,
  on an always-on host.


## Scheduled announcement local-day guard

The automatic announcement scheduler now claims by announcement id and local date, not the configured clock time. **Before merging to the auto-deployed branch**, apply `supabase/migrations/20261226233129_announcement_local_day_guard.sql` to the Muel project and verify that `muel_scheduled_runs_announcement_day_uidx` is a valid unique index on `(ref_id, left(occurrence_key, 10)) WHERE kind = 'announcement'`. This allows a legacy time-key worker and a new date-key worker to overlap without both claiming the same day. QOTD and its distinct explicit manual-confirmation keys are excluded. The existing exact-key constraint remains; 23505 followed by an absent exact-key lookup means a different worker already owns the day and no send is attempted.

Before applying, run a read-only duplicate check:

```sql
select count(*) from (
  select ref_id, left(occurrence_key, 10)
  from public.muel_scheduled_runs where kind = 'announcement'
  group by 1, 2 having count(*) > 1
) duplicates;
```

Stop if the count is nonzero or the index already exists with a different definition. The migration uses a bounded lock wait and creates no rows; on duplicates/lock failure, stop without deployment and never rewrite/delete historical ledger rows. Verify after applying by reading `pg_index.indisvalid`, `pg_index.indisunique` and `pg_get_indexdef` for this exact index. A legacy released/pending/failed time-key row conservatively closes that local day to new workers. No new permissions or data are required. Retain the index if rolling back the app: the old scheduler's exact-key lookup also skips a different-key uniqueness collision. Only remove the index through a separately reviewed rollback migration after confirming all date-key writers are inactive; removing it restores the same-day duplicate risk. Do not run live Discord test deliveries as a schema check.
