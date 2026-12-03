/**
 * Workshop load test: 100 → 250 → 500 → 750 → 1,000 students arriving AT THE SAME MOMENT, all behind one campus
 * IP, each doing the real journey against the production build of this app:
 *
 *   open /login → sign up (POST /api/auth/signup) → double-click the button (same request id) →
 *   poll the email status until it is sent → press "resend" (must be held by the cooldown) → open /garage
 *
 * ISOLATED: the server runs with BEAST_LOADTEST_MEMORY=1, so accounts, limits and the email outbox live in the
 * server's memory and emails go to a mock provider. Nothing touches the Supabase project, and no email is sent.
 * (The server refuses memory mode on Vercel.) Supabase's own sign-in endpoint is NOT exercised here; see the
 * report for that limit.
 *
 *   npm run build
 *   npm run load:event                         # starts `next start` on port 3310 itself, runs all stages
 *   npm run load:event -- --stages=100,250     # pick stages
 *   npm run load:event -- --admin-latency=150  # simulate Auth admin + database round trips (ms per call)
 *   npm run load:event -- --email-per-minute=300 --base=http://localhost:3310 --no-server
 *
 * Writes LOAD_TEST_RESULTS-<burst|spreadNs>.md and load-test-results-<…>.json next to package.json.
 *
 * Limits of a local run: one Node process on one PC also running the load generator. Static pages are served by
 * that process here, while Vercel serves them from its CDN and runs the API routes on autoscaled functions.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { type SinkStats, startSmtpSink } from "./lib/smtp-sink";

const arg = (k: string, d: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1] ?? d;
const STAGES = arg("stages", "100,250,500,750,1000").split(",").map(Number);
const PORT = Number(arg("port", "3310"));
const BASE = arg("base", `http://localhost:${PORT}`);
const ADMIN_LATENCY = arg("admin-latency", "120");
const EMAIL_PER_MINUTE = arg("email-per-minute", "100000");
const NO_SERVER = process.argv.includes("--no-server");
const SPREAD_S = Number(arg("spread", "0")); // 0 = every student at the same instant; N = arrivals spread over N seconds
const POLL_LIMIT_MS = Number(arg("poll-limit", "180")) * 1000;
// --smtp: send through a REAL SMTP conversation (STARTTLS + login) to a local test SMTP server that delivers nothing
const SMTP = process.argv.includes("--smtp");
const SMTP_PORT = Number(arg("smtp-port", "2526"));
const SINK_PER_MINUTE = arg("sink-per-minute", "");   // the test server's own limit (imitates Gmail: 421 4.7.0)
const SINK_PER_DAY = arg("sink-per-day", "");         // (imitates Gmail: 550 5.4.5)
const SINK_LATENCY = Number(arg("smtp-latency", "400")); // Gmail accepted our test email in ~0.5 s
const QUEUE_PER_MINUTE = arg("queue-per-minute", "100000"); // SMTP_PER_MINUTE the app's queue is configured with
const QUEUE_PER_DAY = arg("queue-per-day", "100000");       // SMTP_PER_DAY

type Sample = { route: string; ms: number; status: number; err?: string };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]);
};

async function call(samples: Sample[], route: string, url: string, init: RequestInit & { ip: string }): Promise<{ status: number; json: Record<string, unknown> | null; err?: string }> {
  const t0 = performance.now();
  let status = 0;
  let json: Record<string, unknown> | null = null;
  let err: string | undefined;
  try {
    const res = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), "x-forwarded-for": init.ip } });
    status = res.status;
    const text = await res.text();
    if (res.headers.get("content-type")?.includes("json")) json = JSON.parse(text);
  } catch (e) {
    status = 0;
    const c = (e as { cause?: { code?: string; message?: string } }).cause;
    err = c?.code ?? c?.message ?? (e as Error).message;
  }
  samples.push({ route, ms: performance.now() - t0, status, err });
  return { status, json, err };
}

function serverMemoryMb(child: ChildProcess | null): number | null {
  if (!child?.pid) return null;
  try {
    if (process.platform === "win32") {
      // next start runs the server in a child of the npm/npx process: sum the whole tree
      const out = execFileSync("powershell.exe", ["-NoProfile", "-Command",
        `$ids=@(${child.pid}); $all=Get-CimInstance Win32_Process; for($i=0;$i -lt 4;$i++){ $ids += ($all | Where-Object { $ids -contains $_.ParentProcessId }).ProcessId; $ids = $ids | Select-Object -Unique }; ($all | Where-Object { $ids -contains $_.ProcessId } | Measure-Object WorkingSetSize -Sum).Sum`], { encoding: "utf8" });
      return Math.round(Number(out.trim()) / 1048576);
    }
    return Math.round(Number(execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], { encoding: "utf8" }).trim()) / 1024);
  } catch {
    return null;
  }
}

async function student(stage: number, i: number, ip: string, samples: Sample[]) {
  const email = `lt${stage}-${i}-${Date.now().toString(36)}@loadtest.invalid`;
  const body = { requestId: crypto.randomUUID(), name: `Load Student ${i}`, email, password: "robots4ever1", phone: `+9197${STAGES.indexOf(stage) % 10}${String(i).padStart(7, "0")}`, niatId: `N24H01${"ABCDEFGHIJ"[STAGES.indexOf(stage) % 10]}${String(i).padStart(4, "0")}`, campus: "KKH" };
  const r: { signedUp: boolean; duplicateOk: boolean; emailSent: boolean; emailDelayMs: number | null; resendHeld: boolean; pageOk: boolean; errors: string[] } = { signedUp: false, duplicateOk: false, emailSent: false, emailDelayMs: null, resendHeld: false, pageOk: false, errors: [] };
  if (SPREAD_S) await sleep(Math.random() * SPREAD_S * 1000);
  const login = await call(samples, "GET /login", `${BASE}/login`, { ip });
  if (login.status !== 200) r.errors.push(`login page ${login.status} ${login.err ?? ""}`);
  const t0 = performance.now();
  const post = (json: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json), ip });
  // what the page does (supabase.ts signUp): on "still processing" wait 1.5 s and ask again, up to 6 times
  const submit = async (route: string) => {
    let res = await call(samples, route, `${BASE}/api/auth/signup`, post(body));
    for (let k = 0; k < 5 && res.status === 409 && res.json?.status === "processing"; k++) {
      await sleep(1500);
      res = await call(samples, route, `${BASE}/api/auth/signup`, post(body));
    }
    return res;
  };
  const [a, b] = await Promise.all([
    submit("POST /api/auth/signup"),
    // the impatient double click a few ms later, same request id
    sleep(5).then(() => submit("POST /api/auth/signup (duplicate)")),
  ]);
  const queued = (x: typeof a) => x.status === 202 && x.json?.requestId === body.requestId;
  r.signedUp = queued(a) || queued(b);
  r.duplicateOk = queued(a) && queued(b) ? a.json?.status === b.json?.status : r.signedUp;
  if (!r.signedUp) r.errors.push(`signup ${a.status} ${String(a.json?.status ?? a.err ?? "")}`);
  if (r.signedUp && SMTP) {
    // impatient student: presses "Resend" twice while the first email is still waiting. Both clicks must join the
    // queued email — the test SMTP server then proves each address received exactly one email.
    const clicks = await Promise.all([0, 300].map((d) => sleep(d).then(() => call(samples, "POST /api/auth/resend", `${BASE}/api/auth/resend`, post({ email, requestId: crypto.randomUUID() })))));
    r.resendHeld = clicks.every((c) => (c.status === 202 && c.json?.requestId === undefined) || c.status === 429);
  }
  if (r.signedUp) {
    // the page polls from every 3 s, slowing to every 15 s
    for (let k = 0; performance.now() - t0 < POLL_LIMIT_MS; k++) {
      await sleep(Math.min(15_000, 3000 * 1.25 ** k));
      const s = await call(samples, "GET /api/auth/email-status", `${BASE}/api/auth/email-status?id=${body.requestId}`, { ip });
      if (s.json?.status === "sent") {
        r.emailSent = true;
        r.emailDelayMs = performance.now() - t0;
        break;
      }
      if (s.json?.status === "failed") {
        r.errors.push("email failed");
        break;
      }
    }
    if (!SMTP) {
      const resend = await call(samples, "POST /api/auth/resend", `${BASE}/api/auth/resend`, post({ email, requestId: crypto.randomUUID() }));
      r.resendHeld = (resend.status === 202 && resend.json?.requestId === undefined) || resend.status === 429; // generic answer by design
    }
  }
  const garage = await call(samples, "GET /garage", `${BASE}/garage`, { ip });
  r.pageOk = garage.status === 200;
  return r;
}

function snapshot(s: SinkStats) {
  return { accepted: s.accepted, rejectedMinute: s.rejectedMinute, rejectedDay: s.rejectedDay, authFailures: s.authFailures, withLink: s.withLink, acceptN: s.acceptMs.length, per: new Map(s.perRecipient) };
}
function smtpDelta(b: ReturnType<typeof snapshot>, s: SinkStats, students: number) {
  const fresh = [...s.perRecipient.entries()].filter(([k]) => !b.per.has(k));
  const ms = s.acceptMs.slice(b.acceptN);
  return {
    accepted: s.accepted - b.accepted, acceptanceRate: (s.accepted - b.accepted) / students,
    duplicateRecipients: fresh.filter(([, v]) => v > 1).length, withLink: s.withLink - b.withLink,
    refusedMinute: s.rejectedMinute - b.rejectedMinute, refusedDay: s.rejectedDay - b.rejectedDay, authFailures: s.authFailures - b.authFailures,
    replyP50: pct(ms, 0.5), replyP95: pct(ms, 0.95),
  };
}

async function waitForServer() {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`${BASE}/login`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(1000);
  }
  throw new Error(`server did not start at ${BASE}`);
}

function stopServer(child: ChildProcess | null) {
  if (!child) return;
  child.kill();
  if (process.platform === "win32") {
    // npx runs the server in a grandchild process: stop whatever listens on the test port
    try {
      execFileSync("powershell.exe", ["-NoProfile", "-Command", `Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }`], { stdio: "ignore" });
    } catch {
      /* already gone */
    }
  }
}

