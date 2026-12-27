const requiredEnv = (key: string): string => {
  const value = process.env[key]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
};

const optionalEnv = (key: string): string | null => {
  return process.env[key]?.trim() || null;
};

const booleanEnv = (key: string, fallback: boolean): boolean => {
  const value = process.env[key]?.trim().toLowerCase();
  if (!value) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  return fallback;
};

const positiveIntegerEnv = (key: string, fallback: number): number => {
  const parsed = Number.parseInt(process.env[key]?.trim() ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export type ChatProvider = 'gemini' | 'groq' | 'unavailable';

// An unknown value must not fall back to a default provider: that would send user
// text to a company the operator did not choose. It disables the chat lane instead.
export const parseChatProvider = (raw: string | null | undefined): ChatProvider => {
  const value = raw?.trim().toLowerCase();
  if (!value) return 'gemini';
  if (value === 'gemini' || value === 'groq') return value;
  console.error('[config] MUEL_CHAT_PROVIDER must be gemini or groq; private chat replies are off');
  return 'unavailable';
};

export type DiscordComponentsV2Mode = 'off' | 'community' | 'cards';

const discordComponentsV2ModeEnv = (
  key: string,
  fallback: DiscordComponentsV2Mode,
): DiscordComponentsV2Mode => {
  const value = process.env[key]?.trim().toLowerCase();
  if (value === 'off' || value === 'community' || value === 'cards') return value;
  return fallback;
};

export type DiscordAdaptiveLayoutMode = 'off' | 'shadow' | 'on';

const discordAdaptiveLayoutModeEnv = (
  key: string,
  fallback: DiscordAdaptiveLayoutMode,
): DiscordAdaptiveLayoutMode => {
  const value = process.env[key]?.trim().toLowerCase();
  if (value === 'off' || value === 'shadow' || value === 'on') return value;
  return fallback;
};

const youtubeWebSubCallbackUrl = (): string | null => {
  const explicit = optionalEnv('YOUTUBE_WEBSUB_CALLBACK_URL');
  if (explicit) return explicit;
  const renderExternalUrl = optionalEnv('RENDER_EXTERNAL_URL')?.replace(/\/+$/, '');
  return renderExternalUrl ? `${renderExternalUrl}/youtube/websub` : null;
};

// Keep user-facing generation on the stable Gemini baseline, but route
// mechanical classification/extraction/summary lanes to the lower-cost GA
// Flash-Lite model by default. Lane-specific env vars remain explicit escape
// hatches for quality experiments or emergency rollback.
const DEFAULT_LANE_MODEL = 'gemini-3.6-flash';
const DEFAULT_EFFICIENT_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_HEAVY_MODEL = 'gemini-3.6-flash';
const DEFAULT_VISION_MODEL = 'gemini-3.6-flash';

export const config = {
  discordBotToken: requiredEnv('DISCORD_BOT_TOKEN'),
  discordApplicationPublicKey: optionalEnv('DISCORD_APPLICATION_PUBLIC_KEY'),
  gomdoriBotToken: optionalEnv('GOMDORI_BOT_TOKEN'),
  gomdoriApplicationPublicKey: optionalEnv('GOMDORI_APPLICATION_PUBLIC_KEY'),
  port: Number(process.env.PORT ?? 3000),
  supabaseUrl: optionalEnv('SUPABASE_URL'),
  supabaseServiceRoleKey: optionalEnv('SUPABASE_SERVICE_ROLE_KEY') ?? optionalEnv('SUPABASE_KEY'),
  // supabase-js has no request timeout of its own; a stalled socket would hang
  // the awaiting caller forever. Generous enough for storage uploads.
  supabaseFetchTimeoutMs: positiveIntegerEnv('SUPABASE_FETCH_TIMEOUT_MS', 120_000),
  googleGenerativeAiApiKey: optionalEnv('GOOGLE_GENERATIVE_AI_API_KEY') ?? optionalEnv('GEMINI_API_KEY'),
  muelAiModel: optionalEnv('MUEL_AI_MODEL') ?? DEFAULT_LANE_MODEL,
  muelChatModel: optionalEnv('MUEL_CHAT_MODEL') ?? optionalEnv('MUEL_AI_MODEL') ?? DEFAULT_LANE_MODEL,
  muelRouterModel: optionalEnv('MUEL_ROUTER_MODEL') ?? DEFAULT_EFFICIENT_MODEL,
  muelExtractModel: optionalEnv('MUEL_EXTRACT_MODEL') ?? DEFAULT_EFFICIENT_MODEL,
  muelSummaryModel: optionalEnv('MUEL_SUMMARY_MODEL') ?? DEFAULT_EFFICIENT_MODEL,
  muelHeavyModel: optionalEnv('MUEL_HEAVY_MODEL') ?? DEFAULT_HEAVY_MODEL,
  heavyProvider: (optionalEnv('MUEL_HEAVY_PROVIDER') ?? 'gemini') as 'gemini' | 'nvidia',
  muelVisionModel: optionalEnv('MUEL_VISION_MODEL') ?? DEFAULT_VISION_MODEL,
  muelEmbeddingModel: optionalEnv('MUEL_EMBEDDING_MODEL') ?? 'gemini-embedding-001',
  muelEmbeddingDimensions: Number(process.env.MUEL_EMBEDDING_DIMENSIONS ?? 768),
  // NVIDIA NIM is off unless NVIDIA_ENABLED=true. The key can stay stored in
  // Render; while disabled the provider is treated as unconfigured, so the heavy
  // lane, the cross-provider fallback and the boot healthcheck never call it.
  // (2026-12: the stored key got 403 on every model, costing a failed call per turn.)
  nvidiaEnabled: booleanEnv('NVIDIA_ENABLED', false),
  nvidiaApiKey: booleanEnv('NVIDIA_ENABLED', false) ? optionalEnv('NVIDIA_API_KEY') : null,
  nvidiaModel: optionalEnv('NVIDIA_MODEL') ?? 'z-ai/glm-5.3-flash',
  // After a 402 (e.g. Gemini "prepayment credits are depleted") skip the
  // primary and go straight to the fallback for this long. Google advises not
  // to retry 402s; retrying cost ~10s per call while credits were empty.
  aiPrimaryPaymentCooldownMs: positiveIntegerEnv('AI_PRIMARY_PAYMENT_COOLDOWN_MS', 10 * 60_000),
  // Explicit chat provider selection; unsupported values disable the lane.
  chatProvider: parseChatProvider(process.env.MUEL_CHAT_PROVIDER),
  // Groq serves the chat lane only, and only when MUEL_CHAT_PROVIDER=groq. A stored
  // key alone sends no user text there; it only adds the boot healthcheck probe.
  groqApiKey: optionalEnv('GROQ_API_KEY'),
  groqChatModel: optionalEnv('GROQ_CHAT_MODEL') ?? 'qwen/qwen3.8-27b',
  groqDailyRequestLimit: positiveIntegerEnv('GROQ_DAILY_REQUEST_LIMIT', 100),
  // The fallback kill switch fails closed on an unrecognized nonempty value.
  groqFallbackEnabled: !optionalEnv('GROQ_FALLBACK_ENABLED') || booleanEnv('GROQ_FALLBACK_ENABLED', false),
  // 부팅 시 프로바이더 도달성 프로브(muel_ai_events source='healthcheck'). 비용 무시 가능.
  enableProviderHealthcheck: booleanEnv('ENABLE_PROVIDER_HEALTHCHECK', true),
  // 후보 모델 실측용 추가 프로브: "provider:modelId" 콤마 목록 (예: "groq:qwen/qwen3.8-27b,nvidia:z-ai/glm-5.2").
  // 코드 변경 없이 env 만으로 신규 모델의 도달성·레이턴시를 healthcheck 텔레메트리로 잰다.
  probeExtraModels: optionalEnv('PROBE_EXTRA_MODELS'),
  // 소셜 골든셋 eval — 모델/프롬프트 변경 직후 한 부팅만 켜서 회귀 확인(기본 off).
  enableSocialEval: booleanEnv('ENABLE_SOCIAL_EVAL', false),
  // P4 social-read 전처리 — 잡담 턴 생성 전 저가 판독 1홉(수신자/레지스터/확신도).
  enableSocialRead: booleanEnv('MUEL_SOCIAL_READ', true),
  nvidiaHeavyModel: optionalEnv('NVIDIA_HEAVY_MODEL') ?? 'z-ai/glm-5.3-flash',
  hubUrl: optionalEnv('HUB_URL') ?? 'https://muel-tree.vercel.app',
  // Community posts go through the AI edit only when they need translation or
  // are longer than this; short Korean posts use the deterministic layout.
  youtubeAiEditLongChars: positiveIntegerEnv('YOUTUBE_AI_EDIT_LONG_CHARS', 1500),
  // Operator alert (ops_outbox) when a delivery claim stays unresolved this long.
  youtubeStaleDeliveryAlertHours: positiveIntegerEnv('YOUTUBE_STALE_DELIVERY_ALERT_HOURS', 3),
  youtubeMonitorIntervalMs: Number(process.env.YOUTUBE_MONITOR_INTERVAL_MS ?? 5 * 60_000),
  youtubeFetchTimeoutMs: Number(process.env.YOUTUBE_FETCH_TIMEOUT_MS ?? 20_000),
  youtubeMonitorConcurrency: positiveIntegerEnv('YOUTUBE_MONITOR_CONCURRENCY', 3),
  // Upper bound for one source row (feed fetch + AI edit + Discord send +
  // receipts). A row that exceeds it is recorded as failed so the tick ends.
  youtubeRowTimeoutMs: positiveIntegerEnv('YOUTUBE_ROW_TIMEOUT_MS', 3 * 60_000),
  youtubeDataApiKey: optionalEnv('YOUTUBE_DATA_API_KEY'),
  // Community Posts still have no supported Data API resource. Product behavior
  // remains enabled, but it has an immediate kill switch because the experimental
  // HTML/InnerTube connector can change independently of Data API v3.
  youtubeCommunityEnabled: booleanEnv('YOUTUBE_COMMUNITY_ENABLED', true),
  // Shorts are a by-product of channel feeds, not a Muel delivery surface.
  youtubeSuppressShorts: booleanEnv('YOUTUBE_SUPPRESS_SHORTS', true),
  youtubeWebSubEnabled: booleanEnv('YOUTUBE_WEBSUB_ENABLED', true),
  youtubeWebSubCallbackUrl: youtubeWebSubCallbackUrl(),
  youtubeWebSubRenewIntervalMs: Number(
    process.env.YOUTUBE_WEBSUB_RENEW_INTERVAL_MS ?? 12 * 60 * 60_000,
  ),
  youtubeLifecycleIntervalMs: Number(
    process.env.YOUTUBE_LIFECYCLE_INTERVAL_MS ?? 24 * 60 * 60_000,
  ),
  mentionReplyTimeoutMs: Number(process.env.MENTION_REPLY_TIMEOUT_MS ?? 15_000),
  mentionImageReplyTimeoutMs: Number(process.env.MENTION_IMAGE_REPLY_TIMEOUT_MS ?? 35_000),
  // Components V2 rollout:
  // - off: legacy content/embed renderer only
  // - community: YouTube community cards only
  // - cards: community cards plus durable rich-card DMs (for example research results)
  // Interaction state machines remain legacy because the V2 message flag is irreversible.
  discordComponentsV2Mode: discordComponentsV2ModeEnv('DISCORD_COMPONENTS_V2', 'cards'),
  // Content-aware community cards (docs/adaptive-layout.md):
  // - off: fixed card only
  // - shadow: send the fixed card, record what the adaptive layout would be
  // - on: send the adaptive card; the fixed card stays as the fallback
  discordAdaptiveLayoutMode: discordAdaptiveLayoutModeEnv('DISCORD_ADAPTIVE_LAYOUT', 'shadow'),
  // Collapsible (component type 24) is new. Keep it off until a real channel
  // has accepted one; without it long posts continue in a thread as before.
  discordCollapsibleEnabled: booleanEnv('DISCORD_COLLAPSIBLE', false),
  spamBlockEnabled: booleanEnv('MUEL_SPAM_BLOCK_ENABLED', true),
  spamBlockMinConfidence: Number(process.env.MUEL_SPAM_BLOCK_MIN_CONFIDENCE ?? 0.75),
  // 명시적 호출(mention/DM/reply/!muel) 경로 전용 상향 임계. 사용자가 일부러 부른
  // 메시지를 spam 오분류로 침묵시키는 비용이 커서(reflection 제안 07-10, 실제 침묵 2건)
  // 확실한 spam(>=0.95)만 차단한다.
  spamBlockMentionMinConfidence: Number(process.env.MUEL_SPAM_BLOCK_MENTION_MIN_CONFIDENCE ?? 0.95),
  enableJobWorker: booleanEnv('ENABLE_JOB_WORKER', booleanEnv('ENABLE_MEMORY_WORKER', true)),
  jobWorkerConcurrency: positiveIntegerEnv('JOB_WORKER_CONCURRENCY', 2),
  // Upper bound for one claimed job (research jobs get the AI-Q poll budget
  // plus margin instead). Past it the job is failed and retried so one hung
  // await can no longer freeze the whole queue.
  jobTimeoutMs: positiveIntegerEnv('JOB_TIMEOUT_MS', 15 * 60_000),
  enableYoutubeMonitor: booleanEnv('ENABLE_YOUTUBE_MONITOR', true),
  enableHttpInteractions: booleanEnv('ENABLE_HTTP_INTERACTIONS', false),
  registerDiscordCommandsOnReady: booleanEnv('REGISTER_DISCORD_COMMANDS_ON_READY', false),
  // AI-Q research backend (GCP Cloud Run). When AIQ_SERVER_URL is unset, the
  // enrichment button responds with a "backend not configured" message and
  // does not enqueue a job.
  aiqServerUrl: optionalEnv('AIQ_SERVER_URL'),
  aiqAuthToken: optionalEnv('AIQ_AUTH_TOKEN'),
  aiqPollIntervalMs: Number(process.env.AIQ_POLL_INTERVAL_MS ?? 5_000),
  // deep_researcher (max_loops=2) takes ~15-20 min per the AI-Q deploy notes,
  // so the previous 10 min default was guaranteed to time out. Bumped to 45 min
  // (2700s); prod showed 25 min still timed out mid-run; shallow_researcher finishes
  // in ~30s-3min and is unaffected. Override with AIQ_POLL_TIMEOUT_MS env.
  aiqPollTimeoutMs: Number(process.env.AIQ_POLL_TIMEOUT_MS ?? 45 * 60_000),
  aiqDefaultAgentType: optionalEnv('AIQ_DEFAULT_AGENT_TYPE') ?? 'deep_researcher',
  aiqTopicMaxChars: Number(process.env.AIQ_TOPIC_MAX_CHARS ?? 2_000),
  aiqEnabled: booleanEnv('AIQ_ENABLED', true),
  // Operator-owned guild archival. OWNED_GUILD_ID is the feature switch: when
  // it is unset, every archivist handler is a no-op and existing deployments
  // keep their current behaviour.
  ownedGuildId: optionalEnv('OWNED_GUILD_ID'),
  supportEnabled: optionalEnv('MUEL_SUPPORT_ENABLED') === 'true',
  supportGuildId: optionalEnv('MUEL_SUPPORT_GUILD_ID'),
  supportOperatorRoleId: optionalEnv('MUEL_SUPPORT_OPERATOR_ROLE_ID'),
  supportKey: optionalEnv('MUEL_SUPPORT_KEY'),
  // Member-left is never activated merely by a config row or a deployed release.
  memberLeftEnabled: optionalEnv('MUEL_MEMBER_LEFT_ENABLED') === 'true',
  memberLeftGodakGuildId: optionalEnv('MUEL_MEMBER_LEFT_GODAK_GUILD_ID'),
  memberLeftAdminBridgeEnabled: optionalEnv('MUEL_MEMBER_LEFT_ADMIN_BRIDGE_ENABLED') === 'true',
  memberLeftHomeGuildId: optionalEnv('MUEL_MEMBER_LEFT_HOME_GUILD_ID'),
  memberLeftHomeChannelId: optionalEnv('MUEL_MEMBER_LEFT_HOME_CHANNEL_ID'),
  // Operator DM outbox (ops_outbox). The single allowlisted recipient; unset
  // disables the poller. Row content never chooses the recipient.
  // Mention replies may search community digests only when this is on. The
  // digest summarizer runs either way; digests are internal by default.
  communityDigestToolEnabled: booleanEnv('MUEL_COMMUNITY_DIGEST_TOOL_ENABLED', false),
  opsOperatorDiscordUserId: optionalEnv('OPS_OPERATOR_DISCORD_USER_ID'),
  opsOutboxPollMs: positiveIntegerEnv('OPS_OUTBOX_POLL_MS', 30_000),
  // Optional: POST a signed JSON event (HMAC-SHA256 with the secret) when the
  // operator writes in the bot DM. Both must be set; https only.
  opsDmWebhookUrl: optionalEnv('OPS_DM_WEBHOOK_URL'),
  opsDmWebhookSecret: optionalEnv('OPS_DM_WEBHOOK_SECRET'),
  archiveSalt: optionalEnv('ARCHIVE_SALT'),
  archiveEncKey: optionalEnv('ARCHIVE_ENC_KEY'),
  archivePolicyUrl: optionalEnv('ARCHIVE_POLICY_URL'),
  archivePersonalToken: optionalEnv('ARCHIVE_PERSONAL_TOKEN'),
  archiveBackfillEnabled: booleanEnv('ENABLE_ARCHIVE_BACKFILL', true),
  // Attachment copying needs an explicit operating scope. Message ingestion
  // and other Archivist workers remain enabled when this worker is disabled.
  archiveAttachmentCopyMode: optionalEnv('ARCHIVE_ATTACHMENT_COPY_MODE') ?? 'disabled',
  archiveAttachmentCanaryRunId: optionalEnv('ARCHIVE_ATTACHMENT_CANARY_RUN_ID'),
  archiveAttachmentCanaryIds: optionalEnv('ARCHIVE_ATTACHMENT_CANARY_IDS'),
  archiveAttachmentCanaryMaxFiles: Number(process.env.ARCHIVE_ATTACHMENT_CANARY_MAX_FILES ?? 3),
  archiveAttachmentCanaryMaxBytes: Number(process.env.ARCHIVE_ATTACHMENT_CANARY_MAX_BYTES ?? 10 * 1024 * 1024),
  archiveAttachmentCopyIntervalMs: Number(process.env.ARCHIVE_ATTACHMENT_COPY_INTERVAL_MS ?? 30_000),
  // Provider-neutral S3-compatible attachment mirror. Legacy NCP_* variables
  // remain read-only aliases so an older deployment can be migrated without
  // changing the stored archive contract.
  archiveObjectAccessKey: optionalEnv('ARCHIVE_OBJECT_ACCESS_KEY') ?? optionalEnv('NCP_ACCESS_KEY'),
  archiveObjectSecretKey: optionalEnv('ARCHIVE_OBJECT_SECRET_KEY') ?? optionalEnv('NCP_SECRET_KEY'),
  archiveObjectEndpoint: optionalEnv('ARCHIVE_OBJECT_ENDPOINT') ?? optionalEnv('NCP_OBJ_ENDPOINT'),
  archiveObjectBucket: optionalEnv('ARCHIVE_OBJECT_BUCKET') ?? optionalEnv('NCP_OBJ_BUCKET') ?? 'muel-archive',
  archiveObjectRegion: optionalEnv('ARCHIVE_OBJECT_REGION')
    ?? (optionalEnv('NCP_ACCESS_KEY') ? 'kr-standard' : 'auto'),
  archiveObjectForcePathStyle: booleanEnv(
    'ARCHIVE_OBJECT_FORCE_PATH_STYLE',
    Boolean(optionalEnv('NCP_ACCESS_KEY')),
  ),
  // The NAVER live-search env vars were removed in MUE-86 (retired with the
  // NCP account). Leftover values in a deployment are ignored.
};
