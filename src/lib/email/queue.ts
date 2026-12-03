/**
 * Email outbox worker. Claims due jobs (the database hands each job to one worker only), sends each through the
 * SMTP server while it still has quota, and records the result: accepted, retry later (backoff with jitter),
 * cancelled (no longer needed) or failed (dead letter).
 *
 * It runs in short bursts from several places so no always-on server is needed:
 *  - right after a sign-up / resend / reset request is answered (Next.js `after()`),
 *  - when a browser polls the status of its email,
 *  - from the cron route and the admin "process queue" button.
 */
import { backoffSeconds } from "./backoff";
import type { EmailProvider, SendResult } from "./providers";
import { renderEmail, type EmailKind } from "./templates";

export interface OutboxJob {
  id: string;
  request_id: string;
  email: string;
  kind: EmailKind;
  link: string | null;
  attempts: number;
  max_attempts: number;
  /** when the job (and its link) was queued: ISO string from the database, epoch ms from the memory store */
  created_at?: string | number;
}
export interface FinishInput {
  ok: boolean;
  provider?: string | null;
  messageId?: string | null;
  error?: string | null;
  /** null = permanent failure, do not retry */
  retryInS: number | null;
  /** SMTP reply time and text, and why it failed ("skipped" = cancelled because it is no longer needed) */
  ms?: number | null;
  response?: string | null;
  category?: string | null;
}
export interface SmtpCheck {
  ok: boolean;
  stage: "connection" | "auth" | "ok";
  ms?: number | null;
  detail?: string | null;
}
export interface OutboxStore {
  claim(limit: number): Promise<OutboxJob[]>;
  finish(id: string, r: FinishInput): Promise<void>;
  /** emails accepted per provider in the last minute and the last 24 hours */
  sentCounts(): Promise<Record<string, { minute: number; day: number }>>;
  /** optional: remember what the SMTP server's health looked like during this run */
  recordCheck?(c: SmtpCheck): Promise<void>;
}
export interface QueueRunResult {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  skipped: number;
  /** true when the SMTP server is at its minute or day limit (nothing was claimed) */
  quotaExhausted: boolean;
  /** set when the run stopped early because the SMTP server could not be reached or refused the login */
  halted: "connection" | "auth" | null;
  providers: { name: string; remaining: number }[];
}
/**
 * Called before sending a job whose link is older than LINK_REFRESH_AFTER_S: returns a fresh one-time link,
 * "skip" when the email is no longer needed (account already confirmed / gone), or null on a temporary error.
 */
export type FreshLink = (job: OutboxJob) => Promise<string | "skip" | null>;

const QUOTA_RETRY_S = 15 * 60;
const OUTAGE_RETRY_S = 5 * 60;
export const LINK_REFRESH_AFTER_S = 60 * 60;

const ageS = (job: OutboxJob, now: number) => {
  const t = typeof job.created_at === "number" ? job.created_at : job.created_at ? Date.parse(job.created_at) : now;
  return Number.isFinite(t) ? (now - t) / 1000 : 0;
};

