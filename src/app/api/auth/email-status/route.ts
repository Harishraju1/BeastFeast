import { handleStatus } from "@/lib/auth/serverAuth";
import { drainSoon, getAuthDeps, timed } from "@/lib/server/authDeps";
import { json, notConfigured } from "@/lib/server/http";

/**
 * GET /api/auth/email-status?id=<requestId> — where the confirmation email is: queued (and how many are ahead),
 * sending, sent (accepted by the email provider), retrying or failed. Polling also nudges the queue along.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request) {
  const deps = getAuthDeps();
  if (!deps) return notConfigured();
  return timed(deps, "email_status", async () => {
    try {
      const id = new URL(req.url).searchParams.get("id");
      const r = await handleStatus(deps.store, id);
      if (r.http === 200 && r.body.status === "queued") drainSoon(deps, { force: false });
      return json(r.http, r.body);
    } catch (e) {
      console.error("email status failed:", (e as Error).message);
      return json(503, { status: "unknown", message: "Status unavailable right now." });
    }
  });
}
