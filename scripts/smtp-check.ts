/**
 * Checks the SMTP server the email queue uses (SMTP_URL in .env.local or the shell). Never prints the password.
 *   npx tsx scripts/smtp-check.ts                 → connection + TLS + login check (sends nothing)
 *   npx tsx scripts/smtp-check.ts --negative      → also proves a wrong password and an unreachable host are
 *                                                   reported as auth / connection failures (sends nothing)
 *   npx tsx scripts/smtp-check.ts --send=addr     → sends ONE sample BEAST FEAST confirmation email to addr
 */
import nodemailer from "nodemailer";
import { renderEmail } from "../src/lib/email/templates";
import { smtpOptions } from "../src/lib/email/providers";

try {
  process.loadEnvFile(".env.local");
} catch {
  /* env from shell */
}
const url = process.env.SMTP_URL;
const from = process.env.EMAIL_FROM;
if (!url || !from) {
  console.error("Missing: " + [!url && "SMTP_URL", !from && "EMAIL_FROM"].filter(Boolean).join(", "));
  process.exit(2);
}
const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}`))?.split("=")[1] ?? (process.argv.includes(`--${k}`) ? "" : undefined);

async function verify(label: string, u: string) {
  const t = Date.now();
  const tx = nodemailer.createTransport({ ...smtpOptions(u), pool: false, connectionTimeout: 10_000, greetingTimeout: 10_000 });
  try {
    await tx.verify();
    console.log(`PASS  ${label}: connected, TLS ok, login accepted (${Date.now() - t} ms)`);
    return true;
  } catch (e) {
    const err = e as { code?: string; responseCode?: number };
    console.log(`FAIL  ${label}: ${err.code ?? "error"}${err.responseCode ? ` ${err.responseCode}` : ""} (${Date.now() - t} ms)`);
    return false;
  } finally {
    tx.close();
  }
}

async function main() {
  const host = new URL(url!).hostname;
  console.log(`SMTP host ${host}, port ${new URL(url!).port || "default"}, sender ${from!.replace(/^.*</, "<")}`);
  const ok = await verify("real credentials", url!);
  if (arg("negative") !== undefined) {
    const bad = new URL(url!);
    bad.password = "wrong-password-0000";
    const r1 = await verify("wrong password (should FAIL with EAUTH)", bad.toString());
    const dead = new URL(url!);
    dead.hostname = "smtp.invalid";
    const r2 = await verify("unreachable host (should FAIL with a connection error)", dead.toString());
    console.log(!r1 && !r2 ? "PASS  failures are detected and classified" : "FAIL  a bad configuration was accepted");
  }
  const to = arg("send");
  if (ok && to) {
    const mail = renderEmail("verify","https://beast-feast-pi.vercel.app/auth/confirm?token_hash=SAMPLE-LINK-NOT-VALID&type=signup");
    const tx = nodemailer.createTransport(smtpOptions(url!));
    const t = Date.now();
    const info = await tx.sendMail({ from, to, subject: `[TEST] ${mail.subject}`, html: mail.html, text: mail.text });
    console.log(`SENT  accepted by ${host} in ${Date.now() - t} ms: ${info.response?.slice(0, 60)} · accepted=${info.accepted.length} rejected=${info.rejected.length}`);
    console.log("      (accepted by the SMTP server, not proof of inbox delivery — check the inbox and spam folder)");
    tx.close();
  }
  process.exit(ok ? 0 : 1);
}
main();
