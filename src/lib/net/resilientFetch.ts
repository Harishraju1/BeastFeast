/**
 * The browser's fetch for every Supabase request.
 *
 *  - Timeout: a request that hangs is abandoned after 20 s (uploads excepted) instead of freezing the page.
 *  - Controlled retries: only reads (GET/HEAD), only for network errors and 502/503/504, at most twice, with
 *    exponential backoff and jitter. Writes are never retried here (a save or an XP award must not run twice).
 *  - Circuit breaker: after 5 failures in a row the client stops sending for 10 s (doubling up to 60 s) and
 *    answers immediately with "temporarily unavailable"; one trial request then decides whether to resume.
 *    During an outage 1,000 browsers back off together instead of hammering a struggling database.
 *  - Metrics: counts, errors, 429s and a latency histogram per kind of request, sent every 5 minutes (and when
 *    the tab closes) to record_client_rollup() for the admin EVENT CAPACITY report. No URLs, ids or user data.
 */

export type RouteKind = "auth_login" | "auth_signup" | "auth_refresh" | "auth_other" | "rest_read" | "rest_write" | "project_save" | "rpc" | "storage" | "app_api";
export type Health = "ok" | "degraded" | "down";

const TIMEOUT_MS = 20_000;
const EDGES = [50, 100, 200, 400, 800, 1600, 3200];
const FLUSH_MS = 5 * 60_000;

export function classify(url: string, method: string): RouteKind | null {
  const m = method.toUpperCase();
  if (url.includes("/rest/v1/rpc/record_client_rollup")) return null; // never measure the metrics upload itself
  if (url.includes("/auth/v1/token")) return /grant_type=password/.test(url) ? "auth_login" : /grant_type=refresh_token/.test(url) ? "auth_refresh" : "auth_other";
  if (url.includes("/auth/v1/signup")) return "auth_signup";
  if (url.includes("/auth/v1/")) return "auth_other";
  if (url.includes("/rest/v1/rpc/")) return "rpc";
  if (url.includes("/rest/v1/projects") && m !== "GET" && m !== "HEAD") return "project_save";
  if (url.includes("/rest/v1/")) return m === "GET" || m === "HEAD" ? "rest_read" : "rest_write";
  if (url.includes("/storage/v1/")) return "storage";
  if (url.includes("/api/")) return "app_api";
  return null;
}

// ───────────── metrics ─────────────
interface Bucket { requests: number; errors: number; n429: number; total_ms: number; max_ms: number; hist: number[] }
const buckets = new Map<RouteKind, Bucket>();

export function recordRequest(kind: RouteKind, status: number, ms: number) {
  const b = buckets.get(kind) ?? { requests: 0, errors: 0, n429: 0, total_ms: 0, max_ms: 0, hist: [0, 0, 0, 0, 0, 0, 0, 0] };
  b.requests++;
  // a login or sign-up answered 4xx is a failed attempt; elsewhere only transport failures, 5xx and 429 count
  const authAttempt = kind === "auth_login" || kind === "auth_signup";
  if (status === 0 || status >= 500 || status === 429 || (authAttempt && status >= 400)) b.errors++;
  if (status === 429) b.n429++;
  b.total_ms += Math.round(ms);
  b.max_ms = Math.max(b.max_ms, Math.round(ms));
  const i = EDGES.findIndex((e) => ms < e);
  b.hist[i === -1 ? 7 : i]++;
  buckets.set(kind, b);
}
export function takeRollups() {
  const rows = [...buckets.entries()].map(([route, b]) => ({ route, ...b }));
  buckets.clear();
  return rows;
}

let sink: { url: string; key: string; token: () => Promise<string | null>; lastToken: string | null } | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

async function flush(keepalive = false) {
  if (!sink) return;
  const rows = takeRollups();
  if (!rows.length) return;
  try {
    if (!keepalive) sink.lastToken = await sink.token().catch(() => sink?.lastToken ?? null);
    await fetch(`${sink.url}/rest/v1/rpc/record_client_rollup`, {
      method: "POST",
      keepalive,
      headers: { "content-type": "application/json", apikey: sink.key, authorization: `Bearer ${sink.lastToken ?? sink.key}` },
      body: JSON.stringify({ p_rows: rows }),
    });
  } catch {
    /* monitoring only */
  }
}

