/**
 * Retry timing for the email outbox: exponential backoff with jitter.
 * attempt = how many sends have already been tried (1 after the first failure).
 * The delay doubles from 30 s up to 1 h, and each one is drawn between 50 % and 100 % of that value so jobs that
 * failed together (a provider outage) do not all retry in the same second.
 */
export const RETRY_BASE_S = 30;
export const RETRY_CAP_S = 3600;

export function backoffSeconds(attempt: number, rand: () => number = Math.random, retryAfterS?: number): number {
  const exp = Math.min(RETRY_CAP_S, RETRY_BASE_S * 2 ** Math.max(0, attempt - 1));
  const jittered = Math.max(1, Math.round(exp * (0.5 + rand() * 0.5)));
  // a provider's own Retry-After wins when it asks for longer
  return retryAfterS && retryAfterS > jittered ? Math.min(retryAfterS, RETRY_CAP_S * 6) : jittered;
}

/** HTTP statuses worth retrying: throttling and server-side failures. Other 4xx are permanent (bad address, bad key). */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export function parseRetryAfter(v: string | null | undefined): number | undefined {
  if (!v) return undefined;
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return Math.ceil(n);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, Math.ceil((t - Date.now()) / 1000)) : undefined;
}
