/**
 * Runs migration 0021 (NIAT ID login) in a real PostgreSQL engine (PGlite, in-process — no server, no production data)
 * on top of small stand-ins for the Supabase pieces it uses, then checks uniqueness, the login helpers, brute-force
 * limits, session revocation, the closed public sign-up and the staff lookups.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const STUBS = `
create role anon; create role authenticated; create role service_role;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, email_confirmed_at timestamptz, banned_until timestamptz, raw_app_meta_data jsonb not null default '{}');
create table auth.sessions (id uuid primary key default gen_random_uuid(), user_id uuid not null);
create table auth.refresh_tokens (id bigserial primary key, user_id varchar(255), session_id uuid);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
create table public.profiles (id uuid primary key, name text not null default 'X', role text not null default 'student', created_at timestamptz not null default now());
create table public.profile_private (user_id uuid primary key references public.profiles(id), niat_id text unique, legacy_student_id text);
alter table public.profile_private add constraint profile_private_niat_id_check check (niat_id is null or niat_id ~ '^N[0-9]{2}H([0-9]{3}|[0-9]{2}[A-Z])[0-9]{4}$') not valid;
create table public.admin_change_log (id bigserial primary key, at timestamptz not null default now(), actor_id uuid, target_id uuid,
  field text not null constraint admin_change_log_field_check check (field in ('campus', 'niat_id')), old_value text, new_value text);
create table public.rate_limits (bucket text, key text, window_start timestamptz, hits int, primary key (bucket, key, window_start));
create function public.rl_hit(p_bucket text, p_max int, p_window_s int) returns void language sql as $$ select $$;
create function public.normalize_niat(p text) returns text language sql immutable as $$ select nullif(upper(regexp_replace(coalesce(p, ''), '\\s', '', 'g')), '') $$;
create function public.niat_error() returns text language sql immutable as $$ select 'Invalid NIAT Student ID.'::text $$;
create function public.is_admin() returns boolean language sql stable as $$ select coalesce(current_setting('test.admin', true), '') in ('1', 'super') $$;
create function public.is_super_admin() returns boolean language sql stable as $$ select coalesce(current_setting('test.admin', true), '') = 'super' $$;
`;

let db: PGlite;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await q<T>(sql, params))[0];

async function account(niat: string, opts: { role?: string; confirmed?: boolean; banned?: boolean } = {}) {
  const id = crypto.randomUUID();
  await q("insert into auth.users (id, email, email_confirmed_at, banned_until) values ($1, $2, $3, $4)", [id, `${niat.toLowerCase()}@example.test`, opts.confirmed === false ? null : new Date().toISOString(), opts.banned ? "2999-01-01" : null]);
  await q("insert into public.profiles (id, role) values ($1, $2)", [id, opts.role ?? "student"]);
  await q("insert into public.profile_private (user_id, niat_id) values ($1, $2)", [id, niat]);
  return id;
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(STUBS);
  // existing accounts in both ID shapes, as in production, before the migration runs
  await account("N24H01A0001", { role: "super_admin" });
  await account("N24H0100002");
  await db.exec(readFileSync(path.resolve(__dirname, "../../supabase/migrations/0021_niat_login.sql"), "utf8"));
}, 60_000);
afterAll(async () => {
  await db?.close();
});

describe("migration 0021 in PostgreSQL", () => {
  it("keeps every existing account and validates their IDs", async () => {
    expect(await one("select count(*)::int as n from public.profile_private")).toEqual({ n: 2 });
    expect(await one("select convalidated from pg_constraint where conname = 'profile_private_niat_id_check'")).toEqual({ convalidated: true });
  });

  it("NIAT IDs are unique in the database, also across case and spaces", async () => {
    await expect(account("N24H01A0001")).rejects.toThrow(/duplicate|unique/i);
    const id = crypto.randomUUID();
    await q("insert into auth.users (id) values ($1)", [id]);
    await q("insert into public.profiles (id) values ($1)", [id]);
    await expect(q("insert into public.profile_private (user_id, niat_id) values ($1, $2)", [id, "n24h01a0001"])).rejects.toThrow(); // format check (lower case) or unique index
    await expect(q("insert into public.profile_private (user_id, niat_id) values ($1, $2)", [id, "N24X01A0001"])).rejects.toThrow(/check/i);
  });

  it("login_identity maps a NIAT ID (any case) to the sign-in identity and account state", async () => {
    const id = await account("N24H01B0003", { confirmed: false });
    expect(await one("select * from public.login_identity(' n24h01b0003 ')")).toEqual({ user_id: id, email: "n24h01b0003@example.test", suspended: false, activated: false });
    expect(await q("select * from public.login_identity('N99H0100000')")).toEqual([]);
  });

  it("only the service role may call the login helpers", async () => {
    const grants = await q<{ routine_name: string; grantee: string }>(
      "select routine_name, grantee from information_schema.routine_privileges where routine_name in ('login_identity', 'login_guard', 'login_record', 'admin_revoke_sessions') and privilege_type = 'EXECUTE'",
    );
    expect(grants.filter((g) => ["anon", "authenticated", "PUBLIC"].includes(g.grantee))).toEqual([]);
    expect(new Set(grants.filter((g) => g.grantee === "service_role").map((g) => g.routine_name))).toEqual(new Set(["login_identity", "login_guard", "login_record", "admin_revoke_sessions"]));
  });

  it("login_guard: 10 failures lock one NIAT ID; a success clears them; failures elsewhere do not count", async () => {
    for (let i = 0; i < 9; i++) await q("select public.login_record('N24H01A0001', '203.0.113.9', false)");
    expect(await one("select public.login_guard('N24H01A0001', '203.0.113.9') as w")).toEqual({ w: 0 });
    await q("select public.login_record('N24H01A0001', '203.0.113.9', false)");
    const locked = await one<{ w: number }>("select public.login_guard('N24H01A0001', '203.0.113.9') as w");
    expect(locked.w).toBeGreaterThan(800);
    expect(await one("select public.login_guard('N24H0100002', '203.0.113.9') as w")).toEqual({ w: 0 }); // same network, another student
    await q("select public.login_record('N24H01A0001', '203.0.113.9', true)");
    expect(await one("select public.login_guard('N24H01A0001', '203.0.113.9') as w")).toEqual({ w: 0 });
  });

  it("login_guard: 300 failures from one network pause that network; successful logins never count", async () => {
    for (let i = 0; i < 500; i++) await q("select public.login_record($1, '198.51.100.5', true)", [`N24H01C${String(i).padStart(4, "0")}`]);
    expect(await one("select public.login_guard('N24H0100002', '198.51.100.5') as w")).toEqual({ w: 0 });
    for (let i = 0; i < 300; i++) await q("select public.login_record($1, '198.51.100.5', false)", [`N24H01D${String(i).padStart(4, "0")}`]);
    expect((await one<{ w: number }>("select public.login_guard('N24H0100002', '198.51.100.5') as w")).w).toBeGreaterThan(0);
  });

  it("admin_revoke_sessions removes every session and refresh token of that user only", async () => {
    const a = await account("N24H01E0001");
    const b = await account("N24H01E0002");
    for (const u of [a, a, b]) {
      const s = await one<{ id: string }>("insert into auth.sessions (user_id) values ($1) returning id", [u]);
      await q("insert into auth.refresh_tokens (user_id, session_id) values ($1, $2)", [u, s.id]);
    }
    await q("select public.admin_revoke_sessions($1)", [a]);
    expect(await one("select count(*)::int as n from auth.sessions where user_id = $1", [a])).toEqual({ n: 0 });
    expect(await one("select count(*)::int as n from auth.refresh_tokens where user_id = $1", [a])).toEqual({ n: 0 });
    expect(await one("select count(*)::int as n from auth.sessions where user_id = $1", [b])).toEqual({ n: 1 });
  });

  it("public sign-up is closed in the database; admin-created and owner-script accounts are allowed", async () => {
    await db.exec("create constraint trigger enforce_signup_profile after insert on auth.users deferrable initially deferred for each row execute function public.enforce_signup_profile()");
    const insert = async (app: Record<string, unknown>, niat: string | null) => {
      await db.exec("begin");
      try {
        const id = crypto.randomUUID();
        await q("insert into auth.users (id, raw_app_meta_data) values ($1, $2)", [id, JSON.stringify(app)]);
        await q("insert into public.profiles (id) values ($1)", [id]);
        await q("insert into public.profile_private (user_id, niat_id) values ($1, $2)", [id, niat]);
        await db.exec("commit");
        return "ok";
      } catch (e) {
        await db.exec("rollback").catch(() => undefined);
        return (e as Error).message;
      }
    };
    expect(await insert({ provider: "email" }, "N24H01F0001")).toMatch(/Public sign-up is closed/);
    expect(await insert({ provider: "google" }, "N24H01F0002")).toMatch(/Public sign-up is closed/);
    expect(await insert({ provider: "email", created_by_admin: true }, "N24H01F0003")).toBe("ok");
    expect(await insert({ provider: "email", created_by_admin: true }, null)).toMatch(/NIAT/);
    expect(await insert({ provider: "email", skip_profile_checks: true }, null)).toBe("ok");
  });

  it("migration 0022: self-registered accounts (server-set flag) are accepted; the rest stays closed", async () => {
    await db.exec("alter table public.profiles add column if not exists campus text not null default 'KKH'");
    await db.exec(readFileSync(path.resolve(__dirname, "../../supabase/migrations/0022_self_signup_without_email.sql"), "utf8"));
    const insert = async (app: Record<string, unknown>, niat: string | null) => {
      await db.exec("begin");
      try {
        const id = crypto.randomUUID();
        await q("insert into auth.users (id, raw_app_meta_data) values ($1, $2)", [id, JSON.stringify(app)]);
        await q("insert into public.profiles (id) values ($1)", [id]);
        await q("insert into public.profile_private (user_id, niat_id) values ($1, $2)", [id, niat]);
        await db.exec("commit");
        return "ok";
      } catch (e) {
        await db.exec("rollback").catch(() => undefined);
        return (e as Error).message;
      }
    };
    expect(await insert({ provider: "email", self_registered: true }, "N24H01G0001")).toBe("ok");
    expect(await insert({ provider: "email", self_registered: true }, null)).toMatch(/NIAT/);
    expect(await insert({ provider: "email" }, "N24H01G0002")).toMatch(/sign-up page/);
    expect(await insert({ provider: "email", self_registered: true }, "N24H01G0001")).not.toBe("ok"); // duplicate ID
  });

  it("audit log accepts the new account events", async () => {
    for (const f of ["account_created", "password_reset", "deactivated", "activated"]) await q("insert into public.admin_change_log (field, note) values ($1, 'x')", [f]);
    await expect(q("insert into public.admin_change_log (field) values ('password')")).rejects.toThrow(/check/i);
  });

  it("staff lookups by NIAT ID: Super Admin only for search; staff list shows NIAT IDs, no emails", async () => {
    await db.exec("select set_config('test.uid', gen_random_uuid()::text, false), set_config('test.admin', '1', false)");
    await expect(q("select * from public.admin_find_user_by_niat('N24H01A0001')")).rejects.toThrow(/Super Admin/);
    await db.exec("select set_config('test.admin', 'super', false)");
    expect(await one("select role, niat_id from public.admin_find_user_by_niat('n24h01a0001')")).toEqual({ role: "super_admin", niat_id: "N24H01A0001" });
    const cols = await q<{ column_name: string }>("select parameter_name as column_name from information_schema.parameters where specific_name like 'admin_list_staff%' and parameter_mode = 'OUT'");
    expect(cols.map((c) => c.column_name)).not.toContain("email");
    expect((await q("select * from public.admin_list_staff()")).length).toBeGreaterThan(0);
  });
});
