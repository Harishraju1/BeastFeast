/**
 * Connection + TLS + login check against the configured SMTP server (nodemailer `verify`, sends nothing).
 * Used by the admin "Test SMTP connection" button and recorded in smtp_checks. Never returns credentials.
 */
import { classifySmtpError, smtpOptions } from "@/lib/email/providers";
import type { SmtpCheck } from "@/lib/email/queue";

export async function probeSmtp(env: NodeJS.ProcessEnv = process.env): Promise<SmtpCheck & { host: string | null; port: number | null }> {
  if (!env.SMTP_URL) return { ok: false, stage: "connection", detail: "SMTP_URL is not set", host: null, port: null };
  let opts: ReturnType<typeof smtpOptions>;
  try {
    opts = smtpOptions(env.SMTP_URL);
  } catch {
    return { ok: false, stage: "connection", detail: "SMTP_URL is not a valid smtp:// or smtps:// address", host: null, port: null };
  }
  const nm = await import("nodemailer");
  const tx = nm.createTransport({ ...opts, pool: false, connectionTimeout: 10_000, greetingTimeout: 10_000 });
  const t = Date.now();
  try {
    await tx.verify();
    return { ok: true, stage: "ok", ms: Date.now() - t, detail: `connected with TLS, login accepted`, host: opts.host, port: opts.port };
  } catch (e) {
    const c = classifySmtpError(e as never);
    const stage = c.category === "auth" ? "auth" : "connection";
    return { ok: false, stage, ms: Date.now() - t, detail: c.error.slice(0, 120), host: opts.host, port: opts.port };
  } finally {
    tx.close();
  }
}
