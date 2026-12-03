# Deployment checklist — NIAT ID login (no public sign-up, no email)

Last updated: 2026-12-03 (migration 0021; the email sign-up / SMTP sections further down are **obsolete** and kept
only for history — that code was removed).

## How sign-in works now

- Students and staff sign in with **NIAT ID + password** at `/login` — the only public entry point besides `/`.
- The browser sends both to **`POST /api/auth/login`** (server). The server maps the NIAT ID to the account's internal
  Supabase sign-in identity (`login_identity()`, service role only), Supabase Auth checks the password (bcrypt) and the
  session is set as the usual Supabase cookies. Unknown NIAT ID and wrong password get the same answer.
- Failed attempts: 10 per NIAT ID or 300 per network in 15 minutes (`login_guard`). Successful logins never count,
  so a whole campus on one Wi-Fi address is not blocked by itself.
- **Accounts are created by administrators** (Admin → User Management → Create account: NIAT ID, name, campus,
  initial password, role). Existing accounts keep their user id, password, XP, quizzes, projects and sign-in email.
  New accounts get the internal, undeliverable identity `<niat-id>@accounts.beastfeast.invalid` (RFC 2606 `.invalid`).
- **Forgotten password:** an administrator sets a new one (User Management → open the account → Reset password);
  the student is signed out everywhere. Admins can also deactivate / activate accounts. All of it is logged
  (`admin_change_log`, never the password).
- Pages other than `/` and `/login` need a session (`src/proxy.ts`); `/admin` is also role-checked on the server.

## Steps (in this order)

1. **Vercel → Project → Settings → Environment Variables (Production)** — server-only (no `NEXT_PUBLIC_`):
   `SUPABASE_SERVICE_ROLE_KEY` (Supabase → Project Settings → API Keys → service_role), or the new secret key as
   `SUPABASE_SECRET_KEY`. Without it `/api/auth/login` answers 503 and **nobody can sign in** — check this first.
   You can delete the old email variables (`SMTP_URL`, `EMAIL_FROM`, `EMAIL_PROVIDERS`, `SMTP_PER_DAY`,
   `SMTP_PER_MINUTE`, `SITE_URL`); `CRON_SECRET` is still used by the daily XP reset.
2. `npm run db:backup`, then `npm run db:push` (applies `0021_niat_login.sql`; additive, no data changed).
3. **Supabase → Authentication → Sign In / Providers:** turn **off** "Allow new users to sign up" and the Google
   provider (the database already refuses public sign-ups; this stops Supabase from even trying).
4. **Supabase → Authentication → Rate Limits:** every sign-in now reaches Supabase from Vercel's servers, so raise
   "sign-ups and sign-ins per 5 minutes per IP" well above the default (e.g. 1,000+). Better, optional: create a new
   secret key (`sb_secret_…`), enable `security_sb_forwarded_for_enabled` (Management API) and set
   `SUPABASE_FORWARD_CLIENT_IP=1` in Vercel — Supabase then limits per student IP.
5. Deploy (push to `main`), then sign in with your own NIAT ID before announcing it.
6. Admin → User Management: activate the one existing account that never confirmed its email ("Not activated").

Rollback: revert the commit (Vercel redeploys the previous version). Migration 0021 can stay — the old code ignores
it, except that public sign-up stays closed (re-allow by restoring `enforce_signup_profile()` from migration 0017).

---

# (Obsolete, for history) Workshop readiness with email sign-up — 2026-12-02

Last updated: 2026-12-02 (own SMTP server for all email; migrations 0019 + 0020).

## Where the email limit comes from

