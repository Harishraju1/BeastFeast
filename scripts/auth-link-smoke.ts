/**
 * Live check of the Auth behaviour the server sign-up relies on (no migration needed, no email sent):
 *  1. admin generateLink("signup") creates an UNCONFIRMED account and returns a one-time token;
 *  2. a fresh "signup" token can be made for that account WITHOUT its password (used by "resend"), and redeeming
 *     it keeps the password the student chose (a magic link would make Auth discard it — found 2026-12-02);
 *  3. redeeming the token in the browser way (verifyOtp with token_hash) confirms the account and signs in;
 *  4. a signup token is redeemed with type "signup"; a recovery token signs a confirmed user in for a reset;
 *  5. generateLink("signup") for an already-confirmed address is refused.
 * Uses throwaway beastfeast-link-*@example.com accounts and deletes them at the end (also on failure).
 * Admin generateLink never sends an email. Never prints keys, passwords or tokens.
 *
 *   npx tsx scripts/auth-link-smoke.ts
 */
import { createClient } from "@supabase/supabase-js";
import { randomBytes, randomInt } from "node:crypto";

try {
  process.loadEnvFile(".env.local");
} catch {
  /* env from shell */
}
const URL_ = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL!;
const service = createClient(URL_, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
const anon = () => createClient(URL_, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });

const tag = randomBytes(3).toString("hex");
const created: string[] = [];
let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  (${typeof detail === "string" ? detail : JSON.stringify(detail)})`}`);
}
const student = (n: number) => ({
  email: `beastfeast-link-${n}-${tag}@example.com`,
  password: randomBytes(12).toString("hex") + "A1",
  data: { name: `Link Smoke ${n}`, campus: "KKH", phone: `+9198${String(randomInt(0, 99_999_999)).padStart(8, "0")}`, niat_id: `N99H01Q${String(randomInt(0, 9999)).padStart(4, "0")}` },
});
const confirmedAt = async (id: string) => (await service.auth.admin.getUserById(id)).data.user?.email_confirmed_at ?? null;

async function main() {
  // 1 + 2 + 3: sign-up token → resend (magic link) → redeem
  const a = student(1);
  const g1 = await service.auth.admin.generateLink({ type: "signup", email: a.email, password: a.password, options: { data: a.data } });
  if (g1.data.user) created.push(g1.data.user.id);
  check("generateLink(signup) creates the account and returns a token", !g1.error && !!g1.data.user && !!g1.data.properties?.hashed_token, g1.error?.message);
  if (!g1.data.user) return;
  check("the new account is NOT confirmed yet", (await confirmedAt(g1.data.user.id)) === null);
  const prof = await service.from("profiles").select("id").eq("id", g1.data.user.id).maybeSingle();
  check("the profile trigger ran (profile row exists)", !!prof.data, prof.error?.message);
  const signIn0 = await anon().auth.signInWithPassword({ email: a.email, password: a.password });
  check("an unconfirmed account cannot sign in", !!signIn0.error, signIn0.error?.message);

  const g2 = await service.auth.admin.generateLink({ type: "signup", email: a.email } as never);
  check("generateLink(signup) without the password re-issues the link (resend)", !g2.error && !!g2.data.properties?.hashed_token, g2.error?.message);
  const v2 = await anon().auth.verifyOtp({ token_hash: g2.data.properties!.hashed_token, type: "signup" });
  check("redeeming the resent link signs the student in", !v2.error && !!v2.data.session, v2.error?.message);
  check("…and confirms the email", (await confirmedAt(g1.data.user.id)) !== null);
  const again = await anon().auth.verifyOtp({ token_hash: g2.data.properties!.hashed_token, type: "signup" });
  check("the link works only once", !!again.error, "second use succeeded");
  const signIn1 = await anon().auth.signInWithPassword({ email: a.email, password: a.password });
  check("the confirmed student signs in with their original password (no email involved)", !signIn1.error && !!signIn1.data.session, signIn1.error?.message);

  // 5: confirmed address cannot be signed up again
  const g3 = await service.auth.admin.generateLink({ type: "signup", email: a.email, password: a.password });
  check("generateLink(signup) is refused for a confirmed address", !!g3.error, "no error");
  console.log(`      (refusal code: ${g3.error ? ((g3.error as { code?: string }).code ?? g3.error.status) : "—"})`);

  // 4: the original sign-up link type
  const b = student(2);
  const gb = await service.auth.admin.generateLink({ type: "signup", email: b.email, password: b.password, options: { data: b.data } });
  if (gb.data.user) created.push(gb.data.user.id);
  const vb = await anon().auth.verifyOtp({ token_hash: gb.data.properties!.hashed_token, type: "signup" });
  check("redeeming the sign-up link (type signup) confirms and signs in", !vb.error && !!vb.data.session && (await confirmedAt(gb.data.user!.id)) !== null, vb.error?.message);
  const gr = await service.auth.admin.generateLink({ type: "recovery", email: b.email });
  const vr = await anon().auth.verifyOtp({ token_hash: gr.data.properties!.hashed_token, type: "recovery" });
  check("a recovery link signs the student in for a password reset", !gr.error && !vr.error && !!vr.data.session, gr.error?.message ?? vr.error?.message);
}

main()
  .catch((e) => {
    fail++;
    console.error("ERROR", (e as Error).message);
  })
  .finally(async () => {
    for (const id of created) {
      const d = await service.auth.admin.deleteUser(id);
      if (d.error) console.error(`cleanup failed for a test account: ${d.error.message}`);
    }
    console.log(`\n${pass} passed, ${fail} failed · ${created.length} test account(s) removed`);
    process.exit(fail ? 1 : 0);
  });
