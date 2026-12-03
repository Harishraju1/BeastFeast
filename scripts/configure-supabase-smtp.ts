/**
 * Points Supabase Auth's own email sender at our SMTP server (native "Custom SMTP"), brands the confirmation and
 * reset emails, and sets the email rate limit to what the SMTP account can really send.
 *
 * Needs a Supabase personal access token (Dashboard → Account → Access Tokens) as SUPABASE_ACCESS_TOKEN in
 * .env.local or the shell, plus SMTP_URL and EMAIL_FROM. Never prints the token or the SMTP password.
 *
 *   npx tsx scripts/configure-supabase-smtp.ts            → show the current email settings (changes nothing)
 *   npx tsx scripts/configure-supabase-smtp.ts --apply    → back up the current settings (without secrets), apply, verify
 *
 * Options: --emails-per-hour=200 (Supabase's project-wide cap; personal Gmail allows ~500/day)
 *          --signins-per-5min=150 (per IP address; a campus Wi-Fi is one address)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { renderEmail } from "../src/lib/email/templates";

try {
  process.loadEnvFile(".env.local");
} catch {
  /* env from shell */
}
const env = process.env;
const arg = (k: string, d: number) => Number(process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1] ?? d);
const APPLY = process.argv.includes("--apply");
const EMAILS_PER_HOUR = arg("emails-per-hour", 200);
const SIGNINS_PER_5MIN = arg("signins-per-5min", 150);

const supaUrl = env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL || "";
const ref = /^https:\/\/([a-z0-9]+)\.supabase\.co/.exec(supaUrl)?.[1];
const missing = [!env.SUPABASE_ACCESS_TOKEN && "SUPABASE_ACCESS_TOKEN", !ref && "NEXT_PUBLIC_SUPABASE_URL", !env.SMTP_URL && "SMTP_URL", !env.EMAIL_FROM && "EMAIL_FROM"].filter(Boolean);
if (missing.length) {
  console.error(`Missing: ${missing.join(", ")}`);
  process.exit(2);
}
const API = `https://api.supabase.com/v1/projects/${ref}/config/auth`;
const headers = { authorization: `Bearer ${env.SUPABASE_ACCESS_TOKEN}`, "content-type": "application/json" };
const SECRET = /pass|secret|key|token/i;

async function getConfig(): Promise<Record<string, unknown>> {
  const r = await fetch(API, { headers });
  if (!r.ok) throw new Error(`GET auth config failed: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return (await r.json()) as Record<string, unknown>;
}
const safe = (cfg: Record<string, unknown>) => Object.fromEntries(Object.entries(cfg).filter(([k]) => !SECRET.test(k) || k === "smtp_pass").map(([k, v]) => [k, k === "smtp_pass" ? (v ? "(set)" : "(not set)") : v]));
const show = (cfg: Record<string, unknown>) => {
  const keys = Object.keys(cfg).filter((k) => /^smtp_|^rate_limit_|^mailer_subjects_(confirmation|recovery)$|^site_url$|^mailer_autoconfirm$|^external_email_enabled$/.test(k)).sort();
  for (const k of keys) console.log(`  ${k.padEnd(34)} ${k === "smtp_pass" ? (cfg[k] ? "(set)" : "(not set)") : JSON.stringify(cfg[k])}`);
};

/** Supabase's own template variables are kept: {{ .ConfirmationURL }} is the genuine one-time link. */
function supabaseTemplate(kind: "verify" | "recovery") {
  const mail = renderEmail(kind, "__LINK__");
  return { subject: mail.subject, html: mail.html.replaceAll("__LINK__", "{{ .ConfirmationURL }}") };
}

async function main() {
  const before = await getConfig();
  console.log(`Project ${ref} — current email settings:`);
  show(before);
  if (!APPLY) {
    console.log("\n(read only — run with --apply to change them)");
    return;
  }
  mkdirSync("supabase/.temp", { recursive: true });
  const backup = `supabase/.temp/auth-config-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(backup, JSON.stringify(safe(before), null, 2)); // git-ignored folder; secrets left out

  const smtp = new URL(env.SMTP_URL!);
  const fromM = /^\s*"?(.*?)"?\s*<([^>]+)>\s*$/.exec(env.EMAIL_FROM!);
  const confirm = supabaseTemplate("verify");
  const recovery = supabaseTemplate("recovery");
  const patch: Record<string, unknown> = {
    external_email_enabled: true,
    smtp_host: smtp.hostname,
    smtp_port: smtp.port || (smtp.protocol === "smtps:" ? "465" : "587"),
    smtp_user: decodeURIComponent(smtp.username),
    smtp_pass: decodeURIComponent(smtp.password).replace(/\s+/g, ""),
    smtp_admin_email: fromM?.[2] ?? env.EMAIL_FROM,
    smtp_sender_name: fromM?.[1] || "BEAST FEAST",
    rate_limit_email_sent: EMAILS_PER_HOUR,
    mailer_subjects_confirmation: confirm.subject,
    mailer_templates_confirmation_content: confirm.html,
    mailer_subjects_recovery: recovery.subject,
    mailer_templates_recovery_content: recovery.html,
  };
  // the per-IP sign-in/sign-up limit has had different names; only set the ones this project reports
  for (const k of ["rate_limit_otp", "rate_limit_verify"]) if (k in before && Number(before[k]) < SIGNINS_PER_5MIN) patch[k] = SIGNINS_PER_5MIN;
  // never touch email confirmation itself: accounts must still be confirmed through the link
  if (before.mailer_autoconfirm === true) console.warn("NOTE: email confirmation is OFF in this project (mailer_autoconfirm) — left unchanged.");

  const r = await fetch(API, { method: "PATCH", headers, body: JSON.stringify(patch) });
  if (!r.ok) throw new Error(`PATCH failed: HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
  const after = await getConfig();
  console.log(`\nApplied. Backup of the previous settings (no secrets): ${backup}\nNow:`);
  show(after);
  const ok = after.smtp_host === patch.smtp_host && String(after.smtp_port) === String(patch.smtp_port) && after.smtp_user === patch.smtp_user && Number(after.rate_limit_email_sent) === EMAILS_PER_HOUR && after.mailer_subjects_confirmation === confirm.subject;
  console.log(ok ? "\nVERIFIED: Supabase Auth now sends through the SMTP server above." : "\nWARNING: some values did not read back as set — check the dashboard.");
  process.exit(ok ? 0 : 1);
}
main().catch((e) => {
  console.error("ERROR", (e as Error).message);
  process.exit(1);
});
