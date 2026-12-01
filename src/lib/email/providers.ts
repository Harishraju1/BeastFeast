/**
 * Email delivery for the outbox: our own SMTP server only (no email API services).
 *
 * Configured from server-only environment variables (never NEXT_PUBLIC_):
 *   EMAIL_PROVIDERS   "smtp" (or "mock" for tests and load tests, which sends nothing)
 *   EMAIL_FROM        "BEAST FEAST <address@gmail.com>"; for Gmail it must be the account's own address
 *   SMTP_URL          smtps://user%40gmail.com:app-password@smtp.gmail.com:465   (465 = TLS from the start)
 *                     smtp://user:pass@host:587                                     (587 = STARTTLS, required)
 *   SMTP_PER_DAY      default 450: personal Gmail allows about 500 a day (rolling 24 h); keep some headroom
 *   SMTP_PER_MINUTE   default 20: spreads a burst so Gmail does not throttle the account
 *
 * A send result says what the SMTP server did: "accepted" (250 reply) is NOT proof the email reached the inbox.
 * Failures are classified so the queue and the admin page can tell connection, login, quota and rejected apart.
 */
import { isIP } from "node:net";
export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** stable per outbox job; sent as a header so a retried send can be recognised */
  idempotencyKey: string;
}
export type SmtpFailure = "connection" | "auth" | "quota" | "rejected" | "temporary";
export type SendResult =
  | { ok: true; id: string; response?: string; ms?: number }
  | { ok: false; retryable: boolean; error: string; retryAfterS?: number; quotaExceeded?: boolean; category?: SmtpFailure; ms?: number };

export interface EmailProvider {
  name: string;
  perMinute: number;
  perDay: number;
  send(m: EmailMessage): Promise<SendResult>;
}

const TIMEOUT_MS = 15_000;
const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);

/** nodemailer options from an smtp(s):// URL. Port 465 → implicit TLS; anything else → STARTTLS is required. */
export function smtpOptions(url: string) {
  const u = new URL(url);
  const port = Number(u.port) || (u.protocol === "smtps:" ? 465 : 587);
  const secure = u.protocol === "smtps:" || port === 465;
  // only for the local test SMTP server in load tests: accept its self-signed certificate
  const selfSigned = u.searchParams.get("selfsigned") === "1" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  return {
    host: u.hostname, port, secure, requireTLS: !secure,
    // SNI name for certificate checks (Node refuses an IP address here, so only for host names)
    tls: { minVersion: "TLSv1.2" as const, ...(isIP(u.hostname) ? {} : { servername: u.hostname }), ...(selfSigned ? { rejectUnauthorized: false } : {}) },
    auth: u.username ? { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password).replace(/\s+/g, "") } : undefined,
    connectionTimeout: TIMEOUT_MS, greetingTimeout: TIMEOUT_MS, socketTimeout: TIMEOUT_MS * 2,
  };
}

/** What an SMTP error means for the queue. Gmail codes: 535 5.7.8 bad login, 534 5.7.9 app password needed,
 *  550 5.4.5 / 421 4.7.0 daily or rate limit, 550 5.1.1 no such mailbox, 4xx = try again later. */
