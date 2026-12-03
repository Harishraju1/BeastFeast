/**
 * Server-side sign-up, confirmation resend and password reset.
 *
 * The browser no longer asks Supabase Auth to send emails (its built-in mailer allows 2 per hour for the whole
 * project, which is why only 2–3 students could register at the workshop). Instead the server:
 *  1. validates the request and applies limits that are per ACCOUNT first (a hash of the email address), with a
 *     generous per-IP limit only as a backstop, so a campus sharing one Wi-Fi address is not treated as one student;
 *  2. de-duplicates: a repeated request id returns the first answer; an address with a waiting email joins it;
 *  3. creates the unconfirmed account and a one-time link through the Auth admin API (no email is sent by Auth);
 *  4. queues the email in the database outbox; the queue worker sends it within the provider's quota and retries
 *     with backoff. The account is only confirmed when the student opens that link.
 *
 * Everything external is behind the AuthAdmin and AuthStore interfaces so the same logic runs against Supabase in
 * production and against in-memory fakes in tests and local load tests.
 */
import { createHash } from "node:crypto";
import { campusError, mobileError, niatIdError, normalizeCampus, normalizeNiatId, passwordError, toE164India } from "@/lib/validation";

export type LinkType = "signup" | "magiclink" | "recovery";
export type AdminResult = { ok: true; userId: string; tokenHash: string } | { ok: false; code: "exists" | "invalid" | "not_found" | "temporary"; message?: string };

export interface AuthAdmin {
  userState(email: string): Promise<{ userId: string; confirmed: boolean } | null>;
  niatTaken(niatId: string): Promise<boolean>;
  /** creates the unconfirmed user and returns a signup token; sends nothing */
  createUnconfirmed(input: { email: string; password: string; data: Record<string, string> }): Promise<AdminResult>;
  /**
   * A fresh one-time token for an existing user; sends nothing. "signup" re-issues the confirmation for an
   * unconfirmed account and keeps its password (a magic link would make Auth discard the password on use).
   */
  link(type: "signup" | "recovery", email: string): Promise<AdminResult>;
}

export type EmailKindDb = "verify" | "recovery";
export interface EmailStatusRow {
  status: "queued" | "sending" | "sent" | "failed" | "cancelled";
  attempts: number;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
  next_attempt_at: string | null;
  queue_ahead: number;
}
export type AuthEventKind =
  | "signup_ok" | "signup_failed" | "signup_duplicate" | "signup_rate_limited"
  | "resend_ok" | "resend_rate_limited" | "reset_ok" | "reset_rate_limited";

export interface AuthStore {
  rlTake(bucket: string, key: string, max: number, windowS: number): Promise<{ allowed: boolean; retryAfterS: number }>;
  signupBegin(requestId: string, emailHash: string): Promise<null | { status: "processing" | "done" | "failed" | "conflict"; result: StoredResult | null }>;
  signupFinish(requestId: string, status: "done" | "failed", result: StoredResult | null): Promise<void>;
  emailCooldown(email: string, kind: EmailKindDb, cooldownS: number, maxPerHour: number): Promise<{ retryAfterS: number; activeRequest: string | null; activeStatus: string | null }>;
  enqueue(requestId: string, userId: string | null, email: string, kind: EmailKindDb, link: string): Promise<{ requestId: string; status: string; created: boolean }>;
  emailStatus(requestId: string): Promise<EmailStatusRow | null>;
  event(kind: AuthEventKind, detail?: string): Promise<void>;
}

export type AuthApiStatus =
  | "verification_queued" | "pending_verification" | "already_confirmed" | "no_pending_account" | "reset_queued"
  | "cooldown" | "rate_limited" | "invalid" | "processing" | "temporary_error";
export interface AuthApiBody {
  status: AuthApiStatus;
  message: string;
  requestId?: string;
  retryAfter?: number;
  field?: string;
}
export interface StoredResult {
  http: number;
  body: AuthApiBody;
}
export interface Ctx {
  ip: string;
  siteUrl: string;
}

/** Limits. Per-account limits do the real work; per-IP ones only stop one machine flooding the service. */
export const LIMITS = {
  signupPerEmailHour: 5,
  emailCooldownS: 60,
  emailsPerAddressHour: 5,
  // A whole campus registering through one NAT address, with retries and double clicks, fits comfortably;
  // a single machine scripting fake sign-ups is still stopped (per-account limits stop the rest).
  ipPerHour: 10_000,
  statusPerRequestHour: 900,
} as const;

export const hashEmail = (email: string) => createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 40);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === "string" && UUID_RE.test(s);

