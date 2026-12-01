/**
 * Email outbox worker. Claims due jobs (the database hands each job to one worker only), sends each through the
 * first provider that still has quota, and records the result: sent, retry later (backoff with jitter), or failed.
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
}
export interface FinishInput {
  ok: boolean;
  provider?: string | null;
  messageId?: string | null;
  error?: string | null;
  /** null = permanent failure, do not retry */
  retryInS: number | null;
}
export interface OutboxStore {
  claim(limit: number): Promise<OutboxJob[]>;
  finish(id: string, r: FinishInput): Promise<void>;
  /** emails accepted per provider in the last minute and the last 24 hours */
  sentCounts(): Promise<Record<string, { minute: number; day: number }>>;
}
export interface QueueRunResult {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  /** true when every provider is at its minute or day limit (nothing was claimed) */
  quotaExhausted: boolean;
  providers: { name: string; remaining: number }[];
}

const QUOTA_RETRY_S = 15 * 60;

export async function processQueue(store: OutboxStore, providers: EmailProvider[], opts: { max?: number; rand?: () => number; concurrency?: number } = {}): Promise<QueueRunResult> {
  const rand = opts.rand ?? Math.random;
  const counts = await store.sentCounts();
  const remaining = new Map(providers.map((p) => [p.name, Math.max(0, Math.min(p.perMinute - (counts[p.name]?.minute ?? 0), p.perDay - (counts[p.name]?.day ?? 0)))]));
  const capacity = [...remaining.values()].reduce((a, b) => a + b, 0);
  const result: QueueRunResult = { claimed: 0, sent: 0, retried: 0, failed: 0, quotaExhausted: providers.length > 0 && capacity === 0, providers: [] };
  if (!providers.length || capacity === 0) {
    result.providers = providers.map((p) => ({ name: p.name, remaining: remaining.get(p.name) ?? 0 }));
    return result;
  }
  const jobs = await store.claim(Math.min(opts.max ?? 10, capacity));
  result.claimed = jobs.length;

  const sendOne = async (job: OutboxJob) => {
    if (!job.link) {
      await store.finish(job.id, { ok: false, error: "The confirmation link is missing or expired", retryInS: null });
      result.failed++;
      return;
    }
    const mail = renderEmail(job.kind, job.link);
    let last: SendResult | null = null;
    let used: string | null = null;
    for (const p of providers) {
      if ((remaining.get(p.name) ?? 0) <= 0) continue;
      used = p.name;
      remaining.set(p.name, (remaining.get(p.name) ?? 1) - 1); // reserve before sending (sends run in parallel)
      try {
        last = await p.send({ to: job.email, ...mail, idempotencyKey: job.id });
      } catch (e) {
        last = { ok: false, retryable: true, error: `send threw: ${(e as Error).message}`.slice(0, 200) };
      }
      if (last.ok) break;
      // this provider is out of quota for now: stop using it in this run and try the next one for the same email
      if (last.quotaExceeded) {
        remaining.set(p.name, 0);
        continue;
      }
      remaining.set(p.name, (remaining.get(p.name) ?? 0) + 1); // not sent: give the reservation back
      break; // other failures: retry this job later rather than spending another provider's quota on it
    }
    if (!last) {
      await store.finish(job.id, { ok: false, provider: used, error: "All email providers are at their limit", retryInS: QUOTA_RETRY_S });
      result.retried++;
    } else if (last.ok) {
      await store.finish(job.id, { ok: true, provider: used, messageId: last.id, retryInS: null });
      result.sent++;
    } else if (last.retryable || last.quotaExceeded) {
      const wait = last.quotaExceeded ? QUOTA_RETRY_S : backoffSeconds(job.attempts, rand, last.retryAfterS);
      await store.finish(job.id, { ok: false, provider: used, error: last.error, retryInS: job.attempts >= job.max_attempts ? null : wait });
      if (job.attempts >= job.max_attempts) result.failed++;
      else result.retried++;
    } else {
      await store.finish(job.id, { ok: false, provider: used, error: last.error, retryInS: null });
      result.failed++;
    }
  };
  // a few sends at a time: fast enough to drain a sign-up burst, gentle on the provider's per-second limits
  const pool = Math.max(1, opts.concurrency ?? 4);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(pool, jobs.length) }, async () => {
    while (next < jobs.length) await sendOne(jobs[next++]);
  }));
  result.providers = providers.map((p) => ({ name: p.name, remaining: remaining.get(p.name) ?? 0 }));
  return result;
}
