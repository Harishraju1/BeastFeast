import { json, readJson, sameOrigin } from "@/lib/server/http";
import { loginWithNiat } from "@/lib/auth/niatAuth";
import { clientIp, loginDeps, serverAuthConfigured } from "@/lib/server/supabaseAdmin";

/**
 * POST /api/auth/login  { niatId, password }
 * NIAT ID + password sign-in. On success the Supabase session is set as cookies on this response (the same cookies a
 * browser sign-in would set). Unknown NIAT IDs and wrong passwords get the same answer. Failed attempts are limited per
 * NIAT ID (10 / 15 min) and per network (300 / 15 min); successful logins are never counted against anyone.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  if (!sameOrigin(req)) return json(403, { message: "Permission denied." });
  if (!serverAuthConfigured()) return json(503, { message: "Sign-in is not available right now. Please contact the administrator." });
  const body = await readJson(req, 2048);
  if (!body) return json(400, { message: "Enter your NIAT ID and password." });
  const ip = clientIp(req);
  try {
    const r = await loginWithNiat(loginDeps(ip), { niatId: body.niatId, password: body.password, ip });
    if (r.ok) return json(200, { ok: true });
    return json(r.status, { message: r.message, field: r.field }, r.retryAfter);
  } catch {
    return json(503, { message: "Sign-in is temporarily unavailable. Please try again in a moment." });
  }
}
