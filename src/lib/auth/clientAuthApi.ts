/**
 * Browser side of the server sign-up routes (/api/auth/*).
 * - One request id per distinct form submission, kept for 10 minutes in sessionStorage, so a double click, a
 *   retry after a timeout or a page refresh repeats the SAME request and gets the same answer (no second account,
 *   no second email). Changing any field makes a new request.
 * - A 501 answer means the server routes are not configured; callers then use the previous direct sign-up.
 */
import type { AuthApiBody, EmailStatusBody } from "./serverAuth";

export class EmailPendingError extends Error {
  constructor(message: string, readonly requestId: string | null, readonly email: string) {
    super(message);
    this.name = "EmailPendingError";
  }
}

const TIMEOUT_MS = 20_000;
const STICKY_MS = 10 * 60_000;

function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

export function stickyRequestId(kind: string, payload: unknown): string {
  const key = `bf.req.${kind}.${fnv(JSON.stringify(payload))}`;
  try {
    const raw = sessionStorage.getItem(key);
    if (raw) {
      const v = JSON.parse(raw) as { id: string; at: number };
      if (Date.now() - v.at < STICKY_MS) return v.id;
    }
    const id = crypto.randomUUID();
    sessionStorage.setItem(key, JSON.stringify({ id, at: Date.now() }));
    return id;
  } catch {
    return crypto.randomUUID();
  }
}
export function forgetRequestId(kind: string, payload: unknown) {
  try {
    sessionStorage.removeItem(`bf.req.${kind}.${fnv(JSON.stringify(payload))}`);
  } catch {
    /* ignore */
  }
}

/** null = the server routes are not configured (fall back to the direct path). */
export async function authApi(path: string, body: unknown): Promise<{ http: number; body: AuthApiBody } | null> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal, cache: "no-store" });
  } catch {
    throw new Error("Network connection failed. Check your internet connection and try again — your details are still filled in.");
  } finally {
    clearTimeout(t);
  }
  if (res.status === 501 || res.status === 404 || res.status === 405) return null;
  let json: AuthApiBody;
  try {
    json = (await res.json()) as AuthApiBody;
  } catch {
    json = { status: "temporary_error", message: "BEAST FEAST is temporarily unavailable. Please try again in a moment." };
  }
  return { http: res.status, body: json };
}

export async function fetchEmailStatus(requestId: string): Promise<EmailStatusBody | null> {
  try {
    const res = await fetch(`/api/auth/email-status?id=${encodeURIComponent(requestId)}`, { cache: "no-store" });
    if (res.status === 501) return null;
    return (await res.json()) as EmailStatusBody;
  } catch {
    return null;
  }
}
