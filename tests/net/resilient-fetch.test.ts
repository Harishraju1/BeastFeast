import { afterEach, describe, expect, it } from "vitest";
import { breakerState, classify, makeInstrumentedFetch, resetBreaker, takeRollups } from "@/lib/net/resilientFetch";

const SB = "https://proj.supabase.co";
const ok = (status = 200) => new Response("{}", { status, headers: { "content-type": "application/json" } });

function scripted(...steps: (number | "net")[]) {
  const calls: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${String(input)}`);
    const s = steps.length > 1 ? steps.shift()! : steps[0];
    if (s === "net") throw new TypeError("Failed to fetch");
    return ok(s);
  }) as typeof fetch;
  return { f, calls };
}

afterEach(() => {
  resetBreaker();
  takeRollups();
});

describe("database / API resilience in the browser", () => {
  it("classifies requests without keeping URLs or ids", () => {
    expect(classify(`${SB}/auth/v1/token?grant_type=password`, "POST")).toBe("auth_login");
    expect(classify(`${SB}/auth/v1/token?grant_type=refresh_token`, "POST")).toBe("auth_refresh");
    expect(classify(`${SB}/rest/v1/projects?id=eq.1`, "PATCH")).toBe("project_save");
    expect(classify(`${SB}/rest/v1/projects?select=*`, "GET")).toBe("rest_read");
    expect(classify(`${SB}/rest/v1/rpc/submit_quiz`, "POST")).toBe("rpc");
    expect(classify(`${SB}/rest/v1/rpc/record_client_rollup`, "POST")).toBeNull();
  });

  it("retries a read on 503 with backoff, then succeeds", async () => {
    const s = scripted(503, 200);
    const f = makeInstrumentedFetch({ fetchImpl: s.f, rand: () => 0 });
    const r = await f(`${SB}/rest/v1/components?select=*`, { method: "GET" });
    expect(r.status).toBe(200);
    expect(s.calls).toHaveLength(2);
  });

  it("never retries a write (a save or an XP award must not run twice)", async () => {
    const s = scripted(503, 200);
    const f = makeInstrumentedFetch({ fetchImpl: s.f, rand: () => 0 });
    const r = await f(`${SB}/rest/v1/projects`, { method: "POST", body: "{}" });
    expect(r.status).toBe(503);
    expect(s.calls).toHaveLength(1);
  });

  it("times out a hung request", async () => {
    const hang = ((_i: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("timeout", "TimeoutError"))))) as typeof fetch;
    const f = makeInstrumentedFetch({ fetchImpl: hang, timeoutMs: 50, rand: () => 0 });
    await expect(f(`${SB}/rest/v1/rpc/award_xp`, { method: "POST" })).rejects.toThrow();
  });

  it("opens the circuit after 5 failures, answers 503 at once, then recovers through one trial request", async () => {
    const s = scripted("net");
    const f = makeInstrumentedFetch({ fetchImpl: s.f, rand: () => 0 });
    for (let i = 0; i < 5; i++) await f(`${SB}/rest/v1/rpc/x`, { method: "POST" }).catch(() => {});
    expect(breakerState().health).toBe("down");
    const before = s.calls.length;
    const fast = await f(`${SB}/rest/v1/rpc/x`, { method: "POST" });
    expect(fast.status).toBe(503);
    expect(s.calls.length).toBe(before); // nothing sent while open
    expect(breakerState().openUntil).toBeGreaterThan(Date.now());
    // 11 s later the database is back: one trial request goes through and closes the circuit
    const okFetch = makeInstrumentedFetch({ fetchImpl: scripted(200).f });
    const realNow = Date.now;
    Date.now = () => realNow() + 11_000;
    try {
      const r = await okFetch(`${SB}/rest/v1/rpc/x`, { method: "POST" });
      expect(r.status).toBe(200);
      expect(breakerState().health).toBe("ok");
    } finally {
      Date.now = realNow;
    }
  });

  it("counts logins, failures, 429s and a latency histogram for the health report", async () => {
    const f = makeInstrumentedFetch({ fetchImpl: scripted(200, 400, 429).f });
    await f(`${SB}/auth/v1/token?grant_type=password`, { method: "POST" });
    await f(`${SB}/auth/v1/token?grant_type=password`, { method: "POST" });
    await f(`${SB}/auth/v1/token?grant_type=password`, { method: "POST" });
    const rows = takeRollups();
    const login = rows.find((r) => r.route === "auth_login")!;
    expect(login).toMatchObject({ requests: 3, errors: 2, n429: 1 });
    expect(login.hist.reduce((a, b) => a + b, 0)).toBe(3);
  });
});
