/** NIAT ID login and administrator account management (the rules behind /api/auth/login and /api/admin/accounts). */
import { describe, expect, it } from "vitest";
import { type AccountDeps, type LoginDeps, ACCOUNT_DEACTIVATED, ACCOUNT_NOT_ACTIVATED, LOGIN_FAILED, NIAT_TAKEN, NIAT_TAKEN_SIGNUP, type RegisterDeps, accountAction, createAccount, loginWithNiat, passwordRuleError, registerStudent } from "@/lib/auth/niatAuth";
import { campusError, mobileError, normalizeCampus, toE164India } from "@/lib/validation";

interface User { id: string; email: string; password: string; niat: string; role: "student" | "admin" | "super_admin"; suspended: boolean; activated: boolean; sessions: number }

/** In-memory stand-in for Supabase Auth + the database, with the same uniqueness rule as the unique index. */
function world() {
  const users: User[] = [];
  const attempts: { niat: string; ip: string; ok: boolean; at: number }[] = [];
  const audit: { actorId: string; targetId: string; field: string }[] = [];
  let now = 0;
  let seq = 0;
  const add = (u: Partial<User> & { niat: string; password: string }) => {
    const user: User = { id: `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`, email: `${u.niat.toLowerCase()}@x.test`, role: "student", suspended: false, activated: true, sessions: 1, ...u };
    users.push(user);
    return user;
  };
  const login: LoginDeps = {
    async guard(niat, ip) {
      const recent = attempts.filter((a) => !a.ok && now - a.at < 15 * 60);
      const byNiat = recent.filter((a) => a.niat === niat);
      if (byNiat.length >= 10) return 15 * 60 - (now - byNiat[byNiat.length - 10].at);
      const byIp = recent.filter((a) => a.ip === ip && ip);
      if (byIp.length >= 300) return 60;
      return 0;
    },
    async record(niat, ip, ok) {
      attempts.push({ niat, ip, ok, at: now });
      if (ok) for (let i = attempts.length - 1; i >= 0; i--) if (attempts[i].niat === niat && !attempts[i].ok) attempts.splice(i, 1);
    },
    async identity(niat) {
      const u = users.find((x) => x.niat === niat);
      return u ? { userId: u.id, email: u.email, suspended: u.suspended, activated: u.activated } : null;
    },
    async passwordSignIn(email, password) {
      const u = users.find((x) => x.email === email);
      if (!u || u.password !== password) return { ok: false, reason: "credentials" };
      if (u.suspended) return { ok: false, reason: "suspended" };
      if (!u.activated) return { ok: false, reason: "not_activated" };
      u.sessions++;
      return { ok: true };
    },
  };
  const accounts: AccountDeps = {
    async niatOwner(niat) {
      return users.find((x) => x.niat === niat)?.id ?? null;
    },
    async createAuthUser({ email, password, niatId }) {
      await Promise.resolve(); // let a concurrent request interleave here
      if (users.some((x) => x.niat === niatId)) return { ok: false, duplicate: true, message: "duplicate" };
      const u = add({ niat: niatId, password, email });
      return { ok: true, userId: u.id };
    },
    async setRole(id, role) {
      users.find((x) => x.id === id)!.role = role;
    },
    async roleOf(id) {
      return users.find((x) => x.id === id)?.role ?? null;
    },
    async setPassword(id, pw) {
      users.find((x) => x.id === id)!.password = pw;
    },
    async setSuspended(id, v) {
      users.find((x) => x.id === id)!.suspended = v;
    },
    async activate(id) {
      users.find((x) => x.id === id)!.activated = true;
    },
    async revokeSessions(id) {
      users.find((x) => x.id === id)!.sessions = 0;
    },
    async audit(e) {
      audit.push(e);
    },
  };
  return { users, attempts, audit, add, login, accounts, tick: (s: number) => (now += s) };
}
const V = { campus: campusError, normalizeCampus };

