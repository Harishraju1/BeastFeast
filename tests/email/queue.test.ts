import { beforeEach, describe, expect, it } from "vitest";
import { backoffSeconds, isRetryableStatus, parseRetryAfter, RETRY_CAP_S } from "@/lib/email/backoff";
import { processQueue } from "@/lib/email/queue";
import { type EmailProvider, type SendResult, mockProvider, providersFromEnv } from "@/lib/email/providers";
import { renderEmail } from "@/lib/email/templates";
import { MemoryAuth } from "@/lib/auth/memoryDeps";

function scripted(name: string, results: SendResult[], perDay = 1000, perMinute = 1000): EmailProvider & { calls: string[] } {
  const calls: string[] = [];
  return { name, perDay, perMinute, calls, async send(m) { calls.push(m.to); return results.length > 1 ? results.shift()! : results[0]; } };
}

describe("backoff with jitter", () => {
  it("doubles from 30 s, stays within 50–100 % of the step, and is capped at 1 h", () => {
    expect(backoffSeconds(1, () => 0)).toBe(15);
    expect(backoffSeconds(1, () => 0.999)).toBe(30);
    expect(backoffSeconds(3, () => 0)).toBe(60);
    expect(backoffSeconds(3, () => 0.999)).toBe(120);
    expect(backoffSeconds(30, () => 0.999)).toBeLessThanOrEqual(RETRY_CAP_S);
    expect(backoffSeconds(30, () => 0.999)).toBeGreaterThan(RETRY_CAP_S * 0.99);
    const spread = new Set(Array.from({ length: 50 }, (_, i) => backoffSeconds(4, () => i / 50)));
    expect(spread.size).toBeGreaterThan(20); // jobs that failed together do not retry together
  });
  it("respects a longer Retry-After from the provider", () => {
    expect(backoffSeconds(1, () => 0, 600)).toBe(600);
    expect(backoffSeconds(1, () => 0, 5)).toBe(15);
    expect(parseRetryAfter("120")).toBe(120);
    expect(parseRetryAfter(null)).toBeUndefined();
  });
  it("retries throttling and server errors only", () => {
    expect([429, 500, 503, 408].every(isRetryableStatus)).toBe(true);
    expect([400, 401, 403, 422].some(isRetryableStatus)).toBe(false);
  });
});

describe("email outbox worker", () => {
  let mem: MemoryAuth;
  beforeEach(() => {
    mem = new MemoryAuth();
  });
  const queue = async (n: number) => {
    for (let i = 0; i < n; i++) await mem.enqueue(crypto.randomUUID(), null, `s${i}@campus.test`, "verify", `https://x.test/auth/confirm?token_hash=t${i}&type=signup`);
  };

  it("sends queued emails once and records them as sent", async () => {
    await queue(3);
    const p = scripted("p1", [{ ok: true, id: "m" }]);
    const r = await processQueue(mem, [p]);
    expect(r).toMatchObject({ claimed: 3, sent: 3, failed: 0 });
    expect(mem.jobs.every((j) => j.status === "sent" && j.link === null)).toBe(true);
    const again = await processQueue(mem, [p]);
    expect(again.claimed).toBe(0);
    expect(p.calls).toHaveLength(3);
  });

  it("never claims more than the providers' remaining per-minute and per-day quota", async () => {
    await queue(10);
    const p = scripted("tight", [{ ok: true, id: "m" }], 1000, 4);
    const r = await processQueue(mem, [p], { max: 50 });
    expect(r.sent).toBe(4);
    expect(mem.jobs.filter((j) => j.status === "queued")).toHaveLength(6);
    const r2 = await processQueue(mem, [p], { max: 50 });
    expect(r2).toMatchObject({ claimed: 0, quotaExhausted: true });
  });

  it("moves to the next provider when one reports its quota is used up", async () => {
    await queue(2);
    const a = scripted("a", [{ ok: false, retryable: true, quotaExceeded: true, error: "HTTP 429: daily quota" }]);
    const b = scripted("b", [{ ok: true, id: "b1" }]);
    const r = await processQueue(mem, [a, b], { concurrency: 1 });
    expect(r.sent).toBe(2);
    expect(a.calls).toHaveLength(1); // not asked again in the same run
    expect(mem.jobs.every((j) => j.provider === "b")).toBe(true);
  });

  it("retries a temporary failure later with backoff, then sends", async () => {
    await queue(1);
    const p = scripted("p", [{ ok: false, retryable: true, error: "HTTP 503" }, { ok: true, id: "ok" }]);
    const r = await processQueue(mem, [p], { rand: () => 0 });
    expect(r.retried).toBe(1);
    const j = mem.jobs[0];
    expect(j.status).toBe("queued");
    expect(j.next_attempt_at - Date.now()).toBeGreaterThan(10_000); // 15 s with rand 0
    j.next_attempt_at = Date.now(); // time passes
    const r2 = await processQueue(mem, [p]);
    expect(r2.sent).toBe(1);
    expect(mem.jobs[0].attempts).toBe(2);
  });

  it("fails permanently on a rejected address and after the last attempt", async () => {
    await queue(2);
    mem.jobs[1].attempts = 5; // next attempt is the 6th and last
    const p = scripted("p", [{ ok: false, retryable: false, error: "HTTP 422: invalid to" }, { ok: false, retryable: true, error: "HTTP 503" }]);
    const r = await processQueue(mem, [p]);
    expect(r.failed).toBe(2);
    expect(mem.jobs.every((j) => j.status === "failed" && j.link === null)).toBe(true);
  });

  it("a crashed sender's job is picked up again after 2 minutes, not sent twice in between", async () => {
    await queue(1);
    const claimed = await mem.claim(5);
    expect(claimed).toHaveLength(1);
    expect(await mem.claim(5)).toHaveLength(0); // still locked
    mem.jobs[0].locked_at = Date.now() - 121_000;
    expect(await mem.claim(5)).toHaveLength(1);
  });

  it("one active email per address: a second request joins the first job", async () => {
    const a = await mem.enqueue("11111111-1111-4111-8111-111111111111", null, "A@x.test", "verify", "link-1");
    const b = await mem.enqueue("22222222-2222-4222-8222-222222222222", null, "a@x.test", "verify", "link-2");
    expect(a.created).toBe(true);
    expect(b).toMatchObject({ created: false, requestId: a.requestId });
    expect(mem.jobs).toHaveLength(1);
    expect(mem.jobs[0].link).toBe("link-2"); // newest token wins
  });

  it("renders both emails with the link and no unescaped markup", () => {
    const v = renderEmail("verify", "https://site.test/auth/confirm?token_hash=abc&type=signup");
    expect(v.subject).toMatch(/Confirm/);
    expect(v.html).toContain("token_hash=abc&amp;type=signup");
    expect(v.text).toContain("token_hash=abc&type=signup");
    expect(renderEmail("recovery", "https://x").subject).toMatch(/Reset/);
  });

  it("reads providers from the environment and names what is missing (never values)", () => {
    const { providers, missing } = providersFromEnv({ EMAIL_PROVIDERS: "brevo,smtp,mock", BREVO_API_KEY: "k", EMAIL_FROM: "BEAST <a@b.c>" } as unknown as NodeJS.ProcessEnv);
    expect(providers.map((p) => p.name)).toEqual(["brevo", "mock"]);
    expect(providers[0]).toMatchObject({ perDay: 300 });
    expect(missing).toEqual(["SMTP_URL"]);
    expect(mockProvider().perDay).toBeGreaterThan(1000);
  });
});
