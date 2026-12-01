# Deployment checklist — workshop readiness (≈1,000 students)

Last updated: 2026-12-02 (server sign-up + email queue, migration 0019).

## Where the "2 emails per hour" limit comes from

| Layer | Limit | Ours? |
| --- | --- | --- |
| **Supabase Auth built-in mailer** | **2 emails per hour, for the whole project**, and only delivered to the project's team members | **This is the limit.** Only the dashboard can change it. |
| Supabase Auth rate limits | Configurable per project: emails/hour (only above 2 once a custom SMTP is set), sign-ins and sign-ups per IP per 5 min, token refreshes, OTP verifications | Dashboard setting |
| SMTP provider | Whatever the plan allows per day | Chosen by you |
| BEAST FEAST app (2026-12-02) | Server sign-up: per-account cooldown 60 s and 5 emails/hour per address, 5 sign-up attempts/hour per address, 10,000/hour per IP as a backstop only; one active email per address; idempotent requests | Code + migration 0019 |
| Email provider (new path) | The app sends through your own provider, within each provider’s daily quota (Brevo free 300/day, Gmail SMTP ≈500/day, Resend free 100/day) | Vercel env vars |
| Vercel serverless / database | No email involvement | — |

Email is sent ONLY for (1) the one-time sign-up confirmation and (2) password resets. Students stay signed in
(cookie session, refreshed automatically) and never need an email to come back.

## Option A (recommended for the workshop): pre-created accounts — no email at all

```powershell
npm run accounts:bulk -- students.csv            # dry run: checks every row
npm run accounts:bulk -- students.csv --apply    # creates confirmed accounts
```

`students.csv` columns: `name,email,niat_id,phone` (niat_id and phone optional). The script writes a credentials file
with temporary passwords **outside the repository** (`../beast-feast-backups/`). Hand it out privately, then delete
it. Uses `SUPABASE_SERVICE_ROLE_KEY` from `.env.local` on this machine only. Verified 2026-11-27: the accounts it
creates can sign in immediately, and the profile trigger runs.

## Option B (new, recommended for self-registration): server sign-up + email queue

Since 2026-12-02 the sign-up page calls `/api/auth/signup` first. The server creates the unconfirmed account with the
Auth admin API (Supabase sends nothing), queues the confirmation email in `email_outbox`, and sends it through YOUR
provider with retries, backoff and per-provider quotas. The student must still open the link: nothing is marked
confirmed without it. If the server settings below are missing, the page silently falls back to the old direct
sign-up (Supabase mailer, 2 emails/hour).

1. **Apply migration 0019** (additive; a backup was taken 2026-12-01 in `../beast-feast-backups/2026-12-01T18-31-30-152Z`):
   `npm run db:backup` then `npm run db:push` (only `0019_event_capacity.sql` is pending; dry run confirmed).
2. **Pick providers** and create API keys / an SMTP app password. Free plans per day: Brevo 300, Gmail SMTP about 500,
   Resend 100. Listing several (`EMAIL_PROVIDERS=brevo,smtp,resend`) adds them up (≈900/day free); the queue moves to
   the next provider when one is used up and keeps the rest queued until quota frees up. **1,000 sign-ups in one day
   need either ≈1,000/day of combined quota or a paid plan** (e.g. Brevo Starter, Resend Pro, Amazon SES).
   Verify the sender address/domain with each provider (SPF/DKIM), or emails land in spam.
3. **Vercel → Project → Settings → Environment Variables (Production)**: `SUPABASE_SERVICE_ROLE_KEY`, `SITE_URL`,
   `EMAIL_FROM`, `EMAIL_PROVIDERS` and each provider’s key/limits (see `.env.example`), plus `CRON_SECRET`.
   These are server-only (no `NEXT_PUBLIC_` prefix); the secret key is used only by `src/lib/server/*`.
   Redeploy afterwards.
4. Admin → **EVENT CAPACITY & PLATFORM HEALTH** shows “Mode: server queue”, each provider’s limits and any missing
   setting by name. Do one test sign-up with a non-team address and watch the email go queued → sent.
5. Supabase → **Authentication → URL Configuration**: Site URL `https://beast-feast-pi.vercel.app`, redirect allow-list
   `https://beast-feast-pi.vercel.app/**`. Links now land on `/auth/confirm`, which redeems them only when the
   student presses the button (mail scanners that pre-open links cannot use them up).

### Option C (old): Supabase custom SMTP

Still works and needs no code: Supabase → Authentication → Emails → SMTP Settings, then Rate Limits → emails/hour.
It does not give queueing, retries, per-account cooldowns or delivery status.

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
| `SITE_URL`, `EMAIL_FROM`, `EMAIL_PROVIDERS`, `*_PER_DAY`, `*_PER_MINUTE` | Vercel env | No | Where links point, the sender, provider order and quotas |
| `BREVO_API_KEY`, `SMTP_URL`, `RESEND_API_KEY` | Vercel env | **Yes** | Email provider credentials |
| `SUPABASE_DB_URL` | `.env.local` only | **Yes** | `db:push`, `db:backup` |
| `CRON_SECRET` | Vercel env | **Yes** | Required by `/api/cron/daily-xp-reset` and `/api/cron/email-outbox` (the email cron refuses to run without it) |
| Supabase custom SMTP (Option C only) | Supabase dashboard only | **Yes** | Never in code |

## Release steps

1. `npm test` · `npm run typecheck` · `npm run lint` · `npm run build`
2. `npm run secret:scan`
3. Commit and push to `main` (Vercel deploys automatically)
4. Check the live site: sign-in page, Circuit Studio → Run, Validate → FIX IT, library 18650 packs