export async function processQueue(
  store: OutboxStore,
  providers: EmailProvider[],
  opts: { max?: number; rand?: () => number; concurrency?: number; freshLink?: FreshLink; now?: () => number } = {},
): Promise<QueueRunResult> {
  const rand = opts.rand ?? Math.random;
  const now = opts.now ?? Date.now;
  const counts = await store.sentCounts();
  const remaining = new Map(providers.map((p) => [p.name, Math.max(0, Math.min(p.perMinute - (counts[p.name]?.minute ?? 0), p.perDay - (counts[p.name]?.day ?? 0)))]));
  const capacity = [...remaining.values()].reduce((a, b) => a + b, 0);
  const result: QueueRunResult = { claimed: 0, sent: 0, retried: 0, failed: 0, skipped: 0, quotaExhausted: providers.length > 0 && capacity === 0, halted: null, providers: [] };
  if (!providers.length || capacity === 0) {
    result.providers = providers.map((p) => ({ name: p.name, remaining: remaining.get(p.name) ?? 0 }));
    return result;
  }
  const jobs = await store.claim(Math.min(opts.max ?? 10, capacity));
  result.claimed = jobs.length;
  let lastOk: SendResult | null = null;

  const sendOne = async (job: OutboxJob) => {
    // the SMTP server is down or refused our login: every other send in this run would fail the same way
    if (result.halted) {
      await store.finish(job.id, { ok: false, error: `Not attempted: SMTP ${result.halted} problem`, retryInS: OUTAGE_RETRY_S, category: result.halted });
      result.retried++;
      return;
    }
    let link = job.link;
    if (link && opts.freshLink && ageS(job, now()) > LINK_REFRESH_AFTER_S) {
      const fresh = await opts.freshLink(job).catch(() => null);
      if (fresh === "skip") {
        await store.finish(job.id, { ok: false, error: "Not needed any more (already confirmed or account removed)", retryInS: null, category: "skipped" });
        result.skipped++;
        return;
      }
      if (fresh) link = fresh;
    }
    if (!link) {
      await store.finish(job.id, { ok: false, error: "The confirmation link is missing or expired", retryInS: null, category: "rejected" });
      result.failed++;
      return;
    }
    const mail = renderEmail(job.kind, link);
    let last: SendResult | null = null;
    let used: string | null = null;
    for (const p of providers) {
      if ((remaining.get(p.name) ?? 0) <= 0) continue;
      used = p.name;
      remaining.set(p.name, (remaining.get(p.name) ?? 1) - 1); // reserve before sending (sends run in parallel)
      try {
        last = await p.send({ to: job.email, ...mail, idempotencyKey: job.id });
      } catch (e) {
        last = { ok: false, retryable: true, category: "temporary", error: `send threw: ${(e as Error).message}`.slice(0, 200) };
      }
      if (last.ok) break;
      if (last.quotaExceeded) {
        remaining.set(p.name, 0); // out of quota for now: do not use it again in this run
        continue;
      }
      remaining.set(p.name, (remaining.get(p.name) ?? 0) + 1); // not sent: give the reservation back
      break;
    }
    if (!last) {
      await store.finish(job.id, { ok: false, provider: used, error: "The SMTP server is at its sending limit", retryInS: QUOTA_RETRY_S, category: "quota" });
      result.retried++;
    } else if (last.ok) {
      lastOk = last;
      await store.finish(job.id, { ok: true, provider: used, messageId: last.id, retryInS: null, ms: last.ms ?? null, response: last.response ?? null });
      result.sent++;
    } else {
      const cat = last.category ?? (last.quotaExceeded ? "quota" : last.retryable ? "temporary" : "rejected");
      if (cat === "connection" || cat === "auth") {
        result.halted ??= cat;
        await store.recordCheck?.({ ok: false, stage: cat, ms: last.ms ?? null, detail: last.error.slice(0, 120) }).catch(() => {});
      }
      const outage = cat === "connection" || cat === "auth" || cat === "quota";
      if (last.retryable || last.quotaExceeded) {
        const wait = cat === "quota" ? QUOTA_RETRY_S : outage ? OUTAGE_RETRY_S : backoffSeconds(job.attempts, rand, last.retryAfterS);
        // outages do not use up the job's attempts (the database gives the attempt back), so they always retry
        const giveUp = !outage && job.attempts >= job.max_attempts;
        await store.finish(job.id, { ok: false, provider: used, error: last.error, retryInS: giveUp ? null : wait, ms: last.ms ?? null, category: cat });
        if (giveUp) result.failed++;
        else result.retried++;
      } else {
        await store.finish(job.id, { ok: false, provider: used, error: last.error, retryInS: null, ms: last.ms ?? null, category: cat });
        result.failed++;
      }
    }
  };
  // a few sends at a time: fast enough to drain a sign-up burst, gentle on the SMTP server's connection limits
  const pool = Math.max(1, opts.concurrency ?? 3);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(pool, jobs.length) }, async () => {
    while (next < jobs.length) await sendOne(jobs[next++]);
  }));
  if (lastOk && !result.halted) {
    const ok = lastOk as Extract<SendResult, { ok: true }>;
    await store.recordCheck?.({ ok: true, stage: "ok", ms: ok.ms ?? null, detail: ok.response?.slice(0, 60) ?? null }).catch(() => {});
  }
  result.providers = providers.map((p) => ({ name: p.name, remaining: remaining.get(p.name) ?? 0 }));
  return result;
}