export function confirmLink(siteUrl: string, tokenHash: string, type: LinkType): string {
  return `${siteUrl.replace(/\/$/, "")}/auth/confirm?token_hash=${encodeURIComponent(tokenHash)}&type=${type}`;
}

const res = (http: number, body: AuthApiBody): StoredResult => ({ http, body });
const wait = (s: number) => (s >= 90 ? `${Math.ceil(s / 60)} minutes` : `${s} seconds`);

export interface SignupInputRaw {
  requestId?: unknown;
  name?: unknown;
  email?: unknown;
  password?: unknown;
  phone?: unknown;
  niatId?: unknown;
  campus?: unknown;
}

export function validateSignup(b: SignupInputRaw): { ok: true; v: { requestId: string; name: string; email: string; password: string; phone: string; niatId: string; campus: string } } | { ok: false; field: string; message: string } {
  const s = (x: unknown) => (typeof x === "string" ? x : "");
  if (!isUuid(b.requestId)) return { ok: false, field: "requestId", message: "Invalid request. Reload the page and try again." };
  const name = s(b.name).trim();
  const email = s(b.email).trim().toLowerCase();
  const password = s(b.password);
  if (name.length < 2 || name.length > 80) return { ok: false, field: "name", message: "Enter your full name." };
  if (!EMAIL_RE.test(email) || email.length > 254) return { ok: false, field: "email", message: "Enter a valid email address." };
  const pw = passwordError(password);
  if (pw || password.length > 128) return { ok: false, field: "password", message: pw ?? "That password is too long." };
  const phoneRaw = s(b.phone);
  // the browser sends +91XXXXXXXXXX; accept the 10 national digits too
  const phoneDigits = phoneRaw.replace(/^\+91/, "");
  const m = mobileError(phoneDigits);
  if (m) return { ok: false, field: "phone", message: m };
  const n = niatIdError(s(b.niatId));
  if (n) return { ok: false, field: "niatId", message: n };
  const c = campusError(s(b.campus));
  if (c) return { ok: false, field: "campus", message: c };
  return { ok: true, v: { requestId: b.requestId, name, email, password, phone: toE164India(phoneDigits), niatId: normalizeNiatId(s(b.niatId)), campus: normalizeCampus(s(b.campus)) } };
}

async function limitIp(store: AuthStore, bucket: string, ip: string) {
  return store.rlTake(bucket, `ip:${ip || "unknown"}`, LIMITS.ipPerHour, 3600);
}

/** Queue a confirmation for an existing unconfirmed account (sign-up retried, or "resend"). */
async function queueConfirmation(admin: AuthAdmin, store: AuthStore, email: string, requestId: string, ctx: Ctx, okStatus: AuthApiStatus): Promise<StoredResult> {
  const cd = await store.emailCooldown(email, "verify", LIMITS.emailCooldownS, LIMITS.emailsPerAddressHour);
  if (cd.retryAfterS > 0) {
    if (cd.activeRequest) return res(202, { status: "pending_verification", requestId: cd.activeRequest, message: "Your confirmation email is already on its way. Check your inbox and spam folder." });
    return res(429, { status: "cooldown", retryAfter: cd.retryAfterS, message: `We sent a confirmation email recently. Check your inbox and spam folder, or ask again in ${wait(cd.retryAfterS)}.` });
  }
  const link = await admin.link("signup", email);
  if (!link.ok) return res(503, { status: "temporary_error", retryAfter: 30, message: "We couldn't prepare your confirmation email. Please try again in a moment." });
  const q = await store.enqueue(requestId, link.userId, email, "verify", confirmLink(ctx.siteUrl, link.tokenHash, "signup"));
  return res(202, { status: okStatus, requestId: q.requestId, message: "A new confirmation link is on its way. Open it on this device; check your spam folder too. Your password is the one you chose when you first signed up." });
}

