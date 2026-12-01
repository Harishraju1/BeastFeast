import { NextResponse } from "next/server";

export const json = (status: number, body: unknown, retryAfter?: number) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", ...(retryAfter ? { "Retry-After": String(retryAfter) } : {}) } });

/** Read a small JSON body (sign-up forms are well under 4 KB). */
export async function readJson(req: Request, maxBytes = 4096): Promise<Record<string, unknown> | null> {
  const text = await req.text();
  if (text.length > maxBytes) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Browsers send Origin on cross-site POSTs; refuse those (the routes are only for this site's own pages). */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.get("host");
  } catch {
    return false;
  }
}

export const notConfigured = () =>
  json(501, { status: "not_configured", message: "Server sign-up is not configured; the page uses the direct sign-up instead." });
