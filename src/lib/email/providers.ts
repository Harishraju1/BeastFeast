/**
 * Email providers for the outbox. Each one reports success, a retryable failure (throttled, provider down) or a
 * permanent failure (bad address, bad key), plus "quota exceeded" so the worker can move to the next provider.
 *
 * Configured from server-only environment variables (never NEXT_PUBLIC_):
 *   EMAIL_PROVIDERS   order to try, e.g. "brevo,smtp,resend" (or "mock" for tests and load tests)
 *   EMAIL_FROM        "BEAST FEAST <no-reply@your-domain>" (must be a sender the provider has verified)
 *   BREVO_API_KEY     BREVO_PER_DAY (default 300)   BREVO_PER_MINUTE (default 60)
 *   SMTP_URL          e.g. smtps://user:app-password@smtp.gmail.com:465   SMTP_PER_DAY (500)   SMTP_PER_MINUTE (20)
 *   RESEND_API_KEY    RESEND_PER_DAY (default 100)  RESEND_PER_MINUTE (default 100)
 * The per-day defaults are the providers' free-plan limits; raise them only to match the plan you have.
 */
import { isRetryableStatus, parseRetryAfter } from "./backoff";

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** stable per outbox job, so a retried send is not delivered twice where the provider supports it */
  idempotencyKey: string;
}
export type SendResult =
  | { ok: true; id: string }
  | { ok: false; retryable: boolean; error: string; retryAfterS?: number; quotaExceeded?: boolean };

export interface EmailProvider {
  name: string;
  perMinute: number;
  perDay: number;
  send(m: EmailMessage): Promise<SendResult>;
}

const TIMEOUT_MS = 15_000;
const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);

async function post(url: string, headers: Record<string, string>, body: unknown): Promise<Response> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: ctl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function httpResult(res: Response, idField: string): Promise<SendResult> {
  let json: Record<string, unknown> = {};
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    /* empty body */
  }
  if (res.ok) return { ok: true, id: String(json[idField] ?? "") };
  const msg = String(json.message ?? json.name ?? json.code ?? res.statusText ?? "error").slice(0, 200);
  const quota = res.status === 429 && /quota|daily|limit/i.test(msg);
  return { ok: false, retryable: isRetryableStatus(res.status), error: `HTTP ${res.status}: ${msg}`, retryAfterS: parseRetryAfter(res.headers.get("retry-after")), quotaExceeded: quota };
}

function parseFrom(from: string): { email: string; name?: string } {
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(from);
  return m ? { name: m[1].replace(/^"|"$/g, "") || undefined, email: m[2] } : { email: from.trim() };
}

export function resendProvider(apiKey: string, from: string, perDay: number, perMinute: number): EmailProvider {
  return {
    name: "resend",
    perDay,
    perMinute,
    async send(m) {
      try {
        const res = await post("https://api.resend.com/emails", { authorization: `Bearer ${apiKey}`, "idempotency-key": m.idempotencyKey }, { from, to: [m.to], subject: m.subject, html: m.html, text: m.text });
        return await httpResult(res, "id");
      } catch (e) {
        return { ok: false, retryable: true, error: `network: ${(e as Error).message}`.slice(0, 200) };
      }
    },
  };
}

export function brevoProvider(apiKey: string, from: string, perDay: number, perMinute: number): EmailProvider {
  const sender = parseFrom(from);
  return {
    name: "brevo",
    perDay,
    perMinute,
    async send(m) {
      try {
        const res = await post("https://api.brevo.com/v3/smtp/email", { "api-key": apiKey, accept: "application/json" }, {
          sender, to: [{ email: m.to }], subject: m.subject, htmlContent: m.html, textContent: m.text, headers: { "X-Idempotency-Key": m.idempotencyKey },
        });
        return await httpResult(res, "messageId");
      } catch (e) {
        return { ok: false, retryable: true, error: `network: ${(e as Error).message}`.slice(0, 200) };
      }
    },
  };
}

