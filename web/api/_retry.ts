// "At most one retry, only on 429 / 5xx / timeout / network error" for upstream calls.

/** An upstream HTTP answer that wasn't OK. */
export class UpstreamStatusError extends Error {
  constructor(readonly status: number) {
    super(`upstream http ${status}`);
  }
}

/** Retryable: 429, any 5xx, timeouts and network failures (also for SDK errors, by shape). */
export function isRetryable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const status = (err as { status?: unknown }).status;
  if (typeof status === 'number') return status === 429 || status >= 500;
  return /timeout|timedout|abort|connection|network|fetch failed|ECONNRESET|ETIMEDOUT/i.test(`${err.name} ${err.message}`);
}

/**
 * Runs `fn`; on a retryable error runs it exactly once more. `onAttemptFailed` sees every
 * failed attempt (used to count possibly-billed attempts toward the AI budget).
 */
export async function retryOnce<T>(
  fn: (attempt: number) => Promise<T>,
  onAttemptFailed?: (err: unknown, attempt: number) => void,
): Promise<T> {
  try {
    return await fn(0);
  } catch (err) {
    onAttemptFailed?.(err, 0);
    if (!isRetryable(err)) throw err;
  }
  try {
    return await fn(1);
  } catch (err) {
    onAttemptFailed?.(err, 1);
    throw err;
  }
}
