import { beforeEach, describe, expect, it } from "vitest";
import { backoffSeconds, isRetryableStatus, parseRetryAfter, RETRY_CAP_S } from "@/lib/email/backoff";
import { processQueue } from "@/lib/email/queue";
import { type EmailProvider, type SendResult, classifySmtpError, mockProvider, providersFromEnv, smtpOptions, smtpProvider } from "@/lib/email/providers";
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
    expect(v.subject).toBe("Confirm your BEAST FEAST account");
    for (const line of ["Welcome to BEAST FEAST!", "Thank you for registering with ROBOTICS CLUB KKH.", "Please confirm your email address to activate your account.", "CONFIRM MY EMAIL", "After successful confirmation, you can log in and access the BEAST FEAST robotics simulator.", "If you did not create this account, you can ignore this email."]) {
      expect(v.html).toContain(line);
      expect(v.text).toContain(line);
    }
    expect(v.html).toContain("token_hash=abc&amp;type=signup");
    expect(v.text).toContain("token_hash=abc&type=signup");
    expect(renderEmail("recovery", "https://x").subject).toMatch(/Reset/);
    expect(renderEmail("verify", 'https://x/"><script>').html).not.toContain("<script>");
  });

  it("uses SMTP only: email API services are not accepted, missing settings are named (never values)", () => {
    const { providers, missing } = providersFromEnv({ EMAIL_PROVIDERS: "resend,brevo,smtp", RESEND_API_KEY: "k", BREVO_API_KEY: "k", EMAIL_FROM: "BEAST <a@b.c>" } as unknown as NodeJS.ProcessEnv);
    expect(providers).toHaveLength(0);
    expect(missing.join(" ")).toMatch(/unsupported provider "resend".*unsupported provider "brevo".*SMTP_URL/);
    const ok = providersFromEnv({ EMAIL_PROVIDERS: "smtp", SMTP_URL: "smtps://u%40gmail.com:app%20pass@smtp.gmail.com:465", EMAIL_FROM: "BEAST <u@gmail.com>" } as unknown as NodeJS.ProcessEnv);
    expect(ok.providers.map((p) => [p.name, p.perDay, p.perMinute])).toEqual([["smtp", 450, 20]]);
    expect(ok.missing).toEqual([]);
    expect(mockProvider().perDay).toBeGreaterThan(1000);
  });
});

describe("SMTP transport", () => {
  it("picks TLS from the port: 465 = TLS from the start, 587 = STARTTLS required; app-password spaces removed", () => {
    const a = smtpOptions("smtps://me%40gmail.com:abcd%20efgh%20ijkl%20mnop@smtp.gmail.com:465");
    expect(a).toMatchObject({ host: "smtp.gmail.com", port: 465, secure: true, requireTLS: false, auth: { user: "me@gmail.com", pass: "abcdefghijklmnop" } });
    expect(smtpOptions("smtp://u:p@smtp.example.test:587")).toMatchObject({ port: 587, secure: false, requireTLS: true, tls: { servername: "smtp.example.test" } });
    expect(smtpOptions("smtp://u:p@127.0.0.1:2526?selfsigned=1").tls).toEqual({ minVersion: "TLSv1.2", rejectUnauthorized: false }); // no SNI for an IP
    expect(smtpOptions("smtp://u:p@mail.example.test:587?selfsigned=1").tls).not.toHaveProperty("rejectUnauthorized"); // only for local test servers
  });

  it("classifies Gmail replies: login, sending limit, rejected recipient, temporary, connection", () => {
    expect(classifySmtpError({ code: "EAUTH", responseCode: 535, response: "535-5.7.8 Username and Password not accepted" })).toMatchObject({ category: "auth", retryable: true });
    expect(classifySmtpError({ responseCode: 550, response: "550 5.4.5 Daily user sending limit exceeded" })).toMatchObject({ category: "quota", quota: true });
    expect(classifySmtpError({ responseCode: 421, response: "421 4.7.0 Try again later, closing connection" })).toMatchObject({ category: "quota", retryable: true });
    expect(classifySmtpError({ responseCode: 550, response: "550 5.1.1 The email account that you tried to reach does not exist" })).toMatchObject({ category: "rejected", retryable: false });
    expect(classifySmtpError({ responseCode: 451, response: "451 4.3.0 Mail server temporarily rejected message" })).toMatchObject({ category: "temporary", retryable: true });
    expect(classifySmtpError({ code: "ETIMEDOUT", message: "Connection timeout" })).toMatchObject({ category: "connection", retryable: true });
  });

  it("reports the SMTP reply and latency, and reconnects after a login failure", async () => {
    let n = 0;
    const factory = async () => ({
      async sendMail() {
        n++;
        if (n === 1) throw Object.assign(new Error("Invalid login"), { code: "EAUTH", responseCode: 535 });
        return { messageId: "<id@gmail>", response: "250 2.0.0 OK 123", accepted: ["a@b.c"], rejected: [] };
      },
    });
    let made = 0;
    const p = smtpProvider("smtps://u:p@smtp.test:465", "B <u@b.c>", 450, 20, () => (made++, factory()));
    const bad = await p.send({ to: "a@b.c", subject: "s", html: "h", text: "t", idempotencyKey: "k" });
    expect(bad).toMatchObject({ ok: false, category: "auth" });
    const good = await p.send({ to: "a@b.c", subject: "s", html: "h", text: "t", idempotencyKey: "k" });
    expect(good).toMatchObject({ ok: true, response: "250 2.0.0 OK 123" });
    expect(made).toBe(2); // a fresh connection after the failed login
  });
});