export function classifySmtpError(e: { code?: string; responseCode?: number; message?: string; response?: string }): { category: SmtpFailure; retryable: boolean; quota: boolean; error: string } {
  const code = e.responseCode ?? 0;
  const text = `${e.response ?? ""} ${e.message ?? ""}`;
  const short = (e.response ?? e.message ?? "smtp error").replace(/\s+/g, " ").slice(0, 160);
  if (e.code === "EAUTH" || code === 535 || code === 534 || /5\.7\.(8|9|0)\b.*(auth|password|credential)|username and password/i.test(text))
    return { category: "auth", retryable: true, quota: false, error: `SMTP login failed (${code || e.code}): ${short}` }; // retried slowly: an admin can fix the password
  if (/5\.4\.5|quota|sending limit|daily user|too many|rate limit|4\.7\.0|try again later/i.test(text) || code === 421 || code === 452 || code === 454)
    return { category: "quota", retryable: true, quota: true, error: `SMTP limit reached (${code}): ${short}` };
  if (!code || ["ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS", "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "ETLS"].includes(e.code ?? ""))
    return { category: "connection", retryable: true, quota: false, error: `SMTP connection failed (${e.code ?? "no reply"}): ${short}` };
  if (code >= 400 && code < 500) return { category: "temporary", retryable: true, quota: false, error: `SMTP temporary failure (${code}): ${short}` };
  return { category: "rejected", retryable: false, quota: false, error: `SMTP rejected the message (${code}): ${short}` };
}

type Transport = { sendMail(o: Record<string, unknown>): Promise<{ messageId?: string; response?: string; accepted?: unknown[]; rejected?: unknown[] }> };

export function smtpProvider(url: string, from: string, perDay: number, perMinute: number, transportFactory?: () => Promise<Transport>): EmailProvider {
  let transport: Promise<Transport> | null = null;
  const get = () =>
    (transport ??= transportFactory?.() ?? import("nodemailer").then((nm) => nm.createTransport({ ...smtpOptions(url), pool: true, maxConnections: 3, maxMessages: 100 }) as unknown as Transport));
  return {
    name: "smtp",
    perDay,
    perMinute,
    async send(m) {
      const t = Date.now();
      try {
        const info = await (await get()).sendMail({ from, to: m.to, subject: m.subject, html: m.html, text: m.text, headers: { "X-Entity-Ref-ID": m.idempotencyKey } });
        if (info.rejected?.length) return { ok: false, retryable: false, category: "rejected", error: "SMTP rejected the recipient", ms: Date.now() - t };
        return { ok: true, id: String(info.messageId ?? ""), response: String(info.response ?? "").slice(0, 80), ms: Date.now() - t };
      } catch (e) {
        const c = classifySmtpError(e as never);
        if (c.category === "connection" || c.category === "auth") transport = null; // reconnect next time
        return { ok: false, retryable: c.retryable, error: c.error, quotaExceeded: c.quota, category: c.category, ms: Date.now() - t };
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
      if (opts.failRate && Math.random() < opts.failRate) return { ok: false, retryable: true, category: "temporary", error: "mock: simulated failure" };
      mockOutbox.push({ to: m.to, subject: m.subject, text: m.text, at: Date.now() });
      if (mockOutbox.length > 5000) mockOutbox.splice(0, mockOutbox.length - 5000);
      return { ok: true, id: `mock-${m.idempotencyKey}`, response: "250 mock accepted", ms: opts.latencyMs ?? 0 };
    },
  };
}

export function emailFrom(env: NodeJS.ProcessEnv = process.env): string {
  return env.EMAIL_FROM?.trim() || "BEAST FEAST <no-reply@example.com>";
}

/** Providers in the configured order (SMTP only, or mock). Missing settings are named in `missing`. */
export function providersFromEnv(env: NodeJS.ProcessEnv = process.env): { providers: EmailProvider[]; missing: string[] } {
  const order = (env.EMAIL_PROVIDERS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const from = emailFrom(env);
  const providers: EmailProvider[] = [];
  const missing: string[] = [];
  for (const p of order) {
    if (p === "smtp") {
      if (env.SMTP_URL) providers.push(smtpProvider(env.SMTP_URL, from, num(env.SMTP_PER_DAY, 450), num(env.SMTP_PER_MINUTE, 20)));
      else missing.push("SMTP_URL");
    } else if (p === "mock") {
      providers.push(mockProvider({ latencyMs: num(env.EMAIL_MOCK_LATENCY_MS, 0), failRate: num(env.EMAIL_MOCK_FAIL_RATE, 0) }));
    } else missing.push(`unsupported provider "${p}" (only smtp is used)`);
  }
  if (!env.EMAIL_FROM?.trim() && order.includes("smtp")) missing.push("EMAIL_FROM");
  return { providers, missing };
}
