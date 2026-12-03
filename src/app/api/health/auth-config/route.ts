import { NextResponse } from "next/server";

/**
 * TEMPORARY diagnostic (remove after the NIAT-login rollout): which server-side Supabase settings this deployment can
 * see, as true/false only — never values. Reads them once when the module loads and again on every request, because
 * the two can differ on the hosting platform.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const kind = (v: string | undefined) => (!v ? "none" : v.startsWith("sb_secret_") ? "sb_secret" : v.startsWith("eyJ") ? "jwt" : "other");
const snapshot = () => ({
  SUPABASE_SERVICE_ROLE_KEY: kind(process.env.SUPABASE_SERVICE_ROLE_KEY),
  SUPABASE_SECRET_KEY: kind(process.env.SUPABASE_SECRET_KEY),
  SUPABASE_URL: Boolean(process.env.SUPABASE_URL),
  NEXT_PUBLIC_SUPABASE_URL: Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: Boolean(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY),
});
const AT_LOAD = snapshot();

export function GET() {
  const env = process.env as Record<string, string | undefined>;
  const dynamicRead = kind(env["SUPABASE_" + "SERVICE_ROLE_KEY"]);
  return NextResponse.json(
    { atLoad: AT_LOAD, atRequest: snapshot(), dynamicRead, vercelEnv: process.env.VERCEL_ENV ?? null },
    { headers: { "Cache-Control": "no-store" } },
  );
}
