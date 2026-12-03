import { createServerClient } from "@supabase/ssr";
import { type NextRequest, NextResponse } from "next/server";

/**
 * Route protection (cloud mode). Runs before every page request:
 *  - signed-out visitors may open only the home page and the login page; everything else redirects to /login?next=…
 *  - signed-in users get their session cookies refreshed here so server code sees a valid session;
 *  - /admin additionally checks the role on the server (src/app/admin/layout.tsx), and the database enforces every
 *    privileged operation itself (RLS + admin_* functions + /api/admin/* role checks) — this is the first gate only.
 * API routes, Next.js assets and public files are not matched (see config below); each API route checks its caller.
 */
const PUBLIC_PAGES = new Set(["/", "/login"]);

export async function proxy(request: NextRequest) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return NextResponse.next(); // local mode: accounts live in the browser, checked by the page itself

  const path = request.nextUrl.pathname;
  const isPublic = PUBLIC_PAGES.has(path);
  const hasSessionCookie = request.cookies.getAll().some((c) => /^sb-.*-auth-token(\.\d+)?$/.test(c.name));
  const toLogin = () => {
    const login = request.nextUrl.clone();
    login.pathname = "/login";
    login.search = `?next=${encodeURIComponent(path + request.nextUrl.search)}`;
    return NextResponse.redirect(login);
  };
  // no session cookie at all: nothing to verify (no network call)
  if (!hasSessionCookie) return isPublic ? NextResponse.next() : toLogin();

  let response = NextResponse.next({ request });
  const supabase = createServerClient(url, key, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (list) => {
        list.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        list.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
      },
    },
  });
  // verifies the access token (refreshing it when it has expired); signed keys are checked locally, no round trip
  const { data } = await supabase.auth.getClaims();
  if (!data?.claims?.sub && !isPublic) {
    const redirect = toLogin();
    response.cookies.getAll().forEach((c) => redirect.cookies.set(c));
    return redirect;
  }
  return response;
}

export const config = {
  // every page except Next.js internals, API routes and files with an extension (images, fonts, icons, Monaco, …)
  matcher: ["/((?!api/|_next/|monaco/|.*\\.[a-zA-Z0-9]+$).*)"],
};
