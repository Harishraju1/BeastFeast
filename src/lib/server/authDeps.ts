/**
 * Chooses how the server auth routes run:
 *  - "supabase": SUPABASE_SERVICE_ROLE_KEY (server-only env) and at least one email provider are configured.
 *  - "memory":   BEAST_LOADTEST_MEMORY=1 on a machine that is not Vercel — local tests and load tests only.
 *  - null:       not configured. The routes answer 501 and the browser falls back to the previous direct sign-up.
 */
import { after } from "next/server";
import { type AuthAdmin, type AuthStore, confirmLink } from "@/lib/auth/serverAuth";
import { MemoryAuth } from "@/lib/auth/memoryDeps";
import { type FreshLink, processQueue, type OutboxStore, type QueueRunResult } from "@/lib/email/queue";
import { type EmailProvider, mockProvider, providersFromEnv, smtpProvider } from "@/lib/email/providers";
import { SupabaseAuthDeps, serviceClient } from "./supabaseAuthDeps";

export interface AuthDeps {
  mode: "supabase" | "memory";
  admin: AuthAdmin;
  store: AuthStore;
  outbox: OutboxStore;
  providers: EmailProvider[];
  /** re-issues the one-time link of a job that waited (for example for the next day's SMTP quota) */
  freshLink: FreshLink;
  rollup(route: string, status: number, ms: number): Promise<void>;
  /** memory mode only: lets the load test redeem links like a student opening the email */
  memory?: MemoryAuth;
}

/** A job that waited gets a new link just before sending; an account confirmed meanwhile gets no email. */
export function makeFreshLink(admin: AuthAdmin, site: string): FreshLink {
  return async (job) => {
    const type = job.kind === "recovery" ? "recovery" : "signup";
    if (type === "signup") {
      const st = await admin.userState(job.email);
      if (!st || st.confirmed) return "skip";
    }
    const r = await admin.link(type, job.email);
    if (r.ok) return confirmLink(site, r.tokenHash, type);
    return r.code === "not_found" || r.code === "exists" ? "skip" : null;
  };
}

export interface AuthConfigStatus {
  mode: "supabase" | "memory" | "not_configured";
  serviceKey: boolean;
  providers: { name: string; perDay: number; perMinute: number }[];
  missing: string[];
  siteUrl: string;
}

let cached: AuthDeps | null | undefined;

export function siteUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SITE_URL) return env.SITE_URL.replace(/\/$/, "");
  if (env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${env.VERCEL_PROJECT_PRODUCTION_URL}`;
  return `http://localhost:${env.PORT ?? 3000}`;
}

export function authConfigStatus(env: NodeJS.ProcessEnv = process.env): AuthConfigStatus {
  const memory = env.BEAST_LOADTEST_MEMORY === "1" && !env.VERCEL;
  const { providers, missing } = memory ? { providers: [mockProvider()], missing: [] } : providersFromEnv(env);
  const serviceKey = Boolean(env.SUPABASE_SERVICE_ROLE_KEY && (env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL));
  const m = [...missing];
  if (!memory && !serviceKey) m.push("SUPABASE_SERVICE_ROLE_KEY");
  if (!memory && !env.EMAIL_PROVIDERS) m.push("EMAIL_PROVIDERS");
  if (!memory && !env.EMAIL_FROM) m.push("EMAIL_FROM");
  return {
    mode: memory ? "memory" : serviceKey && providers.length ? "supabase" : "not_configured",
    serviceKey,
    providers: providers.map((p) => ({ name: p.name, perDay: p.perDay, perMinute: p.perMinute })),
    missing: [...new Set(m)],
    siteUrl: siteUrl(env),
  };
}

export function getAuthDeps(): AuthDeps | null {
  if (cached !== undefined) return cached;
  const env = process.env;
  if (env.BEAST_LOADTEST_MEMORY === "1" && !env.VERCEL) {
    const mem = new MemoryAuth();
    mem.adminLatencyMs = Number(env.LOADTEST_ADMIN_LATENCY_MS ?? 0);
    // LOADTEST_SMTP_URL: send through a real SMTP conversation to a local test server (never a real mailbox)
    const providers = env.LOADTEST_SMTP_URL
      ? [smtpProvider(env.LOADTEST_SMTP_URL, "BEAST FEAST <loadtest@beast.test>", Number(env.SMTP_PER_DAY ?? 100_000), Number(env.SMTP_PER_MINUTE ?? 100_000))]
      : [mockProvider({ latencyMs: Number(env.EMAIL_MOCK_LATENCY_MS ?? 0), failRate: Number(env.EMAIL_MOCK_FAIL_RATE ?? 0), perMinute: Number(env.EMAIL_MOCK_PER_MINUTE ?? 100_000) })];
    cached = { mode: "memory", admin: mem, store: mem, outbox: mem, providers, freshLink: makeFreshLink(mem, siteUrl(env)), rollup: async () => {}, memory: mem };
    return cached;
  }
  const url = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const { providers } = providersFromEnv(env);
  if (!url || !key || !providers.length) {
    cached = null;
    return cached;
  }
  const deps = new SupabaseAuthDeps(serviceClient(url, key));
  cached = { mode: "supabase", admin: deps, store: deps, outbox: deps, providers, freshLink: makeFreshLink(deps, siteUrl(env)), rollup: (r, s, ms) => deps.rollup(r, s, ms) };
  return cached;
}

/**
 * Work the queue after the response is sent (serverless-friendly: no always-on worker needed).
 * Coalesced per server instance: while one run is going, further requests only mark "run again", so 1,000
 * simultaneous sign-ups cause a few queue runs, not 1,000. Status polls (force = false) run the queue at most
 * every 3 seconds per instance.
 */
let running: Promise<void> | null = null;
let again = false;
let lastRun = 0;
async function runCoalesced(deps: AuthDeps, max: number) {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    try {
      do {
        again = false;
        lastRun = Date.now();
        const r = await processQueue(deps.outbox, deps.providers, { max, freshLink: deps.freshLink });
        // keep going while there was a full batch, quota left and the SMTP server working
        if (r.claimed >= max && !r.quotaExhausted && !r.halted) again = true;
      } while (again);
    } catch (e) {
      console.warn("email queue run failed:", (e as Error).message);
    } finally {
      running = null;
    }
  })();
  return running;
}

export function drainSoon(deps: AuthDeps, opts: { force?: boolean; max?: number } = {}) {
  const force = opts.force ?? true;
  if (!force && (running || Date.now() - lastRun < 3000)) return;
  const max = opts.max ?? 20;
  try {
    after(() => runCoalesced(deps, max));
  } catch {
    // outside a request scope (tests): run now without waiting
    void runCoalesced(deps, max);
  }
}

export async function drainNow(deps: AuthDeps, max = 25): Promise<QueueRunResult> {
  return processQueue(deps.outbox, deps.providers, { max, freshLink: deps.freshLink });
}

export function clientIp(req: Request): string {
  const h = req.headers;
  return (h.get("x-forwarded-for")?.split(",")[0] ?? h.get("x-real-ip") ?? "").trim() || "unknown";
}

/** Measure a route and record it (fire-and-forget) for the EVENT CAPACITY report. */
export async function timed(deps: AuthDeps | null, route: string, fn: () => Promise<Response>): Promise<Response> {
  const t0 = performance.now();
  let status = 500;
  try {
    const r = await fn();
    status = r.status;
    return r;
  } finally {
    const ms = performance.now() - t0;
    if (deps) {
      try {
        after(() => deps.rollup(route, status, ms).catch(() => {}));
      } catch {
        /* outside a request */
      }
    }
  }
}
