/** The two emails BEAST FEAST sends: confirm a new account, and reset a password. Plain, branded, no tracking. */
export type EmailKind = "verify" | "recovery";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const COPY = {
  verify: {
    subject: "Confirm your BEAST FEAST account",
    heading: "Welcome to BEAST FEAST!",
    paras: ["Thank you for registering with ROBOTICS CLUB KKH.", "Please confirm your email address to activate your account."],
    button: "CONFIRM MY EMAIL",
    after: "After successful confirmation, you can log in and access the BEAST FEAST robotics simulator.",
    foot: "If you did not create this account, you can ignore this email.",
  },
  recovery: {
    subject: "Reset your BEAST FEAST password",
    heading: "Reset your password",
    paras: ["Someone (hopefully you) asked to reset the password for this BEAST FEAST account."],
    button: "CHOOSE A NEW PASSWORD",
    after: "After choosing a new password, you can log in as usual.",
    foot: "If you did not ask for this, you can ignore this email; your password stays the same.",
  },
} as const;

export function renderEmail(kind: EmailKind, link: string): { subject: string; html: string; text: string } {
  const c = COPY[kind];
  const text = `${c.heading}\n\n${c.paras.join("\n")}\n\n${c.button}: ${link}\n\n${c.after}\n\nThe link works once and expires in 24 hours.\n${c.foot}\n\nBEAST FEAST · ROBOTICS CLUB KKH`;
  const html = `<!doctype html><html><body style="margin:0;background:#131A16;font-family:Inter,Segoe UI,Arial,sans-serif;color:#F3EEE2">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" style="max-width:520px;background:#1C2620;border-top:4px solid #D7263D;border-radius:8px" cellpadding="0" cellspacing="0">
<tr><td style="padding:28px">
<div style="font-size:12px;letter-spacing:2px;color:#A9B8A8">BEAST FEAST · ROBOTICS CLUB KKH</div>
<h1 style="font-size:22px;margin:8px 0 16px">${esc(c.heading)}</h1>
${c.paras.map((p) => `<p style="font-size:15px;line-height:1.5;margin:0 0 12px">${esc(p)}</p>`).join("\n")}
<p style="margin:20px 0 24px"><a href="${esc(link)}" style="display:inline-block;background:#D7263D;color:#ffffff;text-decoration:none;font-weight:700;letter-spacing:1px;padding:12px 20px;border-radius:6px">${esc(c.button)}</a></p>
<p style="font-size:15px;line-height:1.5;margin:0 0 12px">${esc(c.after)}</p>
<p style="font-size:13px;line-height:1.5;color:#A9B8A8;margin:16px 0 0">The link works once and expires in 24 hours. If the button does not work, copy this address into your browser:<br><span style="word-break:break-all;color:#F3EEE2">${esc(link)}</span></p>
<p style="font-size:13px;color:#A9B8A8;margin:16px 0 0">${esc(c.foot)}</p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject: c.subject, html, text };
}