export async function handleSignup(admin: AuthAdmin, store: AuthStore, raw: SignupInputRaw, ctx: Ctx): Promise<StoredResult> {
  const val = validateSignup(raw);
  if (!val.ok) return res(400, { status: "invalid", field: val.field, message: val.message });
  const v = val.v;
  const emailHash = hashEmail(v.email);

  const ipLim = await limitIp(store, "signup_ip", ctx.ip);
  if (!ipLim.allowed) {
    await store.event("signup_rate_limited", "ip");
    return res(429, { status: "rate_limited", retryAfter: ipLim.retryAfterS, message: `Too many sign-ups from this network right now. Please try again in ${wait(ipLim.retryAfterS)}.` });
  }
  const begin = await store.signupBegin(v.requestId, emailHash);
  if (begin) {
    if (begin.status === "done" && begin.result) return begin.result; // the same request again: same answer, nothing repeated
    if (begin.status === "processing") return res(409, { status: "processing", retryAfter: 2, message: "Your sign-up is still being processed. Please wait a moment." });
    if (begin.status === "conflict") return res(400, { status: "invalid", field: "requestId", message: "Invalid request. Reload the page and try again." });
  }
  const finish = async (r: StoredResult) => {
    // only final answers are remembered; temporary failures can be retried with the same request id
    await store.signupFinish(v.requestId, r.http >= 500 ? "failed" : "done", r.http >= 500 ? null : r);
    return r;
  };
  try {
    const emailLim = await store.rlTake("signup_email", emailHash, LIMITS.signupPerEmailHour, 3600);
    if (!emailLim.allowed) {
      await store.event("signup_rate_limited", "account");
      return await finish(res(429, { status: "rate_limited", retryAfter: emailLim.retryAfterS, message: `Too many sign-up attempts for this email. Please try again in ${wait(emailLim.retryAfterS)}.` }));
    }
    const state = await admin.userState(v.email);
    if (state?.confirmed) {
      await store.event("signup_duplicate", "confirmed");
      return await finish(res(409, { status: "already_confirmed", message: "An account with this email already exists. Sign in instead (or use “Forgot password?”)." }));
    }
    if (state) {
      await store.event("signup_duplicate", "unconfirmed");
      return await finish(await queueConfirmation(admin, store, v.email, v.requestId, ctx, "pending_verification"));
    }
    if (await admin.niatTaken(v.niatId)) {
      await store.event("signup_failed", "niat_taken");
      return await finish(res(409, { status: "invalid", field: "niatId", message: "This NIAT ID is already registered." }));
    }
    const created = await admin.createUnconfirmed({ email: v.email, password: v.password, data: { name: v.name, phone: v.phone, niat_id: v.niatId, campus: v.campus } });
    if (!created.ok) {
      if (created.code === "exists") {
        // created by a concurrent request a moment ago: treat as that account's confirmation
        await store.event("signup_duplicate", "race");
        return await finish(await queueConfirmation(admin, store, v.email, v.requestId, ctx, "pending_verification"));
      }
      if (created.code === "invalid") {
        await store.event("signup_failed", "rejected");
        return await finish(res(400, { status: "invalid", message: created.message ?? "We couldn't create the account. Check your NIAT Student ID, campus name and mobile number — the NIAT ID may already be registered." }));
      }
      await store.event("signup_failed", "temporary");
      return await finish(res(503, { status: "temporary_error", retryAfter: 15, message: "Sign-up is busy right now. Please try again in a moment — your details are still filled in." }));
    }
    const q = await store.enqueue(v.requestId, created.userId, v.email, "verify", confirmLink(ctx.siteUrl, created.tokenHash, "signup"));
    await store.event("signup_ok");
    return await finish(res(202, { status: "verification_queued", requestId: q.requestId, message: "Account created. Check your email to confirm it, then sign in." }));
  } catch (e) {
    await store.event("signup_failed", "exception").catch(() => {});
    await store.signupFinish(v.requestId, "failed", null).catch(() => {});
    throw e;
  }
}

export async function handleResend(admin: AuthAdmin, store: AuthStore, raw: { email?: unknown; requestId?: unknown }, ctx: Ctx): Promise<StoredResult> {
  const email = typeof raw.email === "string" ? raw.email.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email)) return res(400, { status: "invalid", field: "email", message: "Enter a valid email address." });
  const requestId = isUuid(raw.requestId) ? raw.requestId : crypto.randomUUID();
  const ipLim = await limitIp(store, "resend_ip", ctx.ip);
  if (!ipLim.allowed) {
    await store.event("resend_rate_limited", "ip");
    return res(429, { status: "rate_limited", retryAfter: ipLim.retryAfterS, message: `Too many requests from this network. Please try again in ${wait(ipLim.retryAfterS)}.` });
  }
  const lim = await store.rlTake("resend_email", hashEmail(email), 10, 3600);
  if (!lim.allowed) {
    await store.event("resend_rate_limited", "account");
    return res(429, { status: "rate_limited", retryAfter: lim.retryAfterS, message: `Too many requests for this email. Please try again in ${wait(lim.retryAfterS)}.` });
  }
  // Same answer for unknown, confirmed, waiting and cooling-down addresses, so this cannot be used to find out
  // who is registered. The per-address limit above counts every address the same way.
  const generic = res(202, { status: "verification_queued", message: "If this email has an account waiting for confirmation, a new link is on its way — check your spam folder too, and allow a few minutes. Already confirmed? Just sign in with your password." });
  const state = await admin.userState(email);
  if (!state || state.confirmed) return generic;
  const r = await queueConfirmation(admin, store, email, requestId, ctx, "verification_queued");
  if (r.http >= 500) return r; // honest "try again" during an outage
  if (r.body.status === "verification_queued") await store.event("resend_ok");
  else await store.event("resend_rate_limited", "cooldown");
  return generic;
}

