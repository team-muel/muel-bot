import { AsyncLocalStorage } from 'node:async_hooks';
import { RateLimitError, type Client } from 'discord.js';

/**
 * Host-level Discord REST blocks.
 *
 * 2026-12-26..27: Discord answered every REST route from this host with HTTP
 * 429, about an hour of `Retry-After` and none of its rate-limit headers. That
 * is a block on the outbound address, not a bot or channel rate limit.
 * discord.js sleeps inside `send()` for the whole period, so a claimed YouTube
 * delivery stayed `pending` for up to 46 minutes and a restart in that time
 * would have orphaned it.
 *
 * This module remembers when such a block ends, and lets one caller ask for a
 * long wait to be reported as a refusal instead. Every other REST call keeps
 * discord.js's own waiting behavior.
 */

/** Waits up to this long stay inside discord.js; longer ones are reported. */
export const LONG_WAIT_MS = 60_000;
const INVALID_WINDOW_MS = 10 * 60_000;
const RATE_LIMIT_HEADERS = ['x-ratelimit-scope', 'x-ratelimit-global', 'x-ratelimit-limit', 'x-ratelimit-bucket'];

type SendAttempts = {
  /** An attempt ended without proof that Discord refused it. */
  ambiguous: boolean;
};

const sendScope = new AsyncLocalStorage<SendAttempts>();
let blockedUntilMs = 0;
let invalidRequestTimes: number[] = [];

/** Discord refused the message before accepting it, so sending later is safe. */
export class DiscordSendDeferredError extends Error {
  readonly retryAtMs: number;

  constructor(retryAtMs: number, options?: { cause?: unknown }) {
    super(`Discord is not accepting messages until ${new Date(retryAtMs).toISOString()}`, options);
    this.name = 'DiscordSendDeferredError';
    this.retryAtMs = retryAtMs;
  }
}

/** End of the current host-level block, or null when none is known. */
export const getDiscordBlockedUntil = (now = Date.now()): number | null =>
  blockedUntilMs > now ? blockedUntilMs : null;

export const assertDiscordNotBlocked = (): void => {
  const until = getDiscordBlockedUntil();
  if (until) throw new DiscordSendDeferredError(until);
};

type ResponseMeta = { status: number; headers: { get(name: string): string | null } };

export const observeDiscordResponse = (response: ResponseMeta, now = Date.now()): void => {
  if (response.status === 401 || response.status === 403 || response.status === 429) {
    invalidRequestTimes = invalidRequestTimes.filter((time) => time > now - INVALID_WINDOW_MS);
    invalidRequestTimes.push(now);
  }
  if (response.status >= 200 && response.status < 300) {
    blockedUntilMs = 0;
    return;
  }
  if (response.status !== 429 || RATE_LIMIT_HEADERS.some((name) => response.headers.get(name) !== null)) return;
  const waitMs = Number(response.headers.get('retry-after')) * 1000;
  if (!Number.isFinite(waitMs) || waitMs <= LONG_WAIT_MS) return;
  const wasBlocked = getDiscordBlockedUntil(now) !== null;
  blockedUntilMs = now + waitMs;
  if (!wasBlocked) {
    // Discord blocks an address at 10,000 invalid requests per 10 minutes. This
    // count shows whether our own traffic could have caused the block.
    console.warn('[discord] REST blocked for this host ' + JSON.stringify({
      until: new Date(blockedUntilMs).toISOString(),
      ownInvalidRequestsLast10Minutes: invalidRequestTimes.length,
    }));
  }
};

/** Install once per client, before login. */
export const installDiscordHostBlockGuard = (client: Pick<Client, 'rest'>): void => {
  const { options } = client.rest;
  const makeRequest = options.makeRequest.bind(options);
  options.makeRequest = async (url, init) => {
    const attempts = sendScope.getStore();
    try {
      const response = await makeRequest(url, init);
      observeDiscordResponse(response);
      // discord.js retries 5xx itself; that attempt may have created a message.
      if (attempts && response.status >= 500) attempts.ambiguous = true;
      return response;
    } catch (error) {
      if (attempts) attempts.ambiguous = true;
      throw error;
    }
  };
  options.rejectOnRateLimit = (data) => sendScope.getStore() !== undefined && data.retryAfter > LONG_WAIT_MS;
};

/**
 * Run one Discord send. A long rate-limit wait throws DiscordSendDeferredError
 * when every attempt was refused with 429. If an earlier attempt timed out or
 * got a 5xx, the message may exist, so the original error is kept.
 */
export const sendOrDefer = async <T>(send: () => Promise<T>): Promise<T> => {
  const attempts: SendAttempts = { ambiguous: false };
  try {
    return await sendScope.run(attempts, send);
  } catch (error) {
    if (error instanceof RateLimitError && !attempts.ambiguous) {
      throw new DiscordSendDeferredError(Date.now() + error.retryAfter, { cause: error });
    }
    throw error;
  }
};

export const resetDiscordHostBlockForTests = (): void => {
  blockedUntilMs = 0;
  invalidRequestTimes = [];
};
