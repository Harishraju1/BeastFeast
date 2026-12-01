import { drainNow, getAuthDeps } from "@/lib/server/authDeps";
import { json, notConfigured } from "@/lib/server/http";

/**
 * Safety net for the email outbox (vercel.json cron). Normally the queue is worked right after each request;
 * this catches anything left behind (a retry that came due while the site was quiet).
 * Requires CRON_SECRET: Vercel's cron runner sends it as a bearer token.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) return json(401, { ok: false, error: "unauthorized" });
  const deps = getAuthDeps();
  if (!deps) return notConfigured();
  try {
    const r = await drainNow(deps, 50);
    return json(200, { ok: true, ...r, at: new Date().toISOString() });
  } catch (e) {
    console.error("email outbox cron failed:", (e as Error).message);
    return json(500, { ok: false, error: "queue run failed" });
  }
}
