/**
 * Live end-to-end check of sign-up email through OUR SMTP server (one real email):
 *   create an unconfirmed account (Auth admin API, Supabase sends nothing) → render the BEAST FEAST email with the
 *   genuine one-time link → send it through the SMTP provider the queue uses → open the link (verifyOtp, as the
 *   /auth/confirm page does) → sign in with the password → a made-up token is refused → delete the test account.
 *
 *   npx tsx scripts/smtp-e2e.ts --to=you+bf-test@gmail.com
 *
 * Uses SMTP_URL / EMAIL_FROM / SUPABASE_SERVICE_ROLE_KEY from .env.local. Never prints keys, passwords or tokens.
 * The email that arrives contains a link that this script has already used, so clicking it will say "expired".
 */
import { createClient } from "@supabase/supabase-js";
import { randomBytes, randomInt } from "node:crypto";
import { confirmLink } from "../src/lib/auth/serverAuth";
import { emailFrom, smtpProvider } from "../src/lib/email/providers";
import { renderEmail } from "../src/lib/email/templates";

try {
  process.loadEnvFile(".env.local");
} catch {
  /* env from shell */
}
const to = process.argv.find((a) => a.startsWith("--to="))?.split("=")[1];
if (!to || !process.env.SMTP_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error("Usage: --to=address; needs SMTP_URL and SUPABASE_SERVICE_ROLE_KEY");
  process.exit(2);
}
const URL_ = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SITE = "https://beast-feast-pi.vercel.app";
const service = createClient(URL_, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
const anon = () => createClient(URL_, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
let pass = 0;
let fail = 0;
let userId: string | null = null;
const check = (name: string, ok: boolean, detail?: string) => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`);
};

async function main() {
  const password = randomBytes(12).toString("hex") + "A1";
  const g = await service.auth.admin.generateLink({
    type: "signup", email: to!, password,
    options: { data: { name: "SMTP Test", campus: "KKH", phone: `+9198${String(randomInt(0, 99_999_999)).padStart(8, "0")}`, niat_id: `N99H01Q${String(randomInt(0, 9999)).padStart(4, "0")}` } },
  });
  userId = g.data.user?.id ?? null;
  check("unconfirmed account created, Supabase sent nothing", !g.error && !!userId && !!g.data.properties?.hashed_token, g.error?.message);
  if (!userId) return;
  const link = confirmLink(SITE, g.data.properties!.hashed_token, "signup");
  const mail = renderEmail("verify", link);
  check("email uses the required subject and the genuine link", mail.subject === "Confirm your BEAST FEAST account" && mail.text.includes(link));

  const smtp = smtpProvider(process.env.SMTP_URL!, emailFrom(), 450, 20);
  const r = await smtp.send({ to: to!, ...mail, idempotencyKey: `e2e-${userId}` });
  check(`SMTP accepted the email${r.ok ? ` in ${r.ms} ms: ${r.response?.slice(0, 18)}` : ""}`, r.ok, r.ok ? undefined : r.error);

  // what /auth/confirm does when the student presses CONFIRM MY EMAIL
  const tokenHash = decodeURIComponent(/token_hash=([^&]+)/.exec(link)![1]);
  check("a made-up token is refused", !!(await anon().auth.verifyOtp({ token_hash: "0".repeat(56), type: "signup" })).error);
  const before = await anon().auth.signInWithPassword({ email: to!, password });
  check("cannot sign in before confirming", !!before.error);
  const v = await anon().auth.verifyOtp({ token_hash: tokenHash, type: "signup" });
  check("opening the link confirms the account", !v.error && !!v.data.session, v.error?.message);
  check("the link works only once", !!(await anon().auth.verifyOtp({ token_hash: tokenHash, type: "signup" })).error);
  const after = await anon().auth.signInWithPassword({ email: to!, password });
  check("the student signs in with their password afterwards", !after.error && !!after.data.session, after.error?.message);
}

main()
  .catch((e) => {
    fail++;
    console.error("ERROR", (e as Error).message);
  })
  .finally(async () => {
    if (userId) {
      const d = await service.auth.admin.deleteUser(userId);
      console.log(d.error ? `cleanup failed: ${d.error.message}` : "test account deleted");
    }
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
