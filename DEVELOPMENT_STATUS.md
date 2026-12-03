# DEVELOPMENT STATUS — BEAST FEAST

Last updated: 2026-12-03 (student sign-up without email, migration 0022)

## Completed modules

> **2026-12-03 (later), students sign up again — without email** — migration 0022, `/api/auth/register`:
> - The sign-up form is back with every field it had except email: Full name, Mobile number (+91), NIAT Student ID
>   (live "already registered" check), Campus / College Name, Password, Confirm password, Profile picture (optional).
>   Heading, wording and layout as before; "New here? Create an account" / "Already have an account? Sign in".
> - The server validates every field, refuses a registered NIAT ID ("This NIAT ID is already registered. Please log in
>   instead."; the unique index decides between simultaneous requests), limits sign-ups to 2,000 per network per hour,
>   creates the account through the Auth admin API (`app_metadata.self_registered`), confirmed at creation — no email is
>   sent — and signs the student in. New accounts get a random internal identity `<uuid>@accounts.beastfeast.invalid`
>   (not derived from the NIAT ID). Login everywhere: NIAT ID + password; the database is the only source of truth.
> - Admin-created accounts, password resets, deactivate/activate stay as before.
> - Tests: sign-up rules (fields, duplicates, simultaneous requests, mismatch, rate limit) and 0022 in PostgreSQL;
>   1,402 passing. Local-mode browser check: sign-up → signed in → sign out → NIAT login, duplicate refused.

> **2026-12-03, NIAT ID + password login; public sign-up and all email removed** — details: DEPLOYMENT_CHECKLIST.md:
> - `/login` asks only for NIAT ID + password (show/hide, loading, clear errors). `POST /api/auth/login` maps the ID to
>   the account's internal Supabase identity (service role, server only) and Supabase Auth checks the password.
>   Same answer for unknown ID and wrong password; 10 failures per ID / 300 per network per 15 min.
> - Removed: sign-up page and API, email confirmation, resend, email password reset, `/reset-password`, `/auth/confirm`,
>   Google button, SMTP queue and cron, SMTP monitoring, nodemailer. Tables from 0019/0020 are left in place (unused).
> - Admin → User Management: **Create account** (live "ID is free" check; 409 "This NIAT ID is already registered.
>   Please contact the administrator."), **Reset password** (signs the student out everywhere), **Deactivate /
>   Activate**; Admin Management finds people by NIAT ID. Server-side role checks; audit log without passwords.
> - NIAT IDs: the database already had `UNIQUE (niat_id)`; 0021 validates the format for all existing rows and adds a
>   unique index on `upper(btrim(niat_id))`. Audit before the change: 27 accounts, 27 IDs, 0 duplicates, 0 without ID.
>   **Format kept** as `^N[0-9]{2}H([0-9]{3}|[0-9]{2}[A-Z])[0-9]{4}# DEVELOPMENT STATUS — BEAST FEAST

Last updated: 2026-12-03 (NIAT ID login, no public sign-up or email, migration 0021)

: it accepts `N24H0100001` (the requested
>   `^N\d{2}H01\d{5}# DEVELOPMENT STATUS — BEAST FEAST

Last updated: 2026-12-03 (NIAT ID login, no public sign-up or email, migration 0021)

 shape) and every existing ID. All 27 existing IDs have a letter (e.g. N24H01A0001), so the
>   digits-only pattern alone would lock every user out.
> - Public sign-up is also refused by the database (deferred trigger: only admin- or owner-script-created accounts).
> - Route protection: `src/proxy.ts` lets signed-out visitors open only `/` and `/login`.
> - Tests: `tests/auth/niat-auth.test.ts` (login, lockout, campus network, creation incl. concurrent duplicates,
>   reset, deactivate, permissions) and `tests/db/niat-login-sql.test.ts` (0021 in real PostgreSQL); 1,389 passing.
> - **Deployed 2026-12-03 13:50 IST** (commit 2fcc245; migration 0021 applied after a backup). Live checks (`scripts/login-smoke.ts`):
>   NIAT sign-in sets the session, wrong password and unknown ID both 401, malformed ID 400, public sign-up refused; signed-out
>   visitors are redirected to /login from every page except / and /login. Three earlier attempts were rolled back because the
>   Vercel project had no environment variables; `SUPABASE_SERVICE_ROLE_KEY` (an sb_secret key) is now set for Production.
