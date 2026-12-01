/**
 * Production adapters for the server auth routes: the Supabase Auth admin API (creates accounts and one-time
 * links WITHOUT sending email) and the 0019 database functions (limits, idempotency, outbox, events).
 * Server-only: uses the secret key, which must never reach a browser.
 */
import { type GenerateLinkParams, type SupabaseClient, createClient } from "@supabase/supabase-js";
import type { AdminResult, AuthAdmin, AuthEventKind, AuthStore, EmailKindDb, EmailStatusRow, StoredResult } from "@/lib/auth/serverAuth";
import type { FinishInput, OutboxJob, OutboxStore, SmtpCheck } from "@/lib/email/queue";

const TIMEOUT_MS = 10_000;
function timeoutFetch(input: RequestInfo | URL, init?: RequestInit) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  return fetch(input, { ...init, signal: init?.signal ?? ctl.signal }).finally(() => clearTimeout(t));
}

export function serviceClient(url: string, secretKey: string): SupabaseClient {
  return createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }, global: { fetch: timeoutFetch } });
}

function adminError(e: { message?: string; status?: number; code?: string } | null): AdminResult {
  const msg = e?.message ?? "";
  if (e?.code === "email_exists" || e?.code === "user_already_exists" || /already (been )?registered|already exists/i.test(msg)) return { ok: false, code: "exists" };
  if (e?.code === "user_not_found" || /user not found/i.test(msg)) return { ok: false, code: "not_found" };
  if (e?.code === "weak_password" || /password/i.test(msg)) return { ok: false, code: "invalid", message: "That password is too weak. Use at least 8 characters with letters and a number." };
  // the sign-up trigger rejects invalid or duplicate NIAT IDs / phone numbers; Auth reports that generically
  if (/database error/i.test(msg)) return { ok: false, code: "invalid" };
  if (e?.status && e.status >= 400 && e.status < 500 && e.status !== 429) return { ok: false, code: "invalid", message: "We couldn't create the account with these details." };
  return { ok: false, code: "temporary" };
}

export class SupabaseAuthDeps implements AuthAdmin, AuthStore, OutboxStore {
  constructor(private sb: SupabaseClient) {}

