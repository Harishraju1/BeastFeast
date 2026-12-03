import { authConfigStatus, drainNow, getAuthDeps } from "@/lib/server/authDeps";
import { json, sameOrigin } from "@/lib/server/http";
import { probeSmtp } from "@/lib/server/smtpProbe";
import { SUPABASE_CONFIGURED, getServerSession } from "@/lib/supabase/server";
import { isStaff } from "@/lib/roles";

/**
 * Admin: GET = how sign-up email is configured (names of missing settings only, never values);
 * POST = work the email queue now; POST ?action=test = check the SMTP connection, TLS and login (sends nothing).
 * Admin role is read from the database on the server.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function requireStaff() {
  if (!SUPABASE_CONFIGURED) return false;
  const { userId, role } = await getServerSession();
  return Boolean(userId && isStaff(role));
}

export async function GET() {
  if (!(await requireStaff())) return json(403, { error: "Administrator access required." });
  return json(200, authConfigStatus());
}

export async function POST(req: Request) {
  if (!sameOrigin(req)) return json(403, { error: "Cross-site request refused." });
  if (!(await requireStaff())) return json(403, { error: "Administrator access required." });
  const deps = getAuthDeps();
  if (new URL(req.url).searchParams.get("action") === "test") {
    const r = await probeSmtp();
    await deps?.outbox.recordCheck?.({ ok: r.ok, stage: r.stage, ms: r.ms, detail: r.detail }).catch(() => {});
    return json(200, r);
  }
  if (!deps) return json(501, { error: "Sign-up email is not configured on the server.", config: authConfigStatus() });
  try {
    return json(200, await drainNow(deps, 50));
  } catch (e) {
    console.error("admin queue run failed:", (e as Error).message);
    return json(500, { error: "The queue run failed. Check the server log." });
  }
}