async function main() {
  let child: ChildProcess | null = null;
  const sink = SMTP ? await startSmtpSink({ port: SMTP_PORT, user: "loadtest", pass: "loadtest-pass", perMinute: SINK_PER_MINUTE ? Number(SINK_PER_MINUTE) : undefined, perDay: SINK_PER_DAY ? Number(SINK_PER_DAY) : undefined, latencyMs: SINK_LATENCY }) : null;
  if (!NO_SERVER) {
    const busy = await fetch(BASE).then(() => true, () => false);
    if (busy) throw new Error(`something is already listening at ${BASE}; stop it first (a stale test server would skew the results)`);
    process.on("SIGINT", () => {
      stopServer(child);
      process.exit(130);
    });
    child = spawn("npx", ["next", "start", "-p", String(PORT)], {
      shell: process.platform === "win32",
      env: {
        ...process.env, BEAST_LOADTEST_MEMORY: "1", VERCEL: "", LOADTEST_ADMIN_LATENCY_MS: ADMIN_LATENCY, EMAIL_MOCK_PER_MINUTE: EMAIL_PER_MINUTE, SITE_URL: BASE, PORT: String(PORT),
        // never the real SMTP server: the load test only ever talks to the local test SMTP server
        SMTP_URL: "", LOADTEST_SMTP_URL: SMTP ? `smtp://loadtest:loadtest-pass@127.0.0.1:${SMTP_PORT}?selfsigned=1` : "", SMTP_PER_MINUTE: QUEUE_PER_MINUTE, SMTP_PER_DAY: QUEUE_PER_DAY,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr?.on("data", (d) => process.stderr.write(`[server] ${d}`));
  }
  await waitForServer();
  const probe = await fetch(`${BASE}/api/auth/email-status?id=${crypto.randomUUID()}`);
  if (probe.status === 501) throw new Error("server is not in memory mode (BEAST_LOADTEST_MEMORY=1)");
  console.log(`server ready at ${BASE} · admin latency ${ADMIN_LATENCY} ms · mock email ${EMAIL_PER_MINUTE}/min`);

  const results: Record<string, unknown>[] = [];
  for (const n of STAGES) {
    const samples: Sample[] = [];
    const ip = `100.64.${Math.floor(n / 256)}.${n % 256}`; // one campus NAT address per stage
    let peakMem = serverMemoryMb(child) ?? 0;
    const memTimer = setInterval(() => {
      const m = serverMemoryMb(child);
      if (m && m > peakMem) peakMem = m;
    }, 2000);
    const before = sink ? snapshot(sink.stats) : null;
    const t0 = performance.now();
    const runs = await Promise.all(Array.from({ length: n }, (_, i) => student(n, i, ip, samples)));
    const wall = (performance.now() - t0) / 1000;
    clearInterval(memTimer);
    const by = (route: string) => samples.filter((s) => s.route === route);
    const lat = (route: string) => {
      const xs = by(route).map((s) => s.ms);
      return { count: xs.length, p50: pct(xs, 0.5), p95: pct(xs, 0.95), p99: pct(xs, 0.99), errors: by(route).filter((s) => s.status === 0 || s.status >= 500).length, n429: by(route).filter((s) => s.status === 429).length };
    };
    const delays = runs.map((r) => r.emailDelayMs).filter((x): x is number => x != null);
    const all = samples.filter((s) => s.route !== "POST /api/auth/resend"); // resend 429s are the cooldown working
    const row = {
      students: n,
      wallSeconds: Math.round(wall * 10) / 10,
      signupSuccessRate: runs.filter((r) => r.signedUp).length / n,
      duplicateClickHandled: runs.filter((r) => r.duplicateOk).length / n,
      emailSentRate: runs.filter((r) => r.emailSent).length / n,
      resendHeldByCooldown: runs.filter((r) => r.resendHeld).length / Math.max(1, runs.filter((r) => r.signedUp).length),
      pagesOk: runs.filter((r) => r.pageOk).length / n,
      requests: samples.length,
      apiErrorRate: all.filter((s) => s.status === 0 || s.status >= 500).length / Math.max(1, all.length),
      http429: all.filter((s) => s.status === 429).length,
      emailQueueDelay: { p50: pct(delays, 0.5), p95: pct(delays, 0.95), p99: pct(delays, 0.99) },
      peakServerMemoryMb: peakMem || null,
      routes: Object.fromEntries(["GET /login", "POST /api/auth/signup", "POST /api/auth/signup (duplicate)", "GET /api/auth/email-status", "POST /api/auth/resend", "GET /garage"].map((r) => [r, lat(r)])),
      sampleErrors: [...new Set(runs.flatMap((r) => r.errors))].slice(0, 5),
      smtp: sink && before ? smtpDelta(before, sink.stats, n) : null,
    };
    results.push(row);
    const s = row.routes["POST /api/auth/signup"];
    if (row.smtp) console.log(`      SMTP: accepted ${row.smtp.accepted} (${(row.smtp.acceptanceRate * 100).toFixed(1)} %), duplicates ${row.smtp.duplicateRecipients}, with link ${row.smtp.withLink}, refused minute/day ${row.smtp.refusedMinute}/${row.smtp.refusedDay}, login failures ${row.smtp.authFailures}, server reply p50/p95 ${row.smtp.replyP50}/${row.smtp.replyP95} ms`);
    console.log(`${String(n).padStart(5)} students: signup ${(row.signupSuccessRate * 100).toFixed(1)} % · emails ${(row.emailSentRate * 100).toFixed(1)} % · signup p50/p95/p99 ${s.p50}/${s.p95}/${s.p99} ms · 429 ${row.http429} · errors ${(row.apiErrorRate * 100).toFixed(2)} % · email delay p95 ${row.emailQueueDelay.p95} ms · ${row.wallSeconds}s`);
    await sleep(2000);
  }
  stopServer(child);
  await sink?.close();

  const meta = { at: new Date().toISOString(), base: BASE, adminLatencyMs: Number(ADMIN_LATENCY), mockEmailPerMinute: Number(EMAIL_PER_MINUTE), machine: `${process.platform} ${process.arch}, Node ${process.version}`, mode: SMTP ? `next start (production build), in-memory auth store, real SMTP (STARTTLS + login) to a local test SMTP server (${SINK_LATENCY} ms reply; limits ${SINK_PER_MINUTE || "none"}/min, ${SINK_PER_DAY || "none"}/day; queue configured ${QUEUE_PER_MINUTE}/min, ${QUEUE_PER_DAY}/day)` : "next start (production build), in-memory auth store, mock email provider", arrival: SPREAD_S ? `spread over ${SPREAD_S} s` : "all at the same instant" };
  const tag = (SMTP ? "smtp-" : "") + (arg("tag", "") || (SPREAD_S ? `spread${SPREAD_S}s` : "burst"));
  writeFileSync(`load-test-results-${tag}.json`, JSON.stringify({ meta, results }, null, 2));
  const f = (v: number) => `${(v * 100).toFixed(1)} %`;
  const md = [
    `# Workshop load test — ${meta.arrival}`,
    "",
    `Run ${meta.at} on ${meta.machine}. ${meta.mode}. Simulated Auth/database latency ${meta.adminLatencyMs} ms per call. Arrivals: ${meta.arrival}. Every student in a stage shares one campus IP.`,
    "",
    "| Students at once | Sign-up success | Double-click handled | Email sent | Resend held | Signup p50 / p95 / p99 | Status p95 | API error rate | HTTP 429 | Email delay p50 / p95 | Peak server memory | Wall time |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...results.map((r) => {
      const x = r as { students: number; signupSuccessRate: number; duplicateClickHandled: number; emailSentRate: number; resendHeldByCooldown: number; apiErrorRate: number; http429: number; emailQueueDelay: { p50: number; p95: number }; peakServerMemoryMb: number | null; wallSeconds: number; routes: Record<string, { p50: number; p95: number; p99: number }> };
      const s = x.routes["POST /api/auth/signup"];
      return `| ${x.students} | ${f(x.signupSuccessRate)} | ${f(x.duplicateClickHandled)} | ${f(x.emailSentRate)} | ${f(x.resendHeldByCooldown)} | ${s.p50} / ${s.p95} / ${s.p99} ms | ${x.routes["GET /api/auth/email-status"].p95} ms | ${f(x.apiErrorRate)} | ${x.http429} | ${x.emailQueueDelay.p50} / ${x.emailQueueDelay.p95} ms | ${x.peakServerMemoryMb ?? "—"} MB | ${x.wallSeconds} s |`;
    }),
    "",
    ...(SMTP ? ["", "| Students | Accepted by test SMTP server | Duplicate emails | Emails with a confirmation link | Refused (minute / day limit) | SMTP reply p50 / p95 |", "| --- | --- | --- | --- | --- | --- |",
      ...results.map((r) => { const s = (r as { students: number; smtp: ReturnType<typeof smtpDelta> }).smtp; return `| ${(r as { students: number }).students} | ${s.accepted} (${f(s.acceptanceRate)}) | ${s.duplicateRecipients} | ${s.withLink} | ${s.refusedMinute} / ${s.refusedDay} | ${s.replyP50} / ${s.replyP95} ms |`; })] : []),
    "",
    "Not covered here: Supabase Auth's password sign-in endpoint and the real SMTP server's inbox delivery (external services with their own limits). No real email is sent by this test.",
  ].join("\n");
  writeFileSync(`LOAD_TEST_RESULTS-${tag}.md`, md + "\n");
  console.log(`\nwrote LOAD_TEST_RESULTS-${tag}.md and load-test-results-${tag}.json`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
