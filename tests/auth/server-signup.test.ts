import { beforeEach, describe, expect, it } from "vitest";
import { LIMITS, handleResend, handleReset, handleSignup, handleStatus, hashEmail } from "@/lib/auth/serverAuth";
import { MemoryAuth } from "@/lib/auth/memoryDeps";
import { processQueue } from "@/lib/email/queue";
import { mockProvider } from "@/lib/email/providers";

const CTX = { ip: "203.0.113.7", siteUrl: "https://beast.test" };
let seq = 0;
function student(i = ++seq) {
  const pad = String(i).padStart(4, "0");
  return { requestId: crypto.randomUUID(), name: `Student ${i}`, email: `student${i}@campus.test`, password: "robots4ever", phone: `+9198765${String(i).padStart(5, "0")}`, niatId: `N24H018${pad}`, campus: "KKH" };
}

describe("server sign-up", () => {
  let m: MemoryAuth;
  beforeEach(() => {
    m = new MemoryAuth();
  });

  it("creates an unconfirmed account and queues exactly one confirmation email", async () => {
    const s = student();
    const r = await handleSignup(m, m, s, CTX);
    expect(r.http).toBe(202);
    expect(r.body).toMatchObject({ status: "verification_queued", requestId: s.requestId });
    expect(m.users.get(s.email)?.confirmed).toBe(false); // never confirmed without the link
    expect(m.jobs).toHaveLength(1);
    expect(m.jobs[0].link).toMatch(/^https:\/\/beast\.test\/auth\/confirm\?token_hash=[^&]+&type=signup$/);
    expect(m.events.map((e) => e.kind)).toEqual(["signup_ok"]);
  });

  it("is idempotent: the same request id (double click, retry, refresh) returns the same answer and nothing new", async () => {
    const s = student();
    const a = await handleSignup(m, m, s, CTX);
    const b = await handleSignup(m, m, s, CTX);
    const c = await handleSignup(m, m, s, CTX);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(m.users.size).toBe(1);
    expect(m.jobs).toHaveLength(1);
  });

  it("concurrent identical submissions create one account and one email", async () => {
    const s = student();
    const rs = await Promise.all(Array.from({ length: 10 }, () => handleSignup(m, m, s, CTX)));
    expect(m.users.size).toBe(1);
    expect(m.jobs).toHaveLength(1);
    expect(rs.every((r) => r.http === 202 || r.body.status === "processing")).toBe(true);
  });

  it("a second sign-up for an unconfirmed address re-sends the link instead of creating an account", async () => {
    const s = student();
    await handleSignup(m, m, s, CTX);
    const again = await handleSignup(m, m, { ...s, requestId: crypto.randomUUID() }, CTX);
    expect(again.http).toBe(202);
    expect(again.body.status).toBe("pending_verification");
    expect(again.body.requestId).toBe(s.requestId); // joined the email that is still waiting
    expect(m.users.size).toBe(1);
    expect(m.jobs).toHaveLength(1);
  });

  it("a confirmed account is told to sign in, and no email is sent", async () => {
    const s = student();
    await handleSignup(m, m, s, CTX);
    m.confirm(m.users.get(s.email)!.token!);
    const before = m.jobs.length;
    const r = await handleSignup(m, m, { ...s, requestId: crypto.randomUUID() }, CTX);
    expect(r.http).toBe(409);
    expect(r.body.status).toBe("already_confirmed");
    expect(m.jobs.length).toBe(before);
    const rr = await handleResend(m, m, { email: s.email }, CTX);
    expect(rr.http).toBe(202); // the same answer as for any other address
    expect(m.jobs.length).toBe(before);
  });

  it("validates on the server and rejects a duplicate NIAT ID", async () => {
    const s = student();
    expect((await handleSignup(m, m, { ...s, email: "nope" }, CTX)).body).toMatchObject({ status: "invalid", field: "email" });
    expect((await handleSignup(m, m, { ...s, niatId: "X1" }, CTX)).body).toMatchObject({ status: "invalid", field: "niatId" });
    expect((await handleSignup(m, m, { ...s, password: "short" }, CTX)).body).toMatchObject({ status: "invalid", field: "password" });
    expect((await handleSignup(m, m, { ...s, requestId: "not-a-uuid" }, CTX)).body).toMatchObject({ status: "invalid", field: "requestId" });
    await handleSignup(m, m, s, CTX);
    const other = { ...student(), niatId: s.niatId };
    expect((await handleSignup(m, m, other, CTX)).body).toMatchObject({ status: "invalid", field: "niatId" });
    expect(m.users.size).toBe(1);
  });

  it("a temporary failure is not remembered: the same request id succeeds on retry", async () => {
    const s = student();
    m.failCreate = { ok: false, code: "temporary" };
    expect((await handleSignup(m, m, s, CTX)).http).toBe(503);
    m.failCreate = null;
    const r = await handleSignup(m, m, s, CTX);
    expect(r.http).toBe(202);
  });

  it("reusing one request id for a different address is refused", async () => {
    const s = student();
    await handleSignup(m, m, s, CTX);
    const r = await handleSignup(m, m, { ...student(), requestId: s.requestId }, CTX);
    expect(r.body).toMatchObject({ status: "invalid", field: "requestId" });
  });

  it("limits are per account: 1,000 students on ONE campus IP all register", async () => {
    const results = await Promise.all(Array.from({ length: 1000 }, () => handleSignup(m, m, student(), CTX)));
    expect(results.filter((r) => r.http === 202)).toHaveLength(1000);
    expect(m.jobs).toHaveLength(1000);
  });

  it("the per-IP limit is only a backstop against one machine flooding", async () => {
    const hits = LIMITS.ipPerHour;
    for (let i = 0; i < hits; i++) await m.rlTake("signup_ip", `ip:${CTX.ip}`, LIMITS.ipPerHour, 3600);
    const r = await handleSignup(m, m, student(), CTX);
    expect(r.http).toBe(429);
    expect(r.body.retryAfter).toBeGreaterThan(0);
    const other = await handleSignup(m, m, student(), { ...CTX, ip: "198.51.100.1" });
    expect(other.http).toBe(202);
  });

  it("per-account attempts are capped (5 per hour per email)", async () => {
    const s = student();
    for (let i = 0; i < LIMITS.signupPerEmailHour; i++) await handleSignup(m, m, { ...s, requestId: crypto.randomUUID() }, CTX);
    const r = await handleSignup(m, m, { ...s, requestId: crypto.randomUUID() }, CTX);
    expect(r.http).toBe(429);
    expect(m.jobs).toHaveLength(1);
  });

  it("resend has a 60 s cooldown and an hourly cap per address; after sending it queues a fresh link", async () => {
    const s = student();
    await handleSignup(m, m, s, CTX);
    await processQueue(m, [mockProvider()]);
    const early = await handleResend(m, m, { email: s.email }, CTX);
    expect(early.http).toBe(202); // generic answer: nothing reveals the cooldown (or that the account exists)
    expect(m.jobs).toHaveLength(1); // …but nothing was sent
    m.jobs.forEach((j) => (j.created_at -= 61_000)); // a minute later
    const ok = await handleResend(m, m, { email: s.email }, CTX);
    expect(ok.http).toBe(202);
    expect(m.jobs).toHaveLength(2);
    expect(m.jobs[1].link).toContain("type=signup"); // keeps the password (a magic link would discard it)
  });

  it("resend answers the same for unknown, confirmed and waiting addresses (no account lookup), and sends only for the waiting one", async () => {
    const waiting = student();
    const confirmed = student();
    await handleSignup(m, m, waiting, CTX);
    await handleSignup(m, m, confirmed, CTX);
    m.confirm(m.users.get(confirmed.email)!.token!);
    m.jobs.forEach((j) => (j.created_at -= 61_000));
    await processQueue(m, [mockProvider()]);
    const before = m.jobs.length;
    const answers = await Promise.all(["ghost@campus.test", confirmed.email, waiting.email].map((email) => handleResend(m, m, { email }, CTX)));
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0].body.requestId).toBeUndefined();
    expect(m.jobs.length).toBe(before + 1);
    expect(m.jobs.at(-1)!.email).toBe(waiting.email);
  });

  it("repeated resend clicks and scripted abuse are capped per address", async () => {
    const s = student();
    await handleSignup(m, m, s, CTX);
    const rs = [];
    for (let i = 0; i < 12; i++) rs.push(await handleResend(m, m, { email: s.email }, CTX));
    expect(m.jobs).toHaveLength(1); // one active email: clicks join it
    expect(rs.at(-1)!.http).toBe(429); // 10 per hour per address, the same for every address
  });

  it("an expired or invalid confirmation token does not confirm anything", async () => {
    const s = student();
    await handleSignup(m, m, s, CTX);
    const old = m.users.get(s.email)!.token!;
    m.jobs.forEach((j) => (j.created_at -= 61_000));
    await processQueue(m, [mockProvider()]);
    await handleResend(m, m, { email: s.email }, CTX); // a new link replaces the old one
    expect(m.confirm(old)).toBe(false);
    expect(m.confirm("not-a-real-token")).toBe(false);
    expect(m.users.get(s.email)!.confirmed).toBe(false);
  });

  it("password reset answers the same for registered and unknown addresses", async () => {
    const s = student();
    await handleSignup(m, m, s, CTX);
    const known = await handleReset(m, m, { email: s.email }, CTX);
    const unknown = await handleReset(m, m, { email: "ghost@campus.test" }, CTX);
    expect(known).toEqual(unknown);
    expect(m.jobs.filter((j) => j.kind === "recovery")).toHaveLength(1);
    expect(m.jobs.find((j) => j.kind === "recovery")!.link).toContain("type=recovery");
  });

  it("reports accurate email status, including the queue position", async () => {
    const a = student();
    const b = student();
    await handleSignup(m, m, a, CTX);
    await handleSignup(m, m, b, CTX);
    m.jobs[0].created_at -= 1000;
    const sb = await handleStatus(m, b.requestId);
    expect(sb.body).toMatchObject({ status: "queued", queueAhead: 1 });
    await processQueue(m, [mockProvider()]);
    const sa = await handleStatus(m, a.requestId);
    expect(sa.body.status).toBe("sent");
    expect(sa.body.sentAt).toBeTruthy();
    expect((await handleStatus(m, crypto.randomUUID())).http).toBe(404);
    expect((await handleStatus(m, "bad")).http).toBe(400);
  });

  it("opening the emailed link is what confirms the account", async () => {
    const s = student();
    await handleSignup(m, m, s, CTX);
    const token = decodeURIComponent(/token_hash=([^&]+)/.exec(m.jobs[0].link!)![1]);
    expect(m.users.get(s.email)!.confirmed).toBe(false);
    expect(m.confirm(token)).toBe(true);
    expect(m.users.get(s.email)!.confirmed).toBe(true);
    expect(m.confirm(token)).toBe(false); // one-time
  });

  it("keys per-account limits by a hash, never the address itself", () => {
    expect(hashEmail(" A@B.test ")).toBe(hashEmail("a@b.test"));
    expect(hashEmail("a@b.test")).not.toContain("@");
  });
});
