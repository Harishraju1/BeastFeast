/**
 * Runs migration 0019 in a real PostgreSQL engine (PGlite, in-process — no server, no production data) on top of
 * small stand-ins for the Supabase pieces it depends on (auth.users, auth.uid(), roles, rate_limits from 0010,
 * the admin guard from 0013), then checks the queue, limiter, idempotency and report functions.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const STUBS = `
create role anon; create role authenticated; create role service_role;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, email_confirmed_at timestamptz, created_at timestamptz not null default now(),
  deleted_at timestamptz, last_sign_in_at timestamptz, confirmation_sent_at timestamptz, recovery_sent_at timestamptz);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
create table public.profiles (id uuid primary key, role text not null default 'student');
create table public.projects (id text primary key, updated_at timestamptz not null default now());
create table public.rate_limits (bucket text not null, key text not null, window_start timestamptz not null, hits integer not null default 0, limit_max integer, primary key (bucket, key, window_start));
create function public.request_ip() returns text language sql stable as $$ select '10.1.1.1' $$;
create function public.is_admin() returns boolean language sql stable as $$ select coalesce(current_setting('test.admin', true), '') = '1' $$;
create function public.is_super_admin() returns boolean language sql stable as $$ select false $$;
create or replace function public.admin_monitoring_guard(p_super boolean) returns void language plpgsql stable as $$
begin
  if not public.is_admin() then raise exception 'Administrator access required.' using errcode = '42501'; end if;
end $$;
`;

let db: PGlite;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await q<T>(sql, params))[0];
const uuid = () => crypto.randomUUID();

beforeAll(async () => {
  db = new PGlite();
  await db.exec(STUBS);
  await db.exec(readFileSync(path.resolve(__dirname, "../../supabase/migrations/0019_event_capacity.sql"), "utf8"));
}, 60_000);
afterAll(async () => {
  await db?.close();
});

describe("migration 0019 in PostgreSQL", () => {
  it("rl_take: per-key fixed windows with retry-after", async () => {
    for (let i = 1; i <= 3; i++) expect(await one("select * from public.rl_take('t', 'acct:a', 3, 3600)")).toMatchObject({ allowed: true, hits: i, retry_after_s: 0 });
    const over = await one<{ allowed: boolean; retry_after_s: number }>("select * from public.rl_take('t', 'acct:a', 3, 3600)");
    expect(over.allowed).toBe(false);
    expect(over.retry_after_s).toBeGreaterThan(0);
    expect(await one("select * from public.rl_take('t', 'acct:b', 3, 3600)")).toMatchObject({ allowed: true, hits: 1 }); // another student is unaffected
  });

  it("rl_hit: signed-out callers (one campus IP) get 20000/h, signed-in users 1000/h each", async () => {
    await db.exec("select set_config('test.uid', '', false)");
    await q("select public.rl_hit('niat_check', 30, 600)");
    expect(await one("select limit_max from public.rate_limits where bucket = 'niat_check' and key like 'ip:%'")).toMatchObject({ limit_max: 20000 });
    const u = uuid();
    await db.exec(`select set_config('test.uid', '${u}', false)`);
    await q("select public.rl_hit('quiz', 30, 600)");
    expect(await one("select limit_max from public.rate_limits where bucket = 'quiz' and key = $1", [u])).toMatchObject({ limit_max: 1000 });
    await db.exec("select set_config('test.uid', '', false)");
  });

  it("signup_begin / signup_finish: one owner per request id, stored answer replayed, failures retaken", async () => {
    const r = uuid();
    expect((await one<{ j: unknown }>("select public.signup_begin($1, 'h1') j", [r])).j).toBeNull();
    expect((await one<{ j: { status: string } }>("select public.signup_begin($1, 'h1') j", [r])).j.status).toBe("processing");
    await q("select public.signup_finish($1, 'done', $2::jsonb)", [r, JSON.stringify({ http: 202, body: { status: "verification_queued" } })]);
    const replay = (await one<{ j: { status: string; result: { http: number } } }>("select public.signup_begin($1, 'h1') j", [r])).j;
    expect(replay).toMatchObject({ status: "done", result: { http: 202 } });
    expect((await one<{ j: { status: string } }>("select public.signup_begin($1, 'other') j", [r])).j.status).toBe("conflict");
    const f = uuid();
    await q("select public.signup_begin($1, 'h2')", [f]);
    await q("select public.signup_finish($1, 'failed', null)", [f]);
    expect((await one<{ j: unknown }>("select public.signup_begin($1, 'h2') j", [f])).j).toBeNull(); // retry allowed
  });

  it("email_enqueue: idempotent, one active email per address, newest link kept", async () => {
    const a = uuid();
    const b = uuid();
    expect(await one("select * from public.email_enqueue($1, null, 'Ann@Campus.test', 'verify', 'L1')", [a])).toMatchObject({ request_id: a, status: "queued", created: true });
    expect(await one("select * from public.email_enqueue($1, null, 'Ann@Campus.test', 'verify', 'L1')", [a])).toMatchObject({ created: false });
    expect(await one("select * from public.email_enqueue($1, null, 'ann@campus.test', 'verify', 'L2')", [b])).toMatchObject({ request_id: a, created: false });
    const rows = await q<{ link: string }>("select link from public.email_outbox where lower(email) = 'ann@campus.test'");
    expect(rows).toHaveLength(1);
    expect(rows[0].link).toBe("L2");
    const cd = await one<{ retry_after_s: number; active_request: string }>("select * from public.email_cooldown('ann@campus.test', 'verify', 60, 5)");
    expect(cd.retry_after_s).toBeGreaterThan(0);
    expect(cd.active_request).toBe(a);
  });

  it("claim → retry with backoff → claim again → sent; counts per provider", async () => {
    const r = uuid();
    await q("select public.email_enqueue($1, null, 'bob@campus.test', 'verify', 'LB')", [r]);
    await q("update public.email_outbox set next_attempt_at = now() - interval '1 second' where status = 'queued'");
    const claimed = await q<{ id: string; attempts: number; status: string }>("select * from public.email_claim(10)");
    expect(claimed.length).toBeGreaterThanOrEqual(1);
    expect(claimed.every((c) => c.status === "sending" && c.attempts === 1)).toBe(true);
    expect(await q("select * from public.email_claim(10)")).toHaveLength(0); // locked: nobody else takes them
    const bob = claimed.find((c) => (c as unknown as { email: string }).email === "bob@campus.test")!;
    expect((await one<{ s: string }>("select public.email_finish($1, false, 'brevo', null, 'HTTP 503', 45) s", [bob.id])).s).toBe("queued");
    const row = await one<{ wait: number; last_error: string }>("select extract(epoch from next_attempt_at - now())::int wait, last_error from public.email_outbox where id = $1", [bob.id]);
    expect(row.wait).toBeGreaterThan(40);
    await q("update public.email_outbox set next_attempt_at = now() where id = $1", [bob.id]);
    expect((await q("select * from public.email_claim(10)")).length).toBe(1);
    expect((await one<{ s: string }>("select public.email_finish($1, true, 'brevo', 'msg-1', null, null) s", [bob.id])).s).toBe("sent");
    expect(await one("select status, link, attempts from public.email_outbox where id = $1", [bob.id])).toMatchObject({ status: "sent", link: null, attempts: 2 });
    expect(await one("select * from public.email_sent_counts() where provider = 'brevo'")).toMatchObject({ last_minute: 1, last_day: 1 });
    expect(await one("select status, queue_ahead from public.email_status($1)", [r])).toMatchObject({ status: "sent", queue_ahead: 0 });
  });

  it("permanent failures and exhausted attempts end as failed with the link removed", async () => {
    const r = uuid();
    await q("select public.email_enqueue($1, null, 'cat@campus.test', 'verify', 'LC')", [r]);
    const [job] = await q<{ id: string }>("select * from public.email_claim(1)");
    await q("select public.email_finish($1, false, 'smtp', null, 'SMTP 550: no such user', null)", [job.id]);
    expect(await one("select status, link from public.email_outbox where id = $1", [job.id])).toMatchObject({ status: "failed", link: null });
    expect(await one("select last_error from public.email_status($1)", [r])).toMatchObject({ last_error: "The email could not be delivered." });
  });

  it("a job stuck in 'sending' (crashed instance) is claimed again after 2 minutes", async () => {
    const r = uuid();
    await q("select public.email_enqueue($1, null, 'dan@campus.test', 'verify', 'LD')", [r]);
    const [job] = await q<{ id: string }>("select * from public.email_claim(1)");
    await q("update public.email_outbox set locked_at = now() - interval '3 minutes' where id = $1", [job.id]);
    const again = await q<{ id: string; attempts: number }>("select * from public.email_claim(5)");
    expect(again.map((j) => j.id)).toContain(job.id);
    expect(again.find((j) => j.id === job.id)!.attempts).toBe(2);
  });

  it("record_client_rollup: keeps known kinds, caps values, ignores junk", async () => {
    const before = Number((await one<{ n: string }>("select count(*) n from public.api_rollups")).n);
    await q("select public.record_client_rollup($1::jsonb)", [JSON.stringify([
      { route: "auth_login", requests: 3, errors: 1, n429: 1, total_ms: 900, max_ms: 500, hist: [0, 1, 1, 0, 1, 0, 0, 0] },
      { route: "evil_route", requests: 5 },
      { route: "rest_read", requests: 10_000_000, hist: [1, 2] },
    ])]);
    const rows = await q<{ route: string; requests: number; hist: number[] }>("select route, requests, hist from public.api_rollups order by id desc limit 2");
    expect(Number((await one<{ n: string }>("select count(*) n from public.api_rollups")).n) - before).toBe(2);
    expect(rows.find((r) => r.route === "rest_read")).toMatchObject({ requests: 100000, hist: [0, 0, 0, 0, 0, 0, 0, 0] });
    await q("select public.record_client_rollup('\"not an array\"'::jsonb)");
  });

  it("hist_percentile reads upper bucket edges", async () => {
    expect((await one<{ p: number }>("select public.hist_percentile(array[90,5,3,1,1,0,0,0]::bigint[], 0.5) p")).p).toBe(50);
    expect((await one<{ p: number }>("select public.hist_percentile(array[90,5,3,1,1,0,0,0]::bigint[], 0.99) p")).p).toBe(400);
    expect((await one<{ p: number | null }>("select public.hist_percentile(array[0,0,0,0,0,0,0,0]::bigint[], 0.5) p")).p).toBeNull();
  });

  it("sim_heartbeat: only signed-in users, only their own session row", async () => {
    const sid = uuid();
    await db.exec("select set_config('test.uid', '', false)");
    await q("select public.sim_heartbeat($1, 'race', 58, 40, 0, 120, false)", [sid]);
    expect(await q("select * from public.sim_sessions where id = $1", [sid])).toHaveLength(0);
    const u = (await one<{ id: string }>("insert into auth.users (email) values ('sim@campus.test') returning id")).id;
    await db.exec(`select set_config('test.uid', '${u}', false)`);
    await q("select public.sim_heartbeat($1, 'race', 58, 40, 0, 120, false)", [sid]);
    await q("select public.sim_heartbeat($1, 'race', 61, 45, 2, 130, true)", [sid]);
    expect(await one("select fps_avg::float fps, errors, ended from public.sim_sessions where id = $1", [sid])).toMatchObject({ fps: 61, errors: 2, ended: true });
    const other = (await one<{ id: string }>("insert into auth.users (email) values ('x@campus.test') returning id")).id;
    await db.exec(`select set_config('test.uid', '${other}', false)`);
    await q("select public.sim_heartbeat($1, 'sumo', 1, 1, 99, 1, false)", [sid]); // someone else's id: ignored
    expect(await one("select errors from public.sim_sessions where id = $1", [sid])).toMatchObject({ errors: 2 });
    await db.exec("select set_config('test.uid', '', false)");
  });

  it("EVENT CAPACITY report: admins only, all sections present, measured values", async () => {
    await db.exec("select set_config('test.admin', '', false)");
    await expect(q("select public.admin_monitoring_event_capacity(24)")).rejects.toThrow(/Administrator access required/);
    await db.exec("select set_config('test.admin', '1', false)");
    await q("insert into public.auth_events (kind) values ('signup_ok'), ('signup_ok'), ('signup_failed')");
    const r = (await one<{ r: Record<string, Record<string, unknown>> }>("select public.admin_monitoring_event_capacity(24) r")).r;
    for (const k of ["students", "auth_events", "logins", "email", "api", "rate_limits", "simulator", "projects", "database"]) expect(r).toHaveProperty(k);
    expect(r.auth_events).toMatchObject({ signup_ok: 2, signup_failed: 1 });
    expect(r.logins).toMatchObject({ ok: 2, failed: 0, rate_limited: 1 });
    expect((r.email.by_status as Record<string, number>).sent).toBe(1);
    expect(r.simulator).toMatchObject({ errors_in_window: 2 });
    expect(Number(r.rate_limits.db_rejected_requests)).toBeGreaterThanOrEqual(1);
    await db.exec("select set_config('test.admin', '', false)");
  });

  it("retention cleanup runs", async () => {
    await q("select public.event_capacity_cleanup()");
  });
});
