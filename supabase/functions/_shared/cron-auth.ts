// Scheduler header never logged or sent raw to PostgREST. The RPC returns only boolean.
type DigestVerifier = (digest: string, signal: AbortSignal) => PromiseLike<{ data: unknown; error: unknown }>;
const CRON_VERIFY_TIMEOUT_MS = 1000;
export async function verifyCronHeader(
  header: string | null,
  verifyDigest: DigestVerifier,
  timeoutMs = CRON_VERIFY_TIMEOUT_MS,
): Promise<boolean> {
  if (header === null || header.length !== 64 || !/^[a-f0-9]{64}$/.test(header)) return false;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const digestBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(header)));
    const digest = Array.from(digestBytes, (b) => b.toString(16).padStart(2, "0")).join("");
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => { resolve(false); controller.abort(); }, timeoutMs);
    });
    return await Promise.race([
      Promise.resolve(verifyDigest(digest, controller.signal)).then(
        ({ data, error }) => !error && data === true,
        () => false,
      ),
      timeout,
    ]);
  } catch {
    // Do not log headers, digest, exception body, or request data.
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
}
