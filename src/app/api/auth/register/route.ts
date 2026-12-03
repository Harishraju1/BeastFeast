import { json, readJson, sameOrigin } from "@/lib/server/http";
import { registerStudent } from "@/lib/auth/niatAuth";
import { clientIp, registerDeps, serverAuthConfigured } from "@/lib/server/supabaseAdmin";
import { campusError, mobileError, normalizeCampus, toE164India } from "@/lib/validation";

/**
 * POST /api/auth/register  { name, phone, niatId, campus, password, confirm }
 * Students create their own account — no email. Validated on the server, NIAT ID must be free (unique index decides
 * between simultaneous requests), account usable immediately; on success the session cookies are set on this response.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  if (!sameOrigin(req)) return json(403, { message: "Permission denied." });
  if (!serverAuthConfigured()) return json(503, { message: "Sign-up is not available right now. Please contact the administrator." });
  const body = await readJson(req, 4096);
  if (!body) return json(400, { message: "Fill in the sign-up form." });
  const ip = clientIp(req);
  try {
    const r = await registerStudent(registerDeps(ip), body, ip, { campus: campusError, normalizeCampus, mobile: mobileError, toE164: toE164India });
    if (r.ok) return json(201, { ok: true, signedIn: r.signedIn });
    return json(r.status, { message: r.message, field: r.field }, r.retryAfter);
  } catch {
    return json(503, { message: "Sign-up is temporarily unavailable. Please try again in a moment." });
  }
}
