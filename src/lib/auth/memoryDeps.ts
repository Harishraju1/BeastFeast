/**
 * In-memory AuthAdmin / AuthStore / OutboxStore with the same rules as the database functions in migration 0019.
 * Used by unit tests and by the local load test (BEAST_LOADTEST_MEMORY=1, refused on Vercel) so thousands of
 * sign-ups can be exercised without touching the production database or sending a single real email.
 */
import { randomUUID } from "node:crypto";
import type { AdminResult, AuthAdmin, AuthEventKind, AuthStore, EmailKindDb, EmailStatusRow, StoredResult } from "./serverAuth";
import type { FinishInput, OutboxJob, OutboxStore, SmtpCheck } from "@/lib/email/queue";

interface User { id: string; email: string; confirmed: boolean; niat: string; token: string | null }
interface Job extends OutboxJob {
  status: EmailStatusRow["status"]; next_attempt_at: number; locked_at: number | null; created_at: number; sent_at: number | null;
  provider: string | null; last_error: string | null; user_id: string | null; smtp_ms?: number | null; smtp_response?: string | null; fail_category?: string | null;
}

export class MemoryAuth implements AuthAdmin, AuthStore, OutboxStore {
  users = new Map<string, User>();
  limits = new Map<string, number>();
  requests = new Map<string, { emailHash: string; status: "processing" | "done" | "failed"; result: StoredResult | null; at: number }>();
  jobs: Job[] = [];
  events: { kind: AuthEventKind; detail?: string; at: number }[] = [];
  /** test hooks */
  failCreate: AdminResult | null = null;
  adminLatencyMs = 0;
  now = () => Date.now();

  private async lag() {
    if (this.adminLatencyMs) await new Promise((r) => setTimeout(r, this.adminLatencyMs));
  }

  // ── AuthAdmin ──
  async userState(email: string) {
    await this.lag();
    const u = this.users.get(email.trim().toLowerCase());
    return u ? { userId: u.id, confirmed: u.confirmed } : null;
  }
  async niatTaken(niat: string) {
    for (const u of this.users.values()) if (u.niat === niat) return true;
    return false;
  }
  async createUnconfirmed(input: { email: string; password: string; data: Record<string, string> }): Promise<AdminResult> {
    await this.lag();
    if (this.failCreate) return this.failCreate;
    const key = input.email.trim().toLowerCase();
    if (this.users.has(key)) return { ok: false, code: "exists" };
    const u: User = { id: randomUUID(), email: key, confirmed: false, niat: input.data.niat_id ?? "", token: randomUUID() };
    this.users.set(key, u);
    return { ok: true, userId: u.id, tokenHash: u.token! };
  }
  async link(_type: "signup" | "recovery", email: string): Promise<AdminResult> {
    await this.lag();
    const u = this.users.get(email.trim().toLowerCase());
    if (!u) return { ok: false, code: "not_found" };
    u.token = randomUUID(); // a new token replaces the old one, as in Auth
    return { ok: true, userId: u.id, tokenHash: u.token };
  }
  /** what opening the emailed link does */
  confirm(tokenHash: string): boolean {
    for (const u of this.users.values()) if (u.token === tokenHash) {
      u.confirmed = true;
      u.token = null;
      return true;
    }
    return false;
  }

