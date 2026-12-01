/** The two emails BEAST FEAST sends: confirm a new account, and reset a password. Plain, branded, no tracking. */
export type EmailKind = "verify" | "recovery";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function renderEmail(kind: EmailKind, link: string): { subject: string; html: string; text: string } {
  const verify = kind === "verify";
  const subject = verify ? "Confirm your BEAST FEAST account" : "Reset your BEAST FEAST password";
  const lead = verify
    ? "Welcome to BEAST FEAST, the Robotics Club KKH lab. Confirm your email to finish creating your account."
    : "Someone (hopefully you) asked to reset the password for this BEAST FEAST account.";
  const button = verify ? "Confirm my email" : "Choose a new password";
  const foot = verify
    ? "If you did not sign up, ignore this email and no account will be activated."
    : "If you did not ask for this, ignore this email; your password stays the same.";
  const text = `${lead}\n\n${button}: ${link}\n\nThe link works once and expires in 24 hours.\n${foot}\n\nBEAST FEAST · Robotics Club KKH`;
  const html = `<!doctype html><html><body style="margin:0;background:#131A16;font-family:Inter,Segoe UI,Arial,sans-serif;color:#F3EEE2">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" style="max-width:520px;background:#1C2620;border-top:4px solid #D7263D;border-radius:8px" cellpadding="0" cellspacing="0">
<tr><td style="padding:28px">
<div style="font-size:12px;letter-spacing:2px;color:#A9B8A8">BEAST FEAST · ROBOTICS CLUB KKH</div>
<h1 style="font-size:22px;margin:8px 0 16px">${esc(subject)}</h1>
<p style="font-size:15px;line-height:1.5;margin:0 0 24px">${esc(lead)}</p>
<a href="${esc(link)}" style="display:inline-block;background:#D7263D;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:6px">${esc(button)}</a>
<p style="font-size:13px;line-height:1.5;color:#A9B8A8;margin:24px 0 0">The link works once and expires in 24 hours. If the button does not work, copy this address into your browser:<br><span style="word-break:break-all;color:#F3EEE2">${esc(link)}</span></p>
<p style="font-size:13px;color:#A9B8A8;margin:16px 0 0">${esc(foot)}</p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject, html, text };
}