  private async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.sb.rpc(fn, args);
    if (error) throw new Error(`${fn}: ${error.message}`);
    return data as T;
  }

  // ── AuthAdmin ──
  async userState(email: string) {
    const rows = await this.rpc<{ user_id: string; confirmed: boolean }[]>("auth_user_state", { p_email: email });
    const r = rows?.[0];
    return r ? { userId: r.user_id, confirmed: r.confirmed } : null;
  }
  async niatTaken(niatId: string) {
    const { count, error } = await this.sb.from("profile_private").select("user_id", { count: "exact", head: true }).eq("niat_id", niatId);
    if (error) throw new Error(`niat lookup: ${error.message}`);
    return (count ?? 0) > 0;
  }
  async createUnconfirmed(input: { email: string; password: string; data: Record<string, string> }): Promise<AdminResult> {
    try {
      const { data, error } = await this.sb.auth.admin.generateLink({ type: "signup", email: input.email, password: input.password, options: { data: input.data } });
      if (error || !data?.user || !data.properties?.hashed_token) return adminError(error);
      return { ok: true, userId: data.user.id, tokenHash: data.properties.hashed_token };
    } catch {
      return { ok: false, code: "temporary" };
    }
  }
  async link(type: "signup" | "recovery", email: string): Promise<AdminResult> {
    try {
      // "signup" without a password re-issues the confirmation and keeps the password the student chose
      // (verified live by scripts/auth-link-smoke.ts); the SDK types insist on a password, so cast.
      const { data, error } = await this.sb.auth.admin.generateLink({ type, email } as GenerateLinkParams);
      if (error || !data?.user || !data.properties?.hashed_token) return adminError(error);
      return { ok: true, userId: data.user.id, tokenHash: data.properties.hashed_token };
    } catch {
      return { ok: false, code: "temporary" };
    }
  }

  // ── AuthStore ──
  async rlTake(bucket: string, key: string, max: number, windowS: number) {
    const rows = await this.rpc<{ allowed: boolean; retry_after_s: number }[]>("rl_take", { p_bucket: bucket, p_key: key, p_max: max, p_window_s: windowS });
    return { allowed: rows?.[0]?.allowed ?? true, retryAfterS: rows?.[0]?.retry_after_s ?? 0 };
  }
  async signupBegin(requestId: string, emailHash: string) {
    return this.rpc<null | { status: "processing" | "done" | "failed" | "conflict"; result: StoredResult | null }>("signup_begin", { p_request: requestId, p_email_hash: emailHash });
  }
  async signupFinish(requestId: string, status: "done" | "failed", result: StoredResult | null) {
    await this.rpc("signup_finish", { p_request: requestId, p_status: status, p_result: result });
  }
  async emailCooldown(email: string, kind: EmailKindDb, cooldownS: number, maxPerHour: number) {
    const rows = await this.rpc<{ retry_after_s: number; active_request: string | null; active_status: string | null }[]>("email_cooldown", { p_email: email, p_kind: kind, p_cooldown_s: cooldownS, p_max_per_hour: maxPerHour });
    const r = rows?.[0];
    return { retryAfterS: r?.retry_after_s ?? 0, activeRequest: r?.active_request ?? null, activeStatus: r?.active_status ?? null };
  }
  async enqueue(requestId: string, userId: string | null, email: string, kind: EmailKindDb, link: string) {
    const rows = await this.rpc<{ request_id: string; status: string; created: boolean }[]>("email_enqueue", { p_request: requestId, p_user: userId, p_email: email, p_kind: kind, p_link: link });
    const r = rows[0];
    return { requestId: r.request_id, status: r.status, created: r.created };
  }
  async emailStatus(requestId: string) {
    const rows = await this.rpc<EmailStatusRow[]>("email_status", { p_request: requestId });
    return rows?.[0] ?? null;
  }
  async event(kind: AuthEventKind, detail?: string) {
    const { error } = await this.sb.from("auth_events").insert({ kind, detail: detail?.slice(0, 120) ?? null });
    if (error) console.warn("auth_events insert failed:", error.message);
  }

  // ── OutboxStore ──
  async claim(limit: number) {
    return (await this.rpc<OutboxJob[]>("email_claim", { p_limit: limit })) ?? [];
  }
  async finish(id: string, r: FinishInput) {
    await this.rpc("email_finish", {
      p_id: id, p_ok: r.ok, p_provider: r.provider ?? null, p_message_id: r.messageId ?? null, p_error: r.error ?? null, p_retry_in_s: r.retryInS,
      p_ms: r.ms == null ? null : Math.round(r.ms), p_response: r.response ?? null, p_category: r.category ?? null,
    });
  }
  async recordCheck(c: SmtpCheck) {
    const { error } = await this.sb.from("smtp_checks").insert({ ok: c.ok, stage: c.stage, ms: c.ms == null ? null : Math.round(c.ms), detail: c.detail?.slice(0, 160) ?? null });
    if (error) console.warn("smtp_checks insert failed:", error.message);
  }
  async sentCounts() {
    const rows = await this.rpc<{ provider: string | null; last_minute: number; last_day: number }[]>("email_sent_counts", {});
    const out: Record<string, { minute: number; day: number }> = {};
    for (const r of rows ?? []) out[r.provider ?? "unknown"] = { minute: r.last_minute, day: r.last_day };
    return out;
  }

  /** one server request, for the EVENT CAPACITY report (latency histogram buckets match the SQL) */
  async rollup(route: string, status: number, ms: number) {
    const edges = [50, 100, 200, 400, 800, 1600, 3200];
    const hist = [0, 0, 0, 0, 0, 0, 0, 0];
    hist[edges.findIndex((e) => ms < e) === -1 ? 7 : edges.findIndex((e) => ms < e)] = 1;
    const { error } = await this.sb.from("api_rollups").insert({ source: "server", route, requests: 1, errors: status >= 500 || status === 429 ? 1 : 0, n429: status === 429 ? 1 : 0, total_ms: Math.round(ms), max_ms: Math.round(ms), hist });
    if (error) console.warn("api_rollups insert failed:", error.message);
  }
}
