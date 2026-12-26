# Muel Discord Bot

`muel-bot` is the Render-hosted Discord bot for the Muel Platform.

## Terms

- **Muel Platform**: the overall brand and product system.
- **Muel Discord Bot**: this repository, deployed on Render.
- **Muel Web App**: the separate `muel-tree` repository, deployed on Vercel.
- **Muel** handles explicit questions, private notes and YouTube subscriptions.
- **Weave** provides personal records through the separate web application.
- **Gomdori** runs a separate game with its own Discord client and match authority.

## Current behavior

Read [record lifecycle and deployment order](docs/record-lifecycle.md) before deploying. The privacy hold supersedes older memory and hub design notes.

- Use `/도움말` for examples, `/개인정보` or a direct mention with 개인정보 for the current notice, and `/ping` for connectivity.
- Direct questions use the current text. Automatic profiling, background note ingestion and hub replies are paused.
- `/메모` manages personal notes. `/롤링페이퍼` opens the recipient's own inbox.
- `/구독` manages YouTube videos and community posts. DMs remain owner-scoped. Discord overflow can continue inline when a thread cannot open.
- Exposes a tiny HTTP health endpoint required by Render Web Services.
- Exposes `/live` for process liveness, `/health` for Discord Gateway-aware deployment health, and `/ready` for detailed degraded/dependency readiness inspection.

## Environment

Required:

