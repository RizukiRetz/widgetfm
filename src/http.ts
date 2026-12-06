export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 8_000
): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs);
  return fetch(url, {
    ...init,
    signal,
  });
}

/** Parse Retry-After header (seconds) into milliseconds with a minimum floor. */
export function parseRetryAfterMs(
  res: Response,
  fallbackSeconds = 30
): number {
  const raw = res.headers.get("retry-after") ?? res.headers.get("x-ratelimit-reset-after");
  if (raw) {
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.ceil((secs + 0.5) * 1_000);
    }
  }
  return Math.ceil((fallbackSeconds + 0.5) * 1_000);
}