/** Same answer whether or not the address has an account, so this cannot be used to look up who is registered. */
export async function handleReset(admin: AuthAdmin, store: AuthStore, raw: { email?: unknown }, ctx: Ctx): Promise<StoredResult> {
  const email = typeof raw.email === "string" ? raw.email.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email)) return res(400, { status: "invalid", field: "email", message: "Enter a valid email address." });
  const generic = res(202, { status: "reset_queued", message: "If an account uses this email, a reset link is on its way. Check your spam folder too." });
  const ipLim = await limitIp(store, "reset_ip", ctx.ip);
  if (!ipLim.allowed) {
    await store.event("reset_rate_limited", "ip");
    return res(429, { status: "rate_limited", retryAfter: ipLim.retryAfterS, message: `Too many requests from this network. Please try again in ${wait(ipLim.retryAfterS)}.` });
  }
  const lim = await store.rlTake("reset_email", hashEmail(email), 5, 3600);
  if (!lim.allowed) {
    await store.event("reset_rate_limited", "account");
    return res(429, { status: "rate_limited", retryAfter: lim.retryAfterS, message: `Too many reset requests for this email. Please try again in ${wait(lim.retryAfterS)}.` });
  }
  const state = await admin.userState(email);
  if (!state) return generic;
  const cd = await store.emailCooldown(email, "recovery", LIMITS.emailCooldownS, LIMITS.emailsPerAddressHour);
  if (cd.retryAfterS > 0) return generic; // one is already on its way or was just sent
  const link = await admin.link("recovery", email);
  if (!link.ok) return res(503, { status: "temporary_error", retryAfter: 30, message: "We couldn't prepare the reset email. Please try again in a moment." });
  await store.enqueue(crypto.randomUUID(), link.userId, email, "recovery", confirmLink(ctx.siteUrl, link.tokenHash, "recovery"));
  await store.event("reset_ok");
  return generic;
}

/** Per-instance fixed-window counter (bounded: the map is dropped every window). */
const statusLimiter = (() => {
  let win = 0;
  let hits = new Map<string, number>();
  return {
    take(key: string) {
      const w = Math.floor(Date.now() / 3_600_000);
      if (w !== win || hits.size > 50_000) {
        win = w;
        hits = new Map();
      }
      const n = (hits.get(key) ?? 0) + 1;
      hits.set(key, n);
      return n <= LIMITS.statusPerRequestHour;
    },
  };
})();

export interface EmailStatusBody {
  status: EmailStatusRow["status"] | "unknown";
  queueAhead?: number;
  attempts?: number;
  sentAt?: string | null;
  nextAttemptAt?: string | null;
  message: string;
}
export async function handleStatus(store: AuthStore, requestId: unknown): Promise<{ http: number; body: EmailStatusBody }> {
  if (!isUuid(requestId)) return { http: 400, body: { status: "unknown", message: "Invalid request id." } };
  // polls are cheap reads; limit them in this server's memory instead of spending a database write on each one
  if (!statusLimiter.take(requestId)) return { http: 429, body: { status: "unknown", message: "Checking too often. Please wait a minute." } };
  const s = await store.emailStatus(requestId);
  if (!s) return { http: 404, body: { status: "unknown", message: "No email found for this request." } };
  const msg =
    s.status === "sent" ? "Accepted by our mail server. It usually arrives within a few minutes — check your inbox and spam folder."
    : s.status === "failed" ? "We could not send this email. Press “Resend confirmation email”, or ask a club admin."
    : s.status === "cancelled" ? "This email expired before it could be sent. Press “Resend confirmation email”."
    : s.attempts > 0 && s.last_error ? "The email service is busy; we will retry automatically."
    : s.queue_ahead > 0 ? `Queued — ${s.queue_ahead} email${s.queue_ahead === 1 ? "" : "s"} ahead of yours.`
    : "Sending now…";
  return { http: 200, body: { status: s.status, queueAhead: s.queue_ahead, attempts: s.attempts, sentAt: s.sent_at, nextAttemptAt: s.next_attempt_at, message: msg } };
}