- `DISCORD_BOT_TOKEN`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`

Optional:

- `HUB_URL` — defaults to `https://muel-tree.vercel.app`
- `GOOGLE_GENERATIVE_AI_API_KEY` or `GEMINI_API_KEY` — enables AI mention replies
- `MUEL_AI_MODEL` — defaults to stable `gemini-3.6-flash` for the general Gemini generation baseline
- `MUEL_CHAT_MODEL` — optional mention reply lane; falls back to `MUEL_AI_MODEL`
- `MUEL_ROUTER_MODEL` — classification lane; defaults to cost-efficient `gemini-3.5-flash-lite`
- `MUEL_EXTRACT_MODEL` — structured extraction lane; defaults to `gemini-3.5-flash-lite`
- `MUEL_SUMMARY_MODEL` — community/YouTube summary lane; defaults to `gemini-3.5-flash-lite`
- `MUEL_HEAVY_MODEL` — optional escalation lane; falls back to `MUEL_AI_MODEL`
- `MUEL_VISION_MODEL` — optional image-bearing reply lane; defaults to `gemini-3.6-flash`
- `MINDLOGIC_API_KEY` — optional FactChat gateway key
- `MUEL_CHAT_PROVIDER=mindlogic` and `MINDLOGIC_CHAT_MODEL` — route the chat lane through MindLogic; production model `gpt-5.6-sol`
- `MUEL_CHAT_PROVIDER=groq`, `GROQ_API_KEY` and `GROQ_CHAT_MODEL` — route the chat lane through Groq; defaults to `qwen/qwen3.8-27b`. A key alone sends no user text to Groq
- `GROQ_DAILY_REQUEST_LIMIT` — local UTC-day dispatch budget, default 100; durable provider-wide quota is not measured. Every Groq HTTP dispatch attempt (including the boot probe, retry and failed request) logs only UTC day/count/limit; threshold warnings at 80% and 100%. Each process has its own counter, reset by a new UTC day or process restart. There is no persistent shared storage, DB migration or new external telemetry.
- `GROQ_FALLBACK_ENABLED` — defaults to `true`; `false` disables fallback. The existing privacy hold remains hard-coded and fail-closed: Groq calls stay on the selected provider, with count-only measurement and no local-cap rerouting. After an independently authorized hold release, normal Groq chat only can use direct configured Gemini for a local budget rejection, HTTP 429, or explicit structured unavailable-model code (`model_not_found`/`model_decommissioned` with HTTP 400/404). Other errors, including 5xx, auth, payment, ambiguous 404 and transport errors, fail without cross-provider fallback. At cap, if Gemini is unavailable or fallback disabled, the normal lane fails without dispatching Groq. No changes to provider selection or actual credentials are required by this patch.
- `MINDLOGIC_MODEL` — cross-provider gateway fallback; defaults to `gemini-3.6-flash`
- `MUEL_HEAVY_PROVIDER=nvidia` and `NVIDIA_HEAVY_MODEL` — route substantive turns through NVIDIA; production model `deepseek-ai/deepseek-v4-flash`
- `YOUTUBE_DATA_API_KEY` — optional. When set, Muel enriches detected videos with YouTube Data API metadata for better curation context and research prompts. Detection still uses `videos.xml`.
- `MUEL_EMBEDDING_MODEL` — defaults to `gemini-embedding-001`
- `MUEL_EMBEDDING_DIMENSIONS` — defaults to `768`
- `NVIDIA_API_KEY` and `NVIDIA_MODEL` — optional fallback provider, default model `deepseek-ai/deepseek-v4-pro`
- `ENABLE_JOB_WORKER` — defaults to `true`; `ENABLE_MEMORY_WORKER` is still accepted as a legacy alias
- `JOB_WORKER_CONCURRENCY` — maximum claimed jobs processed in parallel; defaults to `2`
- `ENABLE_YOUTUBE_MONITOR` — defaults to `true`
- `YOUTUBE_MONITOR_CONCURRENCY` — shared bound for source checks, WebSub renewal, and lifecycle row updates; defaults to `3`
- `ENABLE_HTTP_INTERACTIONS` — defaults to `false`
- `MENTION_REPLY_TIMEOUT_MS` — defaults to `15000`
- `AIQ_ENABLED` — toggles the "이 소식 더 알아보기" enrichment button. Default `true`.
- `AIQ_SERVER_URL` — base URL of the AI-Q research backend (e.g. https://aiq-...run.app). Button replies with "backend not configured" when unset.
- `AIQ_AUTH_TOKEN` — shared bearer token forwarded to the AI-Q proxy front. Set to whatever the front-proxy checks.
- `AIQ_POLL_INTERVAL_MS` / `AIQ_POLL_TIMEOUT_MS` — worker polling cadence for AI-Q job status. Defaults: 5s / 2700s (45 min).
- `AIQ_DEFAULT_AGENT_TYPE` — `deep_researcher` (default) or `shallow_researcher`.
- `AIQ_TOPIC_MAX_CHARS` — cap on topic string sent to AI-Q. Default 2000.
- `DISCORD_APPLICATION_PUBLIC_KEY` — required when `ENABLE_HTTP_INTERACTIONS=true`
- `GOMDORI_APPLICATION_PUBLIC_KEY` — optional second signature key for Gomdori HTTP interactions

When Supabase returns its Fair Use `402` restriction response, the runtime opens a shared circuit breaker. Database-backed background work and telemetry writes pause for an exponentially increasing delay (60 seconds up to 15 minutes), while mention replies continue in stateless mode. The job worker, prompt overlay loader, or Archivist can close the circuit after a successful probe; Archivist retries without a process restart. `/ready` exposes the restriction and next probe time.

Archivist (optional; setting `OWNED_GUILD_ID` enables it):

- `OWNED_GUILD_ID` — the single operator-owned guild accepted by every archive handler
- `ARCHIVE_SALT` — stable HMAC secret for pseudonymous author grouping; never rotate it
- `ARCHIVE_ENC_KEY` — AES-256-GCM key (32 bytes as hex, base64, or UTF-8)
- `ARCHIVE_POLICY_URL` — Notion transparency page linked by the guild-only `/정책` command
- `ARCHIVE_PERSONAL_TOKEN` — separate bearer token for owner-only, read-only REST/MCP access; rotate without changing archive encryption keys
- `ENABLE_ARCHIVE_BACKFILL` — defaults to `true`; walks every message-capable channel to its first API-visible message and records the full channel/category registry
- `ARCHIVE_OBJECT_ACCESS_KEY`, `ARCHIVE_OBJECT_SECRET_KEY`, `ARCHIVE_OBJECT_ENDPOINT`, `ARCHIVE_OBJECT_BUCKET`, `ARCHIVE_OBJECT_REGION`, `ARCHIVE_OBJECT_FORCE_PATH_STYLE` — optional S3-compatible attachment mirror. This is provider-neutral (for example R2/B2/S3/MinIO); legacy `NCP_*` variables remain accepted only as migration aliases.
- Stored Discord attachment URLs are not treated as durable objects. When a signed CDN URL has expired, the mirror worker refetches the source message to obtain a fresh URL before copying it.

### Archivist database preflight

The `archive` schema must be listed in **Supabase → Data API → Exposed schemas**. The server-side service role also needs access; do not grant these privileges to `anon` or `authenticated`:

```sql
grant usage on schema archive to service_role;
grant select, insert, update, delete on all tables in schema archive to service_role;
grant usage, select on all sequences in schema archive to service_role;
grant execute on all routines in schema archive to service_role;
```

`archive.guilds` remains the database allowlist. If the configured guild is absent, or the schema is not exposed, the archivist fails its startup preflight without stopping the rest of Muel.

For an approved erasure request, run this from an environment that has the production archive variables. It removes the archived body through `archive.tombstone_message` while preserving the thread skeleton:

```bash
npm run archive:tombstone -- <discord_message_id> erasure_request
```

### Personal GPT / Claude access

The service role key stays server-side. When `ARCHIVE_PERSONAL_TOKEN` is set, the owner can query only the privacy-masked `archive.v_messages` view through these bearer-authenticated, read-only endpoints:

- `POST /archive/mcp` — stateless Streamable HTTP MCP for Claude or another MCP client
- `GET /archive/openapi.json` — OpenAPI document for a GPT Action
- `GET /archive/search?q=...` — text search, optionally filtered by `channel_id`, `from`, `to`, and `limit`
- `GET /archive/recent`, `/archive/context/{message_id}`, `/archive/channels`, `/archive/stats`

Configure the client with `https://muel-bot.onrender.com/archive/mcp` or import `https://muel-bot.onrender.com/archive/openapi.json`, then provide `Authorization: Bearer <ARCHIVE_PERSONAL_TOKEN>`. The token grants access to private guild conversation history: keep it out of prompts, source control, and shared GPTs/connectors. All queries are pinned server-side to `OWNED_GUILD_ID`; raw identity ciphertext and service-role credentials are never returned.

## Mention Replies

Muel responds when mentioned in a server channel. This requires the Discord Developer Portal **Message Content Intent** to be enabled for the bot application, and the Render service must have `GOOGLE_GENERATIVE_AI_API_KEY` or `GEMINI_API_KEY` set.

The mention path stays direct: inbound messages are written to Supabase, Muel calls the AI SDK, and the reply is sent back to Discord in the same interaction path. Memory extraction remains asynchronous.

## HTTP Interactions

When `ENABLE_HTTP_INTERACTIONS=true`, Discord slash commands can be served from `POST /discord/interactions`.
Gateway message listening remains enabled for mentions and reply-context capture.

Inbound and outbound messages are stored in Supabase:

- `muel_chats`
- `muel_messages_v2`
- `muel_jobs` for deferred extraction and background work
- `muel_memory_entries` / `muel_memory_embeddings` for long-term memory

## Runtime note

Production should use an always-on Render instance. Free-tier keep-warm pings are acceptable for MVP testing, but they are not equivalent to a production uptime target for a Discord gateway process.

## Local run

```bash
npm install
npm run dev
```

## Render

Create a Render Web Service from this repo. Render can use `render.yaml`, or set:

- Build command: `npm ci && npm run build`
- Start command: `npm start`
- Health check path: `/health`
- Readiness check: `/ready`
- Discord interactions endpoint: `/discord/interactions`
