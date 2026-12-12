/**
 * Bounded waiting for awaits that have no timeout of their own.
 *
 * 2026-12-11 23:17 UTC: one `sync_youtube_sources` job awaited a Discord send
 * (or the receipt write right after it) that never settled. The job worker
 * awaits each claimed batch, so that single await held the whole queue for
 * 8+ hours while ~100 jobs piled up. A deadline does not cancel the underlying
 * work (it may still settle later); it only guarantees the caller moves on and
 * records the failure.
 */
export class DeadlineExceededError extends Error {
  readonly timeoutMs: number;

  constructor(label: string, timeoutMs: number) {
    super(`${label} exceeded ${timeoutMs}ms`);
    this.name = 'DeadlineExceededError';
    this.timeoutMs = timeoutMs;
  }
}

export const isDeadlineExceededError = (error: unknown): error is DeadlineExceededError =>
  error instanceof DeadlineExceededError;

export const withDeadline = async <T>(
  work: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return work;
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new DeadlineExceededError(label, timeoutMs)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * fetch wrapper that aborts after `timeoutMs` while still honouring a caller
 * supplied AbortSignal (supabase-js passes one when `.abortSignal()` is used).
 * Resolves `globalThis.fetch` at call time so tests can mock it.
 */
export const createTimeoutFetch = (timeoutMs: number): typeof fetch => {
  return (input, init) => {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return globalThis.fetch(input, init);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    return globalThis.fetch(input, { ...init, signal });
  };
};
