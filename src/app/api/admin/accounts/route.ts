import { json, readJson, sameOrigin } from "@/lib/server/http";
import { getServerSession } from "@/lib/supabase/server";
import { type Role, accountAction, createAccount } from "@/lib/auth/niatAuth";
import { accountDeps, serverAuthConfigured } from "@/lib/server/supabaseAdmin";
import { campusError, normalizeCampus, normalizeNiatId, niatIdError } from "@/lib/validation";

/**
 * Administrator account management (server-side permission checks; the role is read from the database).
 *   GET   ?niat=…                       → { available }       (is this NIAT ID free?)
 *   POST  { niatId, name, campus, password, role }  → create an account (role "admin" only by the Super Admin)
 *   PATCH { userId, action, password? }  → reset_password | deactivate | activate
 * Never returns passwords, hashes or sign-in identities.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function staff(): Promise<{ id: string; role: Role } | Response> {
  if (!serverAuthConfigured()) return json(503, { message: "Account management is not available: the server key is not configured." });
  const { userId, role } = await getServerSession();
  if (!userId) return json(401, { message: "Your session has expired. Please sign in again." });
  if (role !== "admin" && role !== "super_admin") return json(403, { message: "Administrator access required." });
  return { id: userId, role };
}

export async function GET(req: Request) {
  const a = await staff();
  if (a instanceof Response) return a;
  const raw = new URL(req.url).searchParams.get("niat") ?? "";
  if (niatIdError(raw)) return json(400, { message: niatIdError(raw) });
  const owner = await accountDeps().niatOwner(normalizeNiatId(raw));
  return json(200, { available: !owner });
}

export async function POST(req: Request) {
  if (!sameOrigin(req)) return json(403, { message: "Permission denied." });
  const a = await staff();
  if (a instanceof Response) return a;
  const body = await readJson(req, 4096);
  if (!body) return json(400, { message: "Invalid request." });
  try {
    const r = await createAccount(accountDeps(), a, body, { campus: campusError, normalizeCampus });
    return r.ok ? json(201, r) : json(r.status, r);
  } catch {
    return json(503, { message: "The account could not be created right now. Please try again." });
  }
}

export async function PATCH(req: Request) {
  if (!sameOrigin(req)) return json(403, { message: "Permission denied." });
  const a = await staff();
  if (a instanceof Response) return a;
  const body = await readJson(req, 2048);
  if (!body) return json(400, { message: "Invalid request." });
  try {
    const r = await accountAction(accountDeps(), a, body);
    return r.ok ? json(200, r) : json(r.status, r);
  } catch (e) {
    return json(503, { message: e instanceof Error && /could not/.test(e.message) ? e.message : "The change could not be saved right now. Please try again." });
  }
}