describe("queue behaviour with an SMTP server", () => {
  let mem: MemoryAuth;
  beforeEach(() => {
    mem = new MemoryAuth();
  });
  const queue = async (n: number) => {
    for (let i = 0; i < n; i++) await mem.enqueue(crypto.randomUUID(), null, `t${i}@campus.test`, "verify", `https://x.test/auth/confirm?token_hash=t${i}&type=signup`);
  };

  it("SMTP login failure: stops the run after the first error, keeps every job, and does not use up attempts", async () => {
    await queue(5);
    const p = scripted("smtp", [{ ok: false, retryable: true, category: "auth", error: "SMTP login failed (535)" }]);
    const r = await processQueue(mem, [p], { concurrency: 1 });
    expect(r.halted).toBe("auth");
    expect(p.calls).toHaveLength(1); // the other four were not even tried
    expect(r).toMatchObject({ sent: 0, failed: 0, retried: 5 });
    expect(mem.jobs.every((j) => j.status === "queued" && j.attempts === 0 && j.link)).toBe(true);
    expect(mem.checks.at(-1)).toMatchObject({ ok: false, stage: "auth" });
  });

  it("SMTP connection failure behaves the same; recovery sends everything", async () => {
    await queue(3);
    const down = scripted("smtp", [{ ok: false, retryable: true, category: "connection", error: "SMTP connection failed (ECONNREFUSED)" }]);
    expect((await processQueue(mem, [down], { concurrency: 1 })).halted).toBe("connection");
    mem.jobs.forEach((j) => (j.next_attempt_at = Date.now()));
    const up = scripted("smtp", [{ ok: true, id: "m", response: "250 OK", ms: 300 }]);
    const r = await processQueue(mem, [up]);
    expect(r).toMatchObject({ sent: 3, halted: null });
    expect(mem.checks.at(-1)).toMatchObject({ ok: true, stage: "ok" });
  });

  it("SMTP sending limit reached: waits 15 minutes without losing attempts", async () => {
    await queue(2);
    const p = scripted("smtp", [{ ok: false, retryable: true, quotaExceeded: true, category: "quota", error: "550 5.4.5 Daily user sending limit exceeded" }]);
    const r = await processQueue(mem, [p], { concurrency: 1 });
    expect(r.sent).toBe(0);
    expect(mem.jobs.every((j) => j.status === "queued" && j.attempts === 0 && j.next_attempt_at - Date.now() > 14 * 60_000)).toBe(true);
  });

  it("a job that waited over an hour is sent with a FRESH link; an account confirmed meanwhile gets no email", async () => {
    await queue(2);
    mem.jobs.forEach((j) => (j.created_at -= 2 * 3600_000));
    const sentLinks: string[] = [];
    const p: EmailProvider = { name: "smtp", perDay: 100, perMinute: 100, async send(m) { sentLinks.push(m.text); return { ok: true, id: "x" }; } };
    const r = await processQueue(mem, [p], { freshLink: async (job) => (job.email === "t1@campus.test" ? "skip" : "https://x.test/auth/confirm?token_hash=FRESH&type=signup") });
    expect(r).toMatchObject({ sent: 1, skipped: 1 });
    expect(sentLinks[0]).toContain("token_hash=FRESH");
    expect(mem.jobs.find((j) => j.email === "t1@campus.test")).toMatchObject({ status: "cancelled", link: null });
  });

  it("worker restart: a job claimed by a crashed worker is sent once after the 2-minute lock", async () => {
    await queue(1);
    await mem.claim(1); // the worker that claimed it died
    const p = scripted("smtp", [{ ok: true, id: "m" }]);
    expect((await processQueue(mem, [p])).claimed).toBe(0);
    mem.jobs[0].locked_at = Date.now() - 121_000;
    expect((await processQueue(mem, [p])).sent).toBe(1);
    expect((await processQueue(mem, [p])).claimed).toBe(0);
    expect(p.calls).toHaveLength(1);
  });
});