| Layer | Limit | Ours? |
| --- | --- | --- |
| **Supabase Auth built-in mailer** | **2 emails per hour, for the whole project**, only delivered to team members | Replaced by our SMTP server (step 1) |
| Supabase Auth rate limits | Emails/hour (adjustable once Custom SMTP is set), sign-ins/sign-ups per IP per 5 min, token verifications | Set by `npm run smtp:configure-supabase` |
| **Our SMTP server (Gmail, smtp.gmail.com:465)** | **Personal Gmail ≈ 500 emails per rolling 24 h** (Google Workspace: 2,000). Over it Gmail answers `550 5.4.5` and blocks sending for up to 24 h | The real ceiling. App is set to 450/day, 20/min |
| BEAST FEAST app | Per-account limits (60 s cooldown, 5 emails/h per address, 5 sign-up attempts/h per address), 10,000/h per IP backstop; one active email per address; idempotent requests | Code + migrations 0019/0020 |

Email is sent ONLY for (1) the one-time sign-up confirmation and (2) password resets. Students stay signed in
(cookie session, refreshed automatically) and never need an email to come back.

**Capacity, honestly:** one personal Gmail account can confirm about 450 students per 24 hours. 1,000 students in one
day does not fit in that account's limit, whatever the code does. With the server queue (step 2) all 1,000 can still
*create* their accounts immediately; emails beyond the daily limit wait in the queue and go out as the rolling window
frees up (each with a fresh link). To confirm 1,000 on the same day: pre-create accounts (Option A below) for part of
the class, or send from a Google Workspace account (2,000/day; a paid plan — your decision).

## Step 1: Supabase Auth sends through our SMTP server (native Custom SMTP)

Needs a Supabase personal access token: Dashboard → Account (top right) → **Access Tokens** → Generate. Put it in
`.env.local` as `SUPABASE_ACCESS_TOKEN=…` (git-ignored; never paste it into chat or the repository). Then:

```powershell
npm run smtp:check                                   # Gmail connection + TLS + login (sends nothing)
npm run smtp:configure-supabase                      # shows the current Supabase email settings (read only)
npm run smtp:configure-supabase -- --apply           # backup (no secrets) → set SMTP, branded templates, limits → verify
```

