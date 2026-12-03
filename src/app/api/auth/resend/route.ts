import { handleResend } from "@/lib/auth/serverAuth";
import { clientIp, drainSoon, getAuthDeps, siteUrl, timed } from "@/lib/server/authDeps";
import { json, notConfigured, readJson, sameOrigin } from "@/lib/server/http";

/** POST /api/auth/resend — a new confirmation link for an unconfirmed account (60 s cooldown, 5 per hour). */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  const deps = getAuthDeps();
  if (!deps) return notConfigured();
  return timed(deps, "resend", async () => {
    if (!sameOrigin(req)) return json(403, { status: "invalid", message: "Cross-site request refused." });
    const body = await readJson(req);
    if (!body) return json(400, { status: "invalid", message: "Invalid request." });
    try {
      const r = await handleResend(deps.admin, deps.store, body, { ip: clientIp(req), siteUrl: siteUrl() });
      if (r.http === 202) drainSoon(deps);
      return json(r.http, r.body, r.body.retryAfter);
    } catch (e) {
      console.error("resend failed:", (e as Error).message);
      return json(503, { status: "temporary_error", retryAfter: 15, message: "Please try again in a moment." }, 15);
    }
  });
}