export function setMetricsSink(url: string, key: string, token: () => Promise<string | null>) {
  if (typeof window === "undefined" || sink) return;
  sink = { url, key, token, lastToken: null };
  timer = setInterval(() => void flush(), FLUSH_MS);
  window.addEventListener("pagehide", () => void flush(true));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flush(true);
  });
}
export function stopMetrics() {
  if (timer) clearInterval(timer);
  timer = null;
  sink = null;
}

// ───────────── circuit breaker ─────────────
const breaker = { failures: 0, openUntil: 0, openMs: 10_000, trial: false };
const listeners = new Set<(h: Health) => void>();
let health: Health = "ok";
function setHealth(h: Health) {
  if (h === health) return;
  health = h;
  listeners.forEach((l) => l(h));
}
export function subscribeHealth(fn: (h: Health) => void): () => void {
  listeners.add(fn);
  fn(health);
  return () => listeners.delete(fn);
}
export function breakerState() {
  return { ...breaker, health };
}
export function resetBreaker() {
  Object.assign(breaker, { failures: 0, openUntil: 0, openMs: 10_000, trial: false });
  setHealth("ok");
}
const isTransportFailure = (status: number) => status === 0 || status === 502 || status === 503 || status === 504;
function noteResult(status: number) {
  if (isTransportFailure(status)) {
    breaker.failures++;
    if (breaker.trial || breaker.failures >= 5) {
      breaker.openMs = breaker.trial ? Math.min(breaker.openMs * 2, 60_000) : breaker.openMs;
      breaker.openUntil = Date.now() + breaker.openMs;
      breaker.trial = false;
      setHealth("down");
    } else if (breaker.failures >= 2) setHealth("degraded");
  } else {
    if (breaker.failures || breaker.trial) Object.assign(breaker, { failures: 0, openMs: 10_000, trial: false });
    setHealth("ok");
  }
}
const unavailable = () =>
  new Response(JSON.stringify({ message: "Service unavailable — waiting before trying again", code: "circuit_open" }), { status: 503, headers: { "content-type": "application/json" } });

// ───────────── fetch ─────────────
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function withTimeout(init: RequestInit | undefined, ms: number): { init: RequestInit; done: () => void } {
  if (!ms) return { init: init ?? {}, done: () => {} };
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(new DOMException("timeout", "TimeoutError")), ms);
  const outer = init?.signal;
  if (outer) {
    if (outer.aborted) ctl.abort(outer.reason);
    else outer.addEventListener("abort", () => ctl.abort(outer.reason), { once: true });
  }
  return { init: { ...init, signal: ctl.signal }, done: () => clearTimeout(t) };
}

export interface FetchOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  rand?: () => number;
}

export function makeInstrumentedFetch(opts: FetchOptions = {}): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const doFetch = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
    const kind = classify(url, method);
    const read = method === "GET" || method === "HEAD";

    if (breaker.openUntil > Date.now()) {
      if (kind) recordRequest(kind, 503, 0);
      return unavailable();
    }
    if (breaker.openUntil) {
      if (breaker.trial) return unavailable(); // one trial request at a time
      breaker.trial = true;
      breaker.openUntil = 0;
    }

    const isStorage = kind === "storage";
    const maxTries = read ? 3 : 1;
    for (let attempt = 1; ; attempt++) {
      const t0 = performance.now();
      const { init: i2, done } = withTimeout(init, isStorage ? 0 : (opts.timeoutMs ?? TIMEOUT_MS));
      let res: Response | null = null;
      let status = 0;
      try {
        res = await doFetch(input, i2);
        status = res.status;
      } catch (e) {
        if (init?.signal?.aborted) {
          done();
          throw e; // the caller cancelled: not a failure of the service
        }
        status = 0;
        if (attempt >= maxTries) {
          done();
          if (kind) recordRequest(kind, 0, performance.now() - t0);
          noteResult(0);
          throw e;
        }
      } finally {
        done();
      }
      const ms = performance.now() - t0;
      const retry = attempt < maxTries && (status === 0 || status === 502 || status === 503 || status === 504);
      if (!retry) {
        if (kind) recordRequest(kind, status, ms);
        noteResult(status);
        return res!;
      }
      noteResult(status);
      if (breaker.openUntil > Date.now()) return unavailable();
      const ra = Number(res?.headers.get("retry-after"));
      const backoff = 300 * 2 ** (attempt - 1) * (0.5 + (opts.rand ?? Math.random)() * 0.5);
      await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 5000) : backoff);
    }
  };
}

export const instrumentedFetch: typeof fetch = makeInstrumentedFetch();
