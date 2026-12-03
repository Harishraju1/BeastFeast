/**
 * Live sign-in check with a throwaway account (created with the service key from .env.local, deleted afterwards):
 *   npx tsx scripts/login-smoke.ts [baseUrl]
 * - always: Supabase Auth password sign-in works for an existing-style account;
 * - if the site serves POST /api/auth/login (NIAT login): NIAT ID + password signs in, a wrong password and an unknown
 *   NIAT ID get the same 401, and session cookies are set.
 */
import { randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

process.loadEnvFile(".env.local");
const BASE = process.argv[2] ?? "https://beast-feast-pi.vercel.app";
const service = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const anon = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } });
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

async function main() {
  const tag = String(Date.now() % 10000).padStart(4, "0");
  const niat = `N99H01Z${tag}`; // N99 is not a real intake year
  const email = `${niat.toLowerCase()}@accounts.beastfeast.invalid`;
  const password = `Smoke${randomBytes(6).toString("hex")}1`;
  const made = await service.auth.admin.createUser({ email, password, email_confirm: true, app_metadata: { skip_profile_checks: true }, user_metadata: { name: "Login Smoke", niat_id: niat, campus: "Smoke Test" } });
  if (made.error || !made.data.user) throw new Error(`could not create the test account: ${made.error?.message}`);
  const id = made.data.user.id;
  const made2: string[] = [];
  try {
    const direct = await anon.auth.signInWithPassword({ email, password });
    check("Supabase Auth password sign-in works", !direct.error && !!direct.data.session, direct.error?.message);
    const pub = await anon.auth.signUp({ email: `n99h01y${tag}@accounts.beastfeast.invalid`, password });
    if (pub.data.user) await service.auth.admin.deleteUser(pub.data.user.id);
    check("public sign-up is refused by the database", !!pub.error && !pub.data.user, pub.error?.message);

    const post = (body: unknown) => fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify(body) });
    const probe = await post({});
    if (probe.status === 404) {
      console.log("INFO  this deployment has no NIAT login route (previous version) — NIAT checks skipped");
    } else {
      const ok = await post({ niatId: niat.toLowerCase(), password });
      const cookies = ok.headers.getSetCookie?.() ?? [];
      check("NIAT ID + password signs in and sets the session cookies", ok.status === 200 && cookies.some((c) => /sb-.*-auth-token/.test(c)), `${ok.status} ${(await ok.text()).slice(0, 120)}`);
      const wrong = await post({ niatId: niat, password: "Wrong-password-1" });
      const unknown = await post({ niatId: "N99H01X0000", password });
      const [wb, ub] = [await wrong.text(), await unknown.text()];
      check("wrong password and unknown NIAT ID get the same 401", wrong.status === 401 && unknown.status === 401 && wb === ub, `${wrong.status}/${unknown.status}`);
      const bad = await post({ niatId: "N99X01Z0000", password });
      check("a malformed NIAT ID is rejected with 400", bad.status === 400, String(bad.status));

      // ── self sign-up without email (POST /api/auth/register) ──
      const reg = (body: unknown) => fetch(`${BASE}/api/auth/register`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify(body) });
      const regNiat = `N99H01W${tag}`;
      const regPw = `Signup${randomBytes(5).toString("hex")}2`;
      const form = { name: "Signup Smoke", phone: "9876543210", niatId: regNiat.toLowerCase(), campus: "Smoke Test", password: regPw, confirm: regPw };
      const r1 = await reg(form);
      if (r1.status === 404) console.log("INFO  this deployment has no sign-up route yet — sign-up checks skipped");
      else {
        const regCookies = r1.headers.getSetCookie?.() ?? [];
        check("sign-up without email creates the account and signs in immediately", r1.status === 201 && regCookies.some((c) => /sb-.*-auth-token/.test(c)), `${r1.status} ${(await r1.text()).slice(0, 160)}`);
        const row = (await service.from("profile_private").select("user_id, niat_id, phone").eq("niat_id", regNiat).maybeSingle()).data as { user_id: string; niat_id: string; phone: string } | null;
        if (row) made2.push(row.user_id);
        const prof = row ? ((await service.from("profiles").select("name, campus, role").eq("id", row.user_id).single()).data as { name: string; campus: string; role: string }) : null;
        check("all sign-up fields are saved (name, NIAT ID, phone, campus) as a student", !!row && row.phone === "+919876543210" && prof?.name === "Signup Smoke" && prof?.campus === "Smoke Test" && prof?.role === "student", JSON.stringify({ phone: row?.phone, ...prof }));
        const au = row ? (await service.auth.admin.getUserById(row.user_id)).data.user : null;
        check("no email involved: confirmed at creation, undeliverable internal identity", !!au?.email_confirmed_at && /@accounts\.beastfeast\.invalid$/.test(au?.email ?? "") && !(au?.email ?? "").includes(regNiat.toLowerCase()), au?.email?.replace(/^[^@]+/, "…"));
        const dup = await reg({ ...form, name: "Someone Else" });
        check("a second sign-up with the same NIAT ID is refused", dup.status === 409 && (await dup.text()).includes("Please log in instead"), String(dup.status));
        // a second "device": no cookies shared with the sign-up request
        const again = await post({ niatId: regNiat, password: regPw });
        check("the new account signs in with NIAT ID + password from another device", again.status === 200, String(again.status));
        const mismatch = await reg({ ...form, niatId: `N99H01V${tag}`, confirm: "Different2026" });
        check("password confirmation mismatch is rejected", mismatch.status === 400, String(mismatch.status));
      }
    }
  } finally {
    for (const u of made2) await service.auth.admin.deleteUser(u);
    await service.from("login_attempts").delete().like("niat_id", "N99H01%");
    const del = await service.auth.admin.deleteUser(id);
    console.log(del.error ? `WARN  could not delete the test account: ${del.error.message}` : "cleaned up the test account");
  }
  console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll login checks passed.");
  process.exit(failures ? 1 : 0);
}
void main();