It sets: SMTP host/port/user/app password/sender name/address from `SMTP_URL` + `EMAIL_FROM`; the branded
"Confirm your BEAST FEAST account" and reset templates (keeping Supabase's own `{{ .ConfirmationURL }}`); emails per
hour = 200 (two busy hours stay under Gmail's daily limit; change with `--emails-per-hour=`); per-IP sign-in and
verification limits raised to 150 per 5 minutes for campus Wi-Fi. Email confirmation stays ON.
Same thing by hand: Supabase → Authentication → Emails → SMTP Settings (host `smtp.gmail.com`, port `465`,
username = the Gmail address, password = the 16-character app password, sender = the same Gmail address), then
Authentication → Rate Limits.

## Step 2 (for bursts): server sign-up + persistent email queue

The sign-up page calls `/api/auth/signup` first. The server creates the unconfirmed account with the Auth admin API
(Supabase sends nothing), queues the confirmation in `email_outbox`, and our queue sends it through the same SMTP server
within its per-minute and per-day limits, with retries (exponential backoff + jitter), dead-letter after 6
message-specific failures, recovery of jobs from crashed workers, and a fresh link for any job that waited over an hour.
SMTP outages, login failures and quota hits do not use up attempts. The student must still open the link. If the
settings below are missing, the page falls back to the direct Supabase sign-up (step 1).

1. `npm run db:backup`, then `npm run db:push` (applies `0020_smtp_monitoring.sql`; 0019 is already live).
2. **Vercel → Project → Settings → Environment Variables (Production)**: `SMTP_URL`, `EMAIL_FROM`,
   `EMAIL_PROVIDERS=smtp`, `SMTP_PER_DAY=450`, `SMTP_PER_MINUTE=20`, `SUPABASE_SERVICE_ROLE_KEY`, `SITE_URL`,
   `CRON_SECRET` (values: see `.env.local` / `.env.example`). Server-only — no `NEXT_PUBLIC_` prefix. Redeploy.
3. Admin → **SMTP EMAIL MONITORING** → "Test SMTP connection" should show Connection OK (TLS) and Login OK, and
   "server queue active". Do one test sign-up and watch: pending → accepted by SMTP.
4. Supabase → **Authentication → URL Configuration**: Site URL `https://beast-feast-pi.vercel.app`, redirect allow-list
   `https://beast-feast-pi.vercel.app/**`.

## Option A: pre-created accounts — no email at all

```powershell
npm run accounts:bulk -- students.csv            # dry run: checks every row
npm run accounts:bulk -- students.csv --apply    # creates confirmed accounts
```

`students.csv` columns: `name,email,niat_id,phone` (niat_id and phone optional). The script writes a credentials file
with temporary passwords **outside the repository** (`../beast-feast-backups/`). Hand it out privately, then delete
it. Uses `SUPABASE_SERVICE_ROLE_KEY` from `.env.local` on this machine only.
## Sign-in limit per network (important for a classroom)

Supabase limits **sign-ins and sign-ups per IP address**. A classroom behind one Wi-Fi router shares one public IP.
The load test (`npm run load:test -- --auth`) measures this from a single machine (see the results in
DEVELOPMENT_STATUS.md). Before the workshop:

- Supabase Dashboard → **Authentication → Rate Limits** → raise **"sign-ups and sign-ins"** (per 5 minutes per IP)
  to cover a whole room (e.g. 1,000).
- Ask students to sign in **before** the session starts (sessions persist on the device).
- The sign-in page now shows "Lots of people on this network are signing in at once…" with a countdown instead of
  a raw error.

## Optional: "Continue with Google"

1. Google Cloud Console → APIs & Services → Credentials → OAuth client (Web). Authorised redirect URI:
   `https://<your-project-ref>.supabase.co/auth/v1/callback`.
2. Supabase Dashboard → **Authentication → Providers → Google** → enable, paste the client ID and secret.
3. Vercel → Project → Settings → Environment Variables → add `NEXT_PUBLIC_AUTH_GOOGLE=1` (Production) and redeploy.
   The button stays hidden until this is set. Google users are asked for their NIAT ID and phone after signing in.

Passkeys are not offered: Supabase Auth has no passkey sign-in for this project's setup.

## Environment variables

| Variable | Where | Secret? | Notes |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | `.env.production` (committed) | No | Public by design |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | `.env.production` (committed) | No | Publishable key; RLS protects data |
| `NEXT_PUBLIC_AUTH_GOOGLE` | Vercel env (optional) | No | `1` shows the Google button |
| `SUPABASE_SERVICE_ROLE_KEY` | `.env.local` (scripts) and Vercel **server** env (Production) for `/api/auth/*` | **Yes** | Server-only code in `src/lib/server/*`; never `NEXT_PUBLIC_`, never in the repo |
| `SITE_URL`, `EMAIL_FROM`, `EMAIL_PROVIDERS=smtp`, `SMTP_PER_DAY`, `SMTP_PER_MINUTE` | Vercel env | No | Where links point, the sender, SMTP quotas |
| `SMTP_URL` | `.env.local` and Vercel env | **Yes** | SMTP server + app password; also entered into Supabase Custom SMTP by `smtp:configure-supabase` |
| `SUPABASE_ACCESS_TOKEN` | `.env.local` only | **Yes** | Only for `smtp:configure-supabase`; revoke it afterwards if you like |
| `SUPABASE_DB_URL` | `.env.local` only | **Yes** | `db:push`, `db:backup` |
| `CRON_SECRET` | Vercel env | **Yes** | Required by `/api/cron/daily-xp-reset` and `/api/cron/email-outbox` (the email cron refuses to run without it) |
| Supabase Custom SMTP password | Supabase Auth settings | **Yes** | Stored by Supabase; never returned by its API, never in code |

## Release steps

1. `npm test` · `npm run typecheck` · `npm run lint` · `npm run build`
2. `npm run secret:scan`
3. Commit and push to `main` (Vercel deploys automatically)
4. Check the live site: sign-in page, Circuit Studio → Run, Validate → FIX IT, library 18650 packs
