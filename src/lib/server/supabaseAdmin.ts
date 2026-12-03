// server-only module: imported by API route handlers only (the guard below stops accidental browser use)
import { type SupabaseClient, createClient } from "@supabase/supabase-js";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import type { AccountDeps, LoginDeps, RegisterDeps, Role } from "@/lib/auth/niatAuth";

/**
 * Server-only Supabase access for NIAT login and account administration.
 * Keys come from server environment variables (never NEXT_PUBLIC_): SUPABASE_SECRET_KEY (new sb_secret_… key,
 * preferred) or SUPABASE_SERVICE_ROLE_KEY (legacy). Nothing here is imported by browser code ("server-only").
 */
const URL_ = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "";
const PUBLIC_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
const SECRET = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "";

if (typeof window !== "undefined") throw new Error("supabaseAdmin is server-only");

export const serverAuthConfigured = () => Boolean(URL_ && PUBLIC_KEY && SECRET);

let admin: SupabaseClient | null = null;
export function adminClient(): SupabaseClient {
  if (!admin) admin = createClient(URL_, SECRET, { auth: { persistSession: false, autoRefreshToken: false } });
  return admin;
}

/** Client IP as seen by the hosting platform (Vercel sets x-forwarded-for; the first entry is the visitor). */
export function clientIp(req: Request): string {
  const xf = req.headers.get("x-forwarded-for") ?? "";
  const ip = (xf.split(",")[0] || req.headers.get("x-real-ip") || "").trim();
  return /^[0-9a-f.:]{3,45}$/i.test(ip) ? ip : "";
}

/**
 * Supabase client bound to the response cookies: a successful password sign-in stores the session as the normal
 * Supabase cookies, exactly as a browser sign-in would. With a new-style secret key and the project's
 * "Sb-Forwarded-For" setting enabled, Supabase rate-limits by the student's own IP instead of the server's.
 */
async function cookieClient(ip: string) {
  const store = await cookies();
  const forward = SECRET.startsWith("sb_secret_") && process.env.SUPABASE_FORWARD_CLIENT_IP === "1" && ip;
  return createServerClient(URL_, forward ? SECRET : PUBLIC_KEY, {
    cookies: {
      getAll: () => store.getAll(),
      setAll: (list) => list.forEach(({ name, value, options }) => store.set(name, value, options)),
    },
    ...(forward ? { global: { headers: { "sb-forwarded-for": ip } } } : {}),
  });
}

export function loginDeps(ip: string): LoginDeps {
  const db = adminClient();
  return {
    async guard(niat, at) {
      const { data, error } = await db.rpc("login_guard", { p_niat: niat, p_ip: at });
      if (error) throw new Error(error.message);
      return Number(data ?? 0);
    },
    async record(niat, at, ok) {
      await db.rpc("login_record", { p_niat: niat, p_ip: at, p_ok: ok });
    },
    async identity(niat) {
      const { data, error } = await db.rpc("login_identity", { p_niat: niat });
      if (error) throw new Error(error.message);
      const r = (data as { user_id: string; email: string; suspended: boolean; activated: boolean }[] | null)?.[0];
      return r ? { userId: r.user_id, email: r.email, suspended: r.suspended, activated: r.activated } : null;
    },
    async passwordSignIn(email, password) {
      const sb = await cookieClient(ip);
      const { error } = await sb.auth.signInWithPassword({ email, password });
      if (!error) return { ok: true };
      const m = error.message.toLowerCase();
      if (/invalid login credentials|invalid credentials/.test(m)) return { ok: false, reason: "credentials" };
      if (/banned/.test(m)) return { ok: false, reason: "suspended" };
      if (/email not confirmed|not confirmed/.test(m)) return { ok: false, reason: "not_activated" };
      if (error.status === 429 || /rate limit|too many/.test(m)) return { ok: false, reason: "rate_limited" };
      return { ok: false, reason: "unavailable" };
    },
  };
}

export function accountDeps(): AccountDeps {
  const db = adminClient();
  const must = <T>(r: { data: T; error: { message: string } | null }) => {
    if (r.error) throw new Error(r.error.message);
    return r.data;
  };
  return {
    async niatOwner(niat) {
      const rows = must(await db.from("profile_private").select("user_id").eq("niat_id", niat).limit(1)) as { user_id: string }[];
      return rows[0]?.user_id ?? null;
    },
    async createAuthUser({ email, password, name, niatId, campus, phone, selfRegistered }) {
      const { data, error } = await db.auth.admin.createUser({
        email,
        password,
        email_confirm: true, // usable immediately; no email is ever sent (the identity is an undeliverable .invalid address)
        app_metadata: selfRegistered ? { self_registered: true } : { created_by_admin: true },
        user_metadata: { name, niat_id: niatId, campus, ...(phone ? { phone } : {}) },
      });
      if (error || !data.user) {
        const m = error?.message ?? "";
        return { ok: false, duplicate: /already (been )?registered|already exists|duplicate|NIAT ID is already/i.test(m), message: /database error/i.test(m) ? "The account could not be created. Check your NIAT ID, mobile number and campus name." : "The account could not be created. Please try again." };
      }
      return { ok: true, userId: data.user.id };
    },
    async setRole(userId, role) {
      must(await db.from("profiles").update({ role }).eq("id", userId));
    },
    async roleOf(userId) {
      const rows = must(await db.from("profiles").select("role").eq("id", userId).limit(1)) as { role: Role }[];
      return rows[0]?.role ?? null;
    },
    async setPassword(userId, password) {
      const { error } = await db.auth.admin.updateUserById(userId, { password });
      if (error) throw new Error("The password could not be changed. Please try again.");
    },
    async setSuspended(userId, suspended) {
      const { error } = await db.auth.admin.updateUserById(userId, { ban_duration: suspended ? "876000h" : "none" });
      if (error) throw new Error("The account status could not be changed. Please try again.");
    },
    async activate(userId) {
      const { error } = await db.auth.admin.updateUserById(userId, { email_confirm: true });
      if (error) throw new Error("The account could not be activated. Please try again.");
    },
    async revokeSessions(userId) {
      must(await db.rpc("admin_revoke_sessions", { p_user: userId }));
    },
    async audit({ actorId, targetId, field, note }) {
      must(await db.from("admin_change_log").insert({ actor_id: actorId, target_id: targetId, field, note: note ?? null }));
    },
  };
}

export function registerDeps(ip: string): RegisterDeps {
  const db = adminClient();
  const acc = accountDeps();
  const login = loginDeps(ip);
  return {
    async guard(at) {
      if (!at) return 0;
      // a whole campus may register at once from one network: 2,000 sign-ups per network per hour
      const { data, error } = await db.rpc("rl_take", { p_bucket: "signup", p_key: `ip:${at}`, p_max: 2000, p_window_s: 3600 });
      if (error) return 0; // the limiter is a safeguard; never block sign-up because it is unavailable
      const r = (data as { allowed: boolean; retry_after_s: number }[] | null)?.[0];
      return r && !r.allowed ? Math.max(1, r.retry_after_s) : 0;
    },
    niatOwner: acc.niatOwner,
    createAuthUser: acc.createAuthUser,
    async signIn(email, password) {
      return (await login.passwordSignIn(email, password)).ok;
    },
  };
}