describe("NIAT ID login", () => {
  it("an existing user signs in with NIAT ID + password (case and spaces normalised)", async () => {
    const w = world();
    const u = w.add({ niat: "N24H01A0001", password: "beast2026x" });
    expect(await loginWithNiat(w.login, { niatId: " n24h01a0001 ", password: "beast2026x", ip: "1.2.3.4" })).toEqual({ ok: true, userId: u.id });
  });
  it("also accepts the all-digit format N24H0100001", async () => {
    const w = world();
    w.add({ niat: "N24H0100001", password: "beast2026x" });
    expect((await loginWithNiat(w.login, { niatId: "N24H0100001", password: "beast2026x", ip: "" })).ok).toBe(true);
  });
  it("wrong password and unknown NIAT ID get the same answer", async () => {
    const w = world();
    w.add({ niat: "N24H01A0001", password: "beast2026x" });
    const a = await loginWithNiat(w.login, { niatId: "N24H01A0001", password: "nope12345", ip: "1.1.1.1" });
    const b = await loginWithNiat(w.login, { niatId: "N24H01A0999", password: "beast2026x", ip: "1.1.1.1" });
    expect(a).toEqual({ ok: false, status: 401, message: LOGIN_FAILED });
    expect(b).toEqual(a);
  });
  it.each([["", "x"], ["N24H01A0001", ""], ["N24X01A0001", "beast2026x"], ["N24H01AB001", "beast2026x"]])("rejects blank or malformed input %j", async (niatId, password) => {
    const w = world();
    const r = await loginWithNiat(w.login, { niatId, password, ip: "" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(400);
    expect(w.attempts).toHaveLength(0); // nothing reached the account check
  });
  it("10 wrong passwords lock that NIAT ID for 15 minutes; others on the same network are not affected", async () => {
    const w = world();
    w.add({ niat: "N24H01A0001", password: "beast2026x" });
    w.add({ niat: "N24H01A0002", password: "other2026x" });
    for (let i = 0; i < 10; i++) await loginWithNiat(w.login, { niatId: "N24H01A0001", password: `bad${i}xxxxx`, ip: "10.0.0.1" });
    const locked = await loginWithNiat(w.login, { niatId: "N24H01A0001", password: "beast2026x", ip: "10.0.0.1" });
    expect(locked.ok).toBe(false);
    if (!locked.ok) expect(locked.status).toBe(429);
    expect((await loginWithNiat(w.login, { niatId: "N24H01A0002", password: "other2026x", ip: "10.0.0.1" })).ok).toBe(true);
    w.tick(15 * 60 + 1);
    expect((await loginWithNiat(w.login, { niatId: "N24H01A0001", password: "beast2026x", ip: "10.0.0.1" })).ok).toBe(true);
  });
  it("1,000 students signing in from one campus network are never blocked by each other", async () => {
    const w = world();
    for (let i = 0; i < 1000; i++) w.add({ niat: `N24H01A${String(i).padStart(4, "0")}`, password: "beast2026x" });
    const results = await Promise.all(Array.from({ length: 1000 }, (_, i) => loginWithNiat(w.login, { niatId: `N24H01A${String(i).padStart(4, "0")}`, password: "beast2026x", ip: "203.0.113.7" })));
    expect(results.filter((r) => r.ok)).toHaveLength(1000);
  });
  it("deactivated and not-yet-activated accounts are told so only after the right password", async () => {
    const w = world();
    w.add({ niat: "N24H01A0001", password: "beast2026x", suspended: true });
    w.add({ niat: "N24H01A0002", password: "beast2026x", activated: false });
    expect(await loginWithNiat(w.login, { niatId: "N24H01A0001", password: "wrong2026x", ip: "" })).toMatchObject({ status: 401, message: LOGIN_FAILED });
    expect(await loginWithNiat(w.login, { niatId: "N24H01A0001", password: "beast2026x", ip: "" })).toMatchObject({ status: 403, message: ACCOUNT_DEACTIVATED });
    expect(await loginWithNiat(w.login, { niatId: "N24H01A0002", password: "beast2026x", ip: "" })).toMatchObject({ status: 403, message: ACCOUNT_NOT_ACTIVATED });
  });
});

describe("administrator account creation", () => {
  const admin = { id: "a", role: "admin" as const };
  const sup = { id: "s", role: "super_admin" as const };
  const input = { niatId: "N24H01B0002", name: "Asha Rao", campus: "KKH", password: "beast2026x" };

  it("creates an account with an undeliverable internal identity and audits it", async () => {
    const w = world();
    const r = await createAccount(w.accounts, admin, input, V);
    expect(r.ok).toBe(true);
    expect(w.users[0].email).toMatch(/^[0-9a-f-]{36}@accounts\.beastfeast\.invalid$/);
    expect(w.users[0].email.toLowerCase()).not.toContain("n24h01b0002"); // not derived from the NIAT ID
    expect(w.audit[0]).toMatchObject({ actorId: "a", field: "account_created" });
  });
  it("refuses a NIAT ID that is already registered (never overwrites the existing account)", async () => {
    const w = world();
    const existing = w.add({ niat: "N24H01B0002", password: "keepme2026" });
    const r = await createAccount(w.accounts, admin, { ...input, niatId: "n24h01b0002 " }, V);
    expect(r).toMatchObject({ ok: false, status: 409, message: NIAT_TAKEN });
    expect(w.users).toHaveLength(1);
    expect(existing.password).toBe("keepme2026");
  });
  it("two simultaneous requests for the same NIAT ID create exactly one account", async () => {
    const w = world();
    const [a, b] = await Promise.all([createAccount(w.accounts, admin, input, V), createAccount(w.accounts, sup, input, V)]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect([a, b].find((r) => !r.ok)).toMatchObject({ status: 409, message: NIAT_TAKEN });
    expect(w.users).toHaveLength(1);
  });
  it("students cannot create accounts; only the Super Admin creates administrators", async () => {
    const w = world();
    expect(await createAccount(w.accounts, { id: "x", role: "student" }, input, V)).toMatchObject({ ok: false, status: 403 });
    expect(await createAccount(w.accounts, admin, { ...input, role: "admin" }, V)).toMatchObject({ ok: false, status: 403 });
    const r = await createAccount(w.accounts, sup, { ...input, role: "admin" }, V);
    expect(r.ok).toBe(true);
    expect(w.users[0].role).toBe("admin");
  });
  it.each([
    [{ niatId: "N24X01B0002" }, "niatId"],
    [{ name: "A" }, "name"],
    [{ campus: "<script>" }, "campus"],
    [{ password: "short1" }, "password"],
    [{ password: "lettersonly" }, "password"],
  ])("validates input %j", async (patch, field) => {
    const w = world();
    expect(await createAccount(w.accounts, admin, { ...input, ...patch }, V)).toMatchObject({ ok: false, status: 400, field });
    expect(w.users).toHaveLength(0);
  });
});

describe("administrator password reset and activation", () => {
  it("reset sets the new password, signs the student out everywhere and is audited (no password in the log)", async () => {
    const w = world();
    const u = w.add({ niat: "N24H01A0001", password: "old2026xx" });
    const r = await accountAction(w.accounts, { id: "a", role: "admin" }, { userId: u.id, action: "reset_password", password: "new2026xyz" });
    expect(r.ok).toBe(true);
    expect(u.password).toBe("new2026xyz");
    expect(u.sessions).toBe(0);
    expect(w.audit.at(-1)).toEqual({ actorId: "a", targetId: u.id, field: "password_reset" });
    expect(JSON.stringify(w.audit)).not.toContain("new2026xyz");
    expect((await loginWithNiat(w.login, { niatId: "N24H01A0001", password: "old2026xx", ip: "" })).ok).toBe(false);
    expect((await loginWithNiat(w.login, { niatId: "N24H01A0001", password: "new2026xyz", ip: "" })).ok).toBe(true);
  });
  it("deactivate blocks sign-in and ends sessions; activate restores it", async () => {
    const w = world();
    const u = w.add({ niat: "N24H01A0001", password: "beast2026x" });
    await accountAction(w.accounts, { id: "a", role: "admin" }, { userId: u.id, action: "deactivate" });
    expect(u.sessions).toBe(0);
    expect(await loginWithNiat(w.login, { niatId: "N24H01A0001", password: "beast2026x", ip: "" })).toMatchObject({ status: 403 });
    await accountAction(w.accounts, { id: "a", role: "admin" }, { userId: u.id, action: "activate" });
    expect((await loginWithNiat(w.login, { niatId: "N24H01A0001", password: "beast2026x", ip: "" })).ok).toBe(true);
  });
  it("the Super Admin is protected, admins are managed only by the Super Admin, students have no access", async () => {
    const w = world();
    const sa = w.add({ niat: "N24H01A0001", password: "beast2026x", role: "super_admin" });
    const ad = w.add({ niat: "N24H01A0002", password: "beast2026x", role: "admin" });
    const st = w.add({ niat: "N24H01A0003", password: "beast2026x" });
    expect(await accountAction(w.accounts, { id: ad.id, role: "admin" }, { userId: sa.id, action: "reset_password", password: "hack2026xx" })).toMatchObject({ status: 403 });
    expect(await accountAction(w.accounts, { id: "other", role: "admin" }, { userId: ad.id, action: "deactivate" })).toMatchObject({ status: 403 });
    expect(await accountAction(w.accounts, { id: st.id, role: "student" }, { userId: st.id, action: "reset_password", password: "mine2026xx" })).toMatchObject({ status: 403 });
    expect(await accountAction(w.accounts, { id: sa.id, role: "super_admin" }, { userId: sa.id, action: "deactivate" })).toMatchObject({ status: 400 });
    expect((await accountAction(w.accounts, { id: sa.id, role: "super_admin" }, { userId: ad.id, action: "deactivate" })).ok).toBe(true);
  });
});

describe("password rules", () => {
  it("8–72 characters with letters and a number", () => {
    expect(passwordRuleError("beast2026")).toBeNull();
    expect(passwordRuleError("short1")).not.toBeNull();
    expect(passwordRuleError("a".repeat(70) + "123")).not.toBeNull();
    expect(passwordRuleError("12345678")).not.toBeNull();
  });
});

describe("self sign-up without email", () => {
  const RV = { campus: campusError, normalizeCampus, mobile: mobileError, toE164: toE164India };
  const form = { name: "Asha Rao", phone: "98765 43210", niatId: " n24h01b0002 ", campus: "  Chevella  ", password: "beast2026x", confirm: "beast2026x" };
  function deps(w: ReturnType<typeof world>, opts: { guard?: number } = {}): RegisterDeps & { signIns: string[] } {
    const signIns: string[] = [];
    return {
      signIns,
      guard: async () => opts.guard ?? 0,
      niatOwner: w.accounts.niatOwner,
      createAuthUser: w.accounts.createAuthUser,
      async signIn(email, password) {
        const r = await w.login.passwordSignIn(email, password);
        if (r.ok) signIns.push(email);
        return r.ok;
      },
    };
  }

  it("creates the account immediately, normalises the fields and signs the student in (no email anywhere)", async () => {
    const w = world();
    const d = deps(w);
    const r = await registerStudent(d, form, "203.0.113.1", RV);
    expect(r).toMatchObject({ ok: true, signedIn: true });
    expect(w.users).toHaveLength(1);
    expect(w.users[0].niat).toBe("N24H01B0002");
    expect(w.users[0].email).toMatch(/@accounts\.beastfeast\.invalid$/);
    expect(d.signIns).toHaveLength(1);
    // the same NIAT ID + password then works from any device
    expect((await loginWithNiat(w.login, { niatId: "N24H01B0002", password: "beast2026x", ip: "198.51.100.9" })).ok).toBe(true);
  });
  it("refuses a registered NIAT ID with the sign-up message and never touches the existing account", async () => {
    const w = world();
    const existing = w.add({ niat: "N24H01B0002", password: "keepme2026" });
    const r = await registerStudent(deps(w), form, "", RV);
    expect(r).toMatchObject({ ok: false, status: 409, message: NIAT_TAKEN_SIGNUP, field: "niatId" });
    expect(w.users).toHaveLength(1);
    expect(existing.password).toBe("keepme2026");
  });
  it("two simultaneous sign-ups with one NIAT ID create exactly one account", async () => {
    const w = world();
    const [a, b] = await Promise.all([registerStudent(deps(w), form, "", RV), registerStudent(deps(w), { ...form, name: "Someone Else" }, "", RV)]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect([a, b].find((r) => !r.ok)).toMatchObject({ status: 409, message: NIAT_TAKEN_SIGNUP });
    expect(w.users).toHaveLength(1);
  });
  it.each([
    [{ name: "A" }, "name"],
    [{ phone: "12345" }, "phone"],
    [{ niatId: "" }, "niatId"],
    [{ niatId: "N24X01B0002" }, "niatId"],
    [{ campus: "" }, "campus"],
    [{ password: "short1", confirm: "short1" }, "password"],
    [{ password: "onlyletters", confirm: "onlyletters" }, "password"],
    [{ confirm: "different2026" }, "confirm"],
  ])("validates %j on the server", async (patch, field) => {
    const w = world();
    expect(await registerStudent(deps(w), { ...form, ...patch }, "", RV)).toMatchObject({ ok: false, status: 400, field });
    expect(w.users).toHaveLength(0);
  });
  it("a network that is over the sign-up limit gets 429 with a wait time", async () => {
    const w = world();
    expect(await registerStudent(deps(w, { guard: 42 }), form, "203.0.113.1", RV)).toMatchObject({ ok: false, status: 429, retryAfter: 42 });
    expect(w.users).toHaveLength(0);
  });
});
