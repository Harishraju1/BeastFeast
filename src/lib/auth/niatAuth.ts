/**
 * NIAT ID + password authentication, self sign-up without email, and administrator account management — the rules,
 * independent of Supabase so they can be tested. The API routes (src/app/api/auth/login, src/app/api/auth/register,
 * src/app/api/admin/accounts) wire them to Supabase.
 *
 * Design (see supabase/migrations/0021_niat_login.sql):
 *  - Supabase Auth still checks passwords (bcrypt) and issues sessions; it only knows accounts by email, so the
 *    server maps NIAT ID → the account's internal sign-in identity. Students never see or type an email.
 *  - New accounts (self sign-up or created by an administrator) get a random, opaque internal identity
 *    <uuid>@accounts.beastfeast.invalid — not derived from the NIAT ID; ".invalid" is reserved, so no mail can ever be
 *    delivered there. Existing accounts keep theirs. The NIAT ID → account mapping is profile_private (unique).
 *  - Unknown NIAT ID and wrong password get the same answer, so the login form cannot be used to find accounts.
 */
import { NIAT_ID_RE, normalizeNiatId, niatIdError } from "@/lib/validation";

export const INTERNAL_EMAIL_DOMAIN = "accounts.beastfeast.invalid";
/** A fresh internal sign-in identity for a new account (never shown to anyone, never emailed). */
export const newInternalIdentity = () => `${crypto.randomUUID()}@${INTERNAL_EMAIL_DOMAIN}`;

export const LOGIN_FAILED = "Incorrect NIAT ID or password.";
export const NIAT_TAKEN = "This NIAT ID is already registered. Please contact the administrator.";
/** shown on the public sign-up form */
export const NIAT_TAKEN_SIGNUP = "This NIAT ID is already registered. Please log in instead.";
export const ACCOUNT_DEACTIVATED = "This account is deactivated. Please contact the administrator.";
export const ACCOUNT_NOT_ACTIVATED = "This account has not been activated yet. Please contact the administrator.";
export const PASSWORD_MIN = 8;