export function smtpProvider(url: string, from: string, perDay: number, perMinute: number): EmailProvider {
  let transport: Promise<{ sendMail(o: Record<string, unknown>): Promise<{ messageId?: string }> }> | null = null;
  const get = () =>
    (transport ??= import("nodemailer").then((nm) => {
      const u = new URL(url); // smtps://user:pass@host:465 or smtp://user:pass@host:587
      const secure = u.protocol === "smtps:";
      return nm.createTransport({
        host: u.hostname, port: Number(u.port) || (secure ? 465 : 587), secure,
        auth: u.username ? { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password) } : undefined,
        pool: true, maxConnections: 3, connectionTimeout: TIMEOUT_MS, greetingTimeout: TIMEOUT_MS, socketTimeout: TIMEOUT_MS * 2,
      }) as unknown as { sendMail(o: Record<string, unknown>): Promise<{ messageId?: string }> };
    }));
  return {
    name: "smtp",
    perDay,
    perMinute,
    async send(m) {
      try {
        const info = await (await get()).sendMail({ from, to: m.to, subject: m.subject, html: m.html, text: m.text, messageId: undefined, headers: { "X-Entity-Ref-ID": m.idempotencyKey } });
        return { ok: true, id: String(info.messageId ?? "") };
      } catch (e) {
        const err = e as { responseCode?: number; message?: string };
        const code = err.responseCode ?? 0;
        const msg = String(err.message ?? "smtp error").slice(0, 200);
        // Gmail: "550 5.4.5 Daily user sending quota exceeded"; 4xx replies are temporary by definition
        const quota = /quota|daily|too many|rate/i.test(msg);
        return { ok: false, retryable: quota || code === 0 || (code >= 400 && code < 500), error: `SMTP ${code || "connection"}: ${msg}`, quotaExceeded: quota };
      }
    },
  };
}

/** Test and load-test provider: never sends anything. Latency and failure rate are adjustable. */
export const mockOutbox: { to: string; subject: string; text: string; at: number }[] = [];
export function mockProvider(opts: { perDay?: number; perMinute?: number; latencyMs?: number; failRate?: number; name?: string } = {}): EmailProvider {
  return {
    name: opts.name ?? "mock",
    perDay: opts.perDay ?? 100_000,
    perMinute: opts.perMinute ?? 100_000,
    async send(m) {
      if (opts.latencyMs) await new Promise((r) => setTimeout(r, opts.latencyMs));
      if (opts.failRate && Math.random() < opts.failRate) return { ok: false, retryable: true, error: "mock: simulated failure" };
      mockOutbox.push({ to: m.to, subject: m.subject, text: m.text, at: Date.now() });
      if (mockOutbox.length > 5000) mockOutbox.splice(0, mockOutbox.length - 5000);
      return { ok: true, id: `mock-${m.idempotencyKey}` };
    },
  };
}

export function emailFrom(env: NodeJS.ProcessEnv = process.env): string {
  return env.EMAIL_FROM?.trim() || "BEAST FEAST <no-reply@example.com>";
}

/** Providers in the configured order. Providers missing their credentials are skipped (and named in `missing`). */
export function providersFromEnv(env: NodeJS.ProcessEnv = process.env): { providers: EmailProvider[]; missing: string[] } {
  const order = (env.EMAIL_PROVIDERS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const from = emailFrom(env);
  const providers: EmailProvider[] = [];
  const missing: string[] = [];
  for (const p of order) {
    if (p === "resend") {
      if (env.RESEND_API_KEY) providers.push(resendProvider(env.RESEND_API_KEY, from, num(env.RESEND_PER_DAY, 100), num(env.RESEND_PER_MINUTE, 100)));
      else missing.push("RESEND_API_KEY");
    } else if (p === "brevo") {
      if (env.BREVO_API_KEY) providers.push(brevoProvider(env.BREVO_API_KEY, from, num(env.BREVO_PER_DAY, 300), num(env.BREVO_PER_MINUTE, 60)));
      else missing.push("BREVO_API_KEY");
    } else if (p === "smtp") {
      if (env.SMTP_URL) providers.push(smtpProvider(env.SMTP_URL, from, num(env.SMTP_PER_DAY, 500), num(env.SMTP_PER_MINUTE, 20)));
      else missing.push("SMTP_URL");
    } else if (p === "mock") {
      providers.push(mockProvider({ latencyMs: num(env.EMAIL_MOCK_LATENCY_MS, 0), failRate: num(env.EMAIL_MOCK_FAIL_RATE, 0) }));
    } else missing.push(`unknown provider "${p}"`);
  }
  return { providers, missing };
}