  // ── AuthStore ──
  async rlTake(bucket: string, key: string, max: number, windowS: number) {
    const win = Math.floor(this.now() / 1000 / windowS) * windowS;
    const k = `${bucket}|${key}|${win}`;
    const hits = (this.limits.get(k) ?? 0) + 1;
    this.limits.set(k, hits);
    return { allowed: hits <= max, retryAfterS: hits <= max ? 0 : Math.max(1, Math.ceil(win + windowS - this.now() / 1000)) };
  }
  async signupBegin(requestId: string, emailHash: string) {
    const r = this.requests.get(requestId);
    if (!r) {
      this.requests.set(requestId, { emailHash, status: "processing", result: null, at: this.now() });
      return null;
    }
    if (r.emailHash !== emailHash) return { status: "conflict" as const, result: null };
    if (r.status === "failed" || (r.status === "processing" && this.now() - r.at > 120_000)) {
      Object.assign(r, { status: "processing", result: null, at: this.now() });
      return null;
    }
    return { status: r.status, result: r.result };
  }
  async signupFinish(requestId: string, status: "done" | "failed", result: StoredResult | null) {
    const r = this.requests.get(requestId);
    if (r) Object.assign(r, { status, result, at: this.now() });
  }
  async emailCooldown(email: string, kind: EmailKindDb, cooldownS: number, maxPerHour: number) {
    const e = email.trim().toLowerCase();
    const mine = this.jobs.filter((j) => j.email === e && j.kind === kind);
    const active = mine.find((j) => j.status === "queued" || j.status === "sending");
    const hour = mine.filter((j) => j.created_at > this.now() - 3600_000);
    const last = Math.max(0, ...hour.map((j) => j.created_at));
    let retryAfterS = 0;
    if (last && last > this.now() - cooldownS * 1000) retryAfterS = Math.max(1, Math.ceil((last + cooldownS * 1000 - this.now()) / 1000));
    else if (hour.length >= maxPerHour) retryAfterS = Math.max(1, Math.ceil((Math.min(...hour.map((j) => j.created_at)) + 3600_000 - this.now()) / 1000));
    return { retryAfterS, activeRequest: active?.request_id ?? null, activeStatus: active?.status ?? null };
  }
  async enqueue(requestId: string, userId: string | null, email: string, kind: EmailKindDb, link: string) {
    const e = email.trim().toLowerCase();
    const same = this.jobs.find((j) => j.request_id === requestId);
    if (same) return { requestId: same.request_id, status: same.status, created: false };
    const active = this.jobs.find((j) => j.email === e && j.kind === kind && (j.status === "queued" || j.status === "sending"));
    if (active) {
      active.link = link;
      return { requestId: active.request_id, status: active.status, created: false };
    }
    const j: Job = { id: randomUUID(), request_id: requestId, user_id: userId, email: e, kind, link, attempts: 0, max_attempts: 6, status: "queued", next_attempt_at: this.now(), locked_at: null, created_at: this.now(), sent_at: null, provider: null, last_error: null };
    this.jobs.push(j);
    return { requestId, status: "queued", created: true };
  }
  async emailStatus(requestId: string): Promise<EmailStatusRow | null> {
    const j = this.jobs.find((x) => x.request_id === requestId);
    if (!j) return null;
    const ahead = j.status === "queued" ? this.jobs.filter((x) => (x.status === "queued" || x.status === "sending") && x.created_at < j.created_at).length : 0;
    return {
      status: j.status, attempts: j.attempts, last_error: j.last_error ? (j.status === "failed" ? "The email could not be delivered." : "Retrying shortly.") : null,
      created_at: new Date(j.created_at).toISOString(), sent_at: j.sent_at ? new Date(j.sent_at).toISOString() : null,
      next_attempt_at: new Date(j.next_attempt_at).toISOString(), queue_ahead: ahead,
    };
  }
  async event(kind: AuthEventKind, detail?: string) {
    this.events.push({ kind, detail, at: this.now() });
    if (this.events.length > 50_000) this.events.splice(0, 10_000);
  }

  // ── OutboxStore ──
  async claim(limit: number): Promise<OutboxJob[]> {
    const now = this.now();
    for (const j of this.jobs) if (j.status === "sending" && j.locked_at! < now - 120_000 && j.attempts >= j.max_attempts) Object.assign(j, { status: "failed", link: null, locked_at: null });
    const due = this.jobs
      .filter((j) => (j.status === "queued" && j.next_attempt_at <= now) || (j.status === "sending" && j.locked_at! < now - 120_000))
      .sort((a, b) => a.next_attempt_at - b.next_attempt_at)
      .slice(0, Math.max(0, limit));
    for (const j of due) Object.assign(j, { status: "sending", locked_at: now, attempts: j.attempts + 1 });
    return due.map((j) => ({ ...j }));
  }
  checks: SmtpCheck[] = [];
  async recordCheck(c: SmtpCheck) {
    this.checks.push(c);
  }
  async finish(id: string, r: FinishInput) {
    const j = this.jobs.find((x) => x.id === id);
    if (!j) return;
    const outage = r.category === "connection" || r.category === "auth" || r.category === "quota";
    Object.assign(j, { smtp_ms: r.ms ?? j.smtp_ms ?? null, fail_category: r.ok ? null : (r.category ?? null) });
    if (r.ok) Object.assign(j, { status: "sent", sent_at: this.now(), link: null, locked_at: null, provider: r.provider ?? null, last_error: null, smtp_response: r.response ?? null });
    else if (r.category === "skipped") Object.assign(j, { status: "cancelled", link: null, locked_at: null, last_error: r.error ?? "skipped" });
    else if (r.retryInS == null || (j.attempts >= j.max_attempts && !outage)) Object.assign(j, { status: "failed", link: null, locked_at: null, provider: r.provider ?? j.provider, last_error: r.error ?? "failed" });
    else Object.assign(j, { status: "queued", locked_at: null, provider: r.provider ?? j.provider, attempts: outage ? Math.max(0, j.attempts - 1) : j.attempts, next_attempt_at: this.now() + Math.max(1, r.retryInS) * 1000, last_error: r.error ?? "retry" });
  }
  async sentCounts() {
    const out: Record<string, { minute: number; day: number }> = {};
    const now = this.now();
    for (const j of this.jobs) {
      if (j.status !== "sent" || !j.sent_at || j.sent_at < now - 86_400_000) continue;
      const c = (out[j.provider ?? "unknown"] ??= { minute: 0, day: 0 });
      c.day++;
      if (j.sent_at > now - 60_000) c.minute++;
    }
    return out;
  }
}