export function passwordRuleError(pw: string): string | null {
  if (typeof pw !== "string" || pw.length === 0) return "Enter a password.";
  if (pw.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`;
  if (pw.length > 72) return "Use at most 72 characters."; // bcrypt only reads the first 72 bytes
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return "Use letters and at least one number.";
  return null;
}

export type LoginOutcome =
  | { ok: true; userId: string }
  | { ok: false; status: 400 | 401 | 403 | 429 | 503; message: string; field?: "niatId" | "password"; retryAfter?: number };

export interface LoginDeps {
  /** seconds to wait before another attempt (0 = allowed) */
  guard(niat: string, ip: string): Promise<number>;
  record(niat: string, ip: string, ok: boolean): Promise<void>;
  identity(niat: string): Promise<{ userId: string; email: string; suspended: boolean; activated: boolean } | null>;
  /** Supabase Auth password sign-in; on success the session cookies are set by the caller's client */
  passwordSignIn(email: string, password: string): Promise<{ ok: true } | { ok: false; reason: "credentials" | "suspended" | "not_activated" | "rate_limited" | "unavailable" }>;
}

export async function loginWithNiat(deps: LoginDeps, input: { niatId: unknown; password: unknown; ip: string }): Promise<LoginOutcome> {
  const raw = typeof input.niatId === "string" ? input.niatId : "";
  const password = typeof input.password === "string" ? input.password : "";
  const niatErr = niatIdError(raw);
  if (niatErr) return { ok: false, status: 400, message: niatErr, field: "niatId" };
  if (!password) return { ok: false, status: 400, message: "Enter your password.", field: "password" };
  if (password.length > 200) return { ok: false, status: 400, message: LOGIN_FAILED };
  const niat = normalizeNiatId(raw);

  const wait = await deps.guard(niat, input.ip);
  if (wait > 0) return { ok: false, status: 429, message: `Too many unsuccessful attempts. Try again in ${Math.ceil(wait / 60)} minute${wait > 60 ? "s" : ""}.`, retryAfter: wait };

  const who = await deps.identity(niat);
  if (!who) {
    await deps.record(niat, input.ip, false);
    return { ok: false, status: 401, message: LOGIN_FAILED };
  }
  const res = await deps.passwordSignIn(who.email, password);
  if (!res.ok) {
    if (res.reason === "credentials") {
      await deps.record(niat, input.ip, false);
      return { ok: false, status: 401, message: LOGIN_FAILED };
    }
    // the password was right: the account state can be told to its owner
    if (res.reason === "suspended") return { ok: false, status: 403, message: ACCOUNT_DEACTIVATED };
    if (res.reason === "not_activated") return { ok: false, status: 403, message: ACCOUNT_NOT_ACTIVATED };
    if (res.reason === "rate_limited") return { ok: false, status: 429, message: "Too many sign-ins right now. Please wait a minute and try again.", retryAfter: 60 };
    return { ok: false, status: 503, message: "Sign-in is temporarily unavailable. Please try again in a moment." };
  }
  await deps.record(niat, input.ip, true);
  return { ok: true, userId: who.userId };
}

// ───────────── administrator account management ─────────────

export type Role = "student" | "admin" | "super_admin";
export interface Actor {
  id: string;
  role: Role;
}
export interface AccountDeps {
  niatOwner(niat: string): Promise<string | null>;
  /** creates the auth user; the database trigger creates the profile and enforces NIAT ID uniqueness */
  createAuthUser(input: { email: string; password: string; name: string; niatId: string; campus: string; phone?: string; selfRegistered?: boolean }): Promise<{ ok: true; userId: string } | { ok: false; duplicate: boolean; message: string }>;
  setRole(userId: string, role: "student" | "admin"): Promise<void>;
  roleOf(userId: string): Promise<Role | null>;
  setPassword(userId: string, password: string): Promise<void>;
  setSuspended(userId: string, suspended: boolean): Promise<void>;
  activate(userId: string): Promise<void>;
  revokeSessions(userId: string): Promise<void>;
  audit(entry: { actorId: string; targetId: string; field: "account_created" | "password_reset" | "deactivated" | "activated"; note?: string }): Promise<void>;
}

export type AdminResult = { ok: true; userId?: string; message: string } | { ok: false; status: 400 | 403 | 404 | 409; message: string; field?: string };

const isStaff = (r: Role) => r === "admin" || r === "super_admin";

export interface CreateAccountInput {
  niatId?: unknown;
  name?: unknown;
  campus?: unknown;
  password?: unknown;
  role?: unknown;
}

export async function createAccount(deps: AccountDeps, actor: Actor, input: CreateAccountInput, validate: { campus: (c: string) => string | null; normalizeCampus: (c: string) => string }): Promise<AdminResult> {
  if (!isStaff(actor.role)) return { ok: false, status: 403, message: "Administrator access required." };
  const niatRaw = typeof input.niatId === "string" ? input.niatId : "";
  const e = niatIdError(niatRaw);
  if (e) return { ok: false, status: 400, message: e, field: "niatId" };
  const niat = normalizeNiatId(niatRaw);
  const name = typeof input.name === "string" ? input.name.trim().replace(/\s+/g, " ") : "";
  if (name.length < 2 || name.length > 80) return { ok: false, status: 400, message: "Enter the student's full name (2–80 characters).", field: "name" };
  const campus = typeof input.campus === "string" ? input.campus : "";
  const ce = validate.campus(campus);
  if (ce) return { ok: false, status: 400, message: ce, field: "campus" };
  const password = typeof input.password === "string" ? input.password : "";
  const pe = passwordRuleError(password);
  if (pe) return { ok: false, status: 400, message: pe, field: "password" };
  const role = input.role === "admin" ? "admin" : "student";
  if (role === "admin" && actor.role !== "super_admin") return { ok: false, status: 403, message: "Only the Super Admin can create administrator accounts.", field: "role" };

  // never overwrite or reuse an account: refuse an ID that is already registered
  if (await deps.niatOwner(niat)) return { ok: false, status: 409, message: NIAT_TAKEN, field: "niatId" };
  const made = await deps.createAuthUser({ email: newInternalIdentity(), password, name, niatId: niat, campus: validate.normalizeCampus(campus) });
  if (!made.ok) {
    // a request that raced this one may have just taken the ID (the unique index decides)
    if (made.duplicate || (await deps.niatOwner(niat))) return { ok: false, status: 409, message: NIAT_TAKEN, field: "niatId" };
    return { ok: false, status: 400, message: made.message };
  }
  if (role === "admin") await deps.setRole(made.userId, "admin");
  await deps.audit({ actorId: actor.id, targetId: made.userId, field: "account_created", note: role === "admin" ? "role: admin" : undefined });
  return { ok: true, userId: made.userId, message: `Account created for ${niat}.` };
}

export type AccountAction = "reset_password" | "deactivate" | "activate";

export async function accountAction(deps: AccountDeps, actor: Actor, input: { userId?: unknown; action?: unknown; password?: unknown }): Promise<AdminResult> {
  if (!isStaff(actor.role)) return { ok: false, status: 403, message: "Administrator access required." };
  const userId = typeof input.userId === "string" && /^[0-9a-f-]{36}$/i.test(input.userId) ? input.userId : null;
  if (!userId) return { ok: false, status: 400, message: "Unknown account." };
  const action = input.action as AccountAction;
  if (!["reset_password", "deactivate", "activate"].includes(action)) return { ok: false, status: 400, message: "Unknown action." };
  const targetRole = await deps.roleOf(userId);
  if (!targetRole) return { ok: false, status: 404, message: "Unknown account." };
  // the Super Admin is protected; administrators are managed only by the Super Admin
  if (targetRole === "super_admin" && actor.id !== userId) return { ok: false, status: 403, message: "The Super Admin account is protected." };
  if (targetRole === "admin" && actor.role !== "super_admin" && actor.id !== userId) return { ok: false, status: 403, message: "Only the Super Admin can manage administrator accounts." };
  if (action === "deactivate" && actor.id === userId) return { ok: false, status: 400, message: "You cannot deactivate your own account." };

  if (action === "reset_password") {
    const pw = typeof input.password === "string" ? input.password : "";
    const pe = passwordRuleError(pw);
    if (pe) return { ok: false, status: 400, message: pe, field: "password" };
    await deps.setPassword(userId, pw);
    if (actor.id !== userId) await deps.revokeSessions(userId);
    await deps.audit({ actorId: actor.id, targetId: userId, field: "password_reset" });
    return { ok: true, message: actor.id === userId ? "Password changed." : "Password reset. The student is signed out everywhere and uses the new password next time." };
  }
  if (action === "deactivate") {
    await deps.setSuspended(userId, true);
    await deps.revokeSessions(userId);
    await deps.audit({ actorId: actor.id, targetId: userId, field: "deactivated" });
    return { ok: true, message: "Account deactivated and signed out." };
  }
  await deps.setSuspended(userId, false);
  await deps.activate(userId);
  await deps.audit({ actorId: actor.id, targetId: userId, field: "activated" });
  return { ok: true, message: "Account activated." };
}

export { NIAT_ID_RE };

// ───────────── self sign-up (no email) ─────────────

export interface RegisterInput {
  name?: unknown;
  phone?: unknown;
  niatId?: unknown;
  campus?: unknown;
  password?: unknown;
  confirm?: unknown;
}
export interface RegisterValidators {
  campus: (c: string) => string | null;
  normalizeCampus: (c: string) => string;
  mobile: (p: string) => string | null;
  toE164: (p: string) => string;
}
export interface RegisterDeps {
  /** seconds to wait before another sign-up from this network (0 = go ahead) */
  guard(ip: string): Promise<number>;
  niatOwner(niat: string): Promise<string | null>;
  createAuthUser: AccountDeps["createAuthUser"];
  /** signs the new account in (sets the session cookies) */
  signIn(email: string, password: string): Promise<boolean>;
}
export type RegisterOutcome =
  | { ok: true; userId: string; signedIn: boolean }
  | { ok: false; status: 400 | 409 | 429; message: string; field?: string; retryAfter?: number };

/**
 * A student creates their own account: every field is validated here (the form checks the same rules for instant
 * feedback), the NIAT ID must be free, and the account is usable immediately — no email is involved anywhere.
 */
export async function registerStudent(deps: RegisterDeps, input: RegisterInput, ip: string, v: RegisterValidators): Promise<RegisterOutcome> {
  const str = (x: unknown) => (typeof x === "string" ? x : "");
  const name = str(input.name).trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 80) return { ok: false, status: 400, message: "Enter your full name.", field: "name" };
  const phone = str(input.phone);
  const pe = v.mobile(phone);
  if (pe) return { ok: false, status: 400, message: pe, field: "phone" };
  const niatRaw = str(input.niatId);
  const ne = niatIdError(niatRaw);
  if (ne) return { ok: false, status: 400, message: ne, field: "niatId" };
  const niat = normalizeNiatId(niatRaw);
  const campus = str(input.campus);
  const ce = v.campus(campus);
  if (ce) return { ok: false, status: 400, message: ce, field: "campus" };
  const password = str(input.password);
  const pwe = passwordRuleError(password);
  if (pwe) return { ok: false, status: 400, message: pwe, field: "password" };
  if (input.confirm !== undefined && str(input.confirm) !== password) return { ok: false, status: 400, message: "The passwords do not match.", field: "confirm" };

  const wait = await deps.guard(ip);
  if (wait > 0) return { ok: false, status: 429, message: "Many accounts are being created from this network right now. Please try again in a minute.", retryAfter: wait };
  if (await deps.niatOwner(niat)) return { ok: false, status: 409, message: NIAT_TAKEN_SIGNUP, field: "niatId" };
  const email = newInternalIdentity();
  const made = await deps.createAuthUser({ email, password, name, niatId: niat, campus: v.normalizeCampus(campus), phone: v.toE164(phone), selfRegistered: true });
  if (!made.ok) {
    // a simultaneous sign-up may have just taken the ID (the database's unique index decides)
    if (made.duplicate || (await deps.niatOwner(niat))) return { ok: false, status: 409, message: NIAT_TAKEN_SIGNUP, field: "niatId" };
    return { ok: false, status: 400, message: made.message };
  }
  const signedIn = await deps.signIn(email, password);
  return { ok: true, userId: made.userId, signedIn };
}
