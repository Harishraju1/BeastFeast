-- 0019 · Event capacity: server-side sign-up, a persistent email outbox, per-account limits and real metrics.
--
-- Why: at the workshop only 2–3 of ~1,000 students could register. Every sign-up asked Supabase Auth's built-in
-- mailer for a confirmation email, and that mailer allows 2 emails per hour for the whole project. Sign-ups also
-- went straight from each browser to Supabase Auth, whose per-IP limits treat a whole campus Wi-Fi as one client.
--
-- This migration is additive. It creates new tables and functions and replaces rl_hit() only to give signed-out
-- callers (one shared campus IP) a larger allowance. No existing table, row or policy is removed.
--
--  1. rl_take()           per-key limiter for the server routes (account cooldowns, supplementary IP limits)
--  2. signup_requests     idempotency for /api/auth/signup (a repeated request returns the first result)
--  3. email_outbox        persistent queue: one active email per address and kind, retries with backoff,
--                         provider quotas, accurate status. Sent by the app's own provider, not Supabase's mailer.
--  4. auth_events         sign-up / verification / reset outcomes measured by the server routes
--  5. api_rollups         request counts, errors, 429s and latency histograms (server routes + browsers)
--  6. sim_sessions        simulator heartbeats (one row per open simulator, updated about once a minute)
--  7. admin_monitoring_event_capacity()  the EVENT CAPACITY & PLATFORM HEALTH report (admins only)
--  8. retention job
--
-- Server-only functions are executable by service_role only; browser-callable ones validate and cap their input.

-- ───────────────────────────── 0. signed-out allowance for shared campus IPs ─────────────────────────────
-- 0018 gave every caller 1000 requests/hour. Signed-out callers are keyed by IP, and a campus behind one NAT
-- address is hundreds of students, so the NIAT-ID availability check could fail for everyone at once.
-- Signed-in users keep 1000/hour each; signed-out traffic per IP gets 20000/hour.
create or replace function public.rl_hit(p_bucket text, p_max int, p_window_s int) returns void
language plpgsql security definer set search_path = public as $$
declare
  c_window constant int := 3600;
  v_uid uuid := auth.uid();
  c_max int := case when v_uid is null then 20000 else 1000 end;
  v_key text := coalesce(v_uid::text, 'ip:' || coalesce(public.request_ip(), 'unknown'));
  v_win timestamptz := to_timestamp(floor(extract(epoch from now()) / c_window) * c_window);
  v_hits int;
begin
  insert into public.rate_limits as r (bucket, key, window_start, hits, limit_max) values (p_bucket, v_key, v_win, 1, c_max)
  on conflict (bucket, key, window_start) do update set hits = r.hits + 1, limit_max = c_max
  returning hits into v_hits;
  if v_hits > c_max then
    raise exception 'Too many requests — please try again later.' using errcode = 'P0429';
  end if;
end $$;
revoke execute on function public.rl_hit(text, int, int) from public, anon, authenticated;

-- ───────────────────────────── 1. per-key limiter (server routes) ─────────────────────────────
-- The caller chooses the key (a hash of the email address, the client IP, a request id), so one student's
-- limit never spends another's. Windows are fixed (aligned to p_window_s). Counts are shared by every server
-- instance because they live in the database.
create or replace function public.rl_take(p_bucket text, p_key text, p_max int, p_window_s int)
returns table(allowed boolean, hits int, retry_after_s int)
language plpgsql security definer set search_path = public as $$
declare
  v_win timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window_s) * p_window_s);
  v_hits int;
begin
  if p_max < 1 or p_window_s < 1 then raise exception 'invalid limit' using errcode = '22023'; end if;
  insert into public.rate_limits as r (bucket, key, window_start, hits, limit_max) values (p_bucket, left(p_key, 200), v_win, 1, p_max)
  on conflict (bucket, key, window_start) do update set hits = r.hits + 1, limit_max = p_max
  returning r.hits into v_hits;
  return query select v_hits <= p_max, v_hits,
    case when v_hits <= p_max then 0
         else greatest(1, ceil(extract(epoch from (v_win + make_interval(secs => p_window_s) - now())))::int) end;
end $$;
revoke execute on function public.rl_take(text, text, int, int) from public, anon, authenticated;
grant execute on function public.rl_take(text, text, int, int) to service_role;

-- ───────────────────────────── 2. sign-up idempotency ─────────────────────────────
create table if not exists public.signup_requests (
  request_id uuid primary key,
  email_hash text not null,
  status text not null default 'processing' check (status in ('processing', 'done', 'failed')),
  result jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists signup_requests_created on public.signup_requests (created_at);
alter table public.signup_requests enable row level security;
revoke all on public.signup_requests from anon, authenticated;
grant all on public.signup_requests to service_role;

-- Returns NULL when the caller owns the request now (new, or a 'processing' row older than 2 minutes whose
-- server instance died). Otherwise returns the stored row: 'processing' = another instance is on it,
-- 'done' / 'failed' = the stored result to send back unchanged.
create or replace function public.signup_begin(p_request uuid, p_email_hash text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v public.signup_requests;
begin
  insert into public.signup_requests (request_id, email_hash) values (p_request, p_email_hash)
  on conflict (request_id) do nothing;
  if found then return null; end if;
  select * into v from public.signup_requests where request_id = p_request for update;
  if v.email_hash <> p_email_hash then
    return jsonb_build_object('status', 'conflict', 'result', null); -- one request id, two addresses: refuse
  end if;
  -- a temporary failure, or an instance that died mid-request: this caller takes it over
  if v.status = 'failed' or (v.status = 'processing' and v.updated_at < now() - interval '2 minutes') then
    update public.signup_requests set status = 'processing', result = null, updated_at = now() where request_id = p_request;
    return null;
  end if;
  return jsonb_build_object('status', v.status, 'result', v.result);
end $$;
create or replace function public.signup_finish(p_request uuid, p_status text, p_result jsonb) returns void
language sql security definer set search_path = public as $$
  update public.signup_requests set status = p_status, result = p_result, updated_at = now() where request_id = p_request;
$$;
revoke execute on function public.signup_begin(uuid, text) from public, anon, authenticated;
revoke execute on function public.signup_finish(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.signup_begin(uuid, text) to service_role;
grant execute on function public.signup_finish(uuid, text, jsonb) to service_role;

-- Account state by email for the server routes (service role only; never exposed to browsers).
create or replace function public.auth_user_state(p_email text)
returns table(user_id uuid, confirmed boolean, created_at timestamptz)
language sql stable security definer set search_path = public, auth as $$
  select u.id, u.email_confirmed_at is not null, u.created_at
    from auth.users u where lower(u.email) = lower(trim(p_email)) and u.deleted_at is null
   order by u.created_at limit 1;
$$;
revoke execute on function public.auth_user_state(text) from public, anon, authenticated;
grant execute on function public.auth_user_state(text) to service_role;

-- ───────────────────────────── 3. email outbox ─────────────────────────────
create table if not exists public.email_outbox (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique,
  user_id uuid references auth.users(id) on delete cascade,
  email text not null,
  kind text not null check (kind in ('verify', 'recovery')),
  status text not null default 'queued' check (status in ('queued', 'sending', 'sent', 'failed', 'cancelled')),
  link text,                                  -- one-time link; cleared as soon as the job is sent, failed or cancelled
  attempts int not null default 0,
  max_attempts int not null default 6,
  next_attempt_at timestamptz not null default now(),
  locked_at timestamptz,
  provider text,
  provider_message_id text,
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  updated_at timestamptz not null default now()
);
-- one active email per address and kind: a second request joins the first job instead of sending again
create unique index if not exists email_outbox_one_active on public.email_outbox (lower(email), kind) where status in ('queued', 'sending');
create index if not exists email_outbox_due on public.email_outbox (next_attempt_at) where status = 'queued';
create index if not exists email_outbox_recent on public.email_outbox (lower(email), kind, created_at desc);
create index if not exists email_outbox_sent on public.email_outbox (provider, sent_at) where status = 'sent';
create index if not exists email_outbox_created on public.email_outbox (created_at);
alter table public.email_outbox enable row level security; -- no policies: server functions only
revoke all on public.email_outbox from anon, authenticated;
grant all on public.email_outbox to service_role;

-- Before a new link is generated: is this address inside its cooldown, over its hourly cap, or already waiting?
create or replace function public.email_cooldown(p_email text, p_kind text, p_cooldown_s int, p_max_per_hour int)
returns table(retry_after_s int, active_request uuid, active_status text)
language plpgsql stable security definer set search_path = public as $$
declare v_last timestamptz; v_hour int; v_req uuid; v_status text;
begin
  select o.request_id, o.status into v_req, v_status from public.email_outbox o
   where lower(o.email) = lower(trim(p_email)) and o.kind = p_kind and o.status in ('queued', 'sending') limit 1;
  select max(o.created_at), count(*) filter (where o.created_at > now() - interval '1 hour')
    into v_last, v_hour from public.email_outbox o
   where lower(o.email) = lower(trim(p_email)) and o.kind = p_kind and o.created_at > now() - interval '1 hour';
  return query select
    case
      when v_last is not null and v_last > now() - make_interval(secs => p_cooldown_s)
        then greatest(1, ceil(extract(epoch from (v_last + make_interval(secs => p_cooldown_s) - now())))::int)
      when v_hour >= p_max_per_hour
        then greatest(1, ceil(extract(epoch from ((select min(o.created_at) from public.email_outbox o
               where lower(o.email) = lower(trim(p_email)) and o.kind = p_kind and o.created_at > now() - interval '1 hour')
               + interval '1 hour' - now())))::int)
      else 0 end,
    v_req, v_status;
end $$;

-- Queue an email. Idempotent on p_request; if a job for this address and kind is still waiting, it takes the
-- newest link (the older token is no longer valid) and no second email is queued.
create or replace function public.email_enqueue(p_request uuid, p_user uuid, p_email text, p_kind text, p_link text)
returns table(request_id uuid, status text, created boolean)
language plpgsql security definer set search_path = public as $$
declare v public.email_outbox;
begin
  select * into v from public.email_outbox o where o.request_id = p_request;
  if found then return query select v.request_id, v.status, false; return; end if;
  update public.email_outbox o set link = p_link, updated_at = now()
   where lower(o.email) = lower(trim(p_email)) and o.kind = p_kind and o.status in ('queued', 'sending')
  returning * into v;
  if found then return query select v.request_id, v.status, false; return; end if;
  begin
    insert into public.email_outbox (request_id, user_id, email, kind, link) values (p_request, p_user, lower(trim(p_email)), p_kind, p_link)
    returning * into v;
    return query select v.request_id, v.status, true;
  exception when unique_violation then
    -- a concurrent request queued the same address a moment ago: join it
    update public.email_outbox o set link = p_link, updated_at = now()
     where lower(o.email) = lower(trim(p_email)) and o.kind = p_kind and o.status in ('queued', 'sending')
    returning * into v;
    return query select v.request_id, v.status, false;
  end;
end $$;

-- Claim due jobs for sending. SKIP LOCKED lets several server instances work the queue without sending twice.
-- A job left in 'sending' for 2 minutes (its instance died) is claimed again, or failed when out of attempts.
create or replace function public.email_claim(p_limit int) returns setof public.email_outbox
language plpgsql security definer set search_path = public as $$
begin
  update public.email_outbox set status = 'failed', link = null, locked_at = null, updated_at = now(),
         last_error = coalesce(last_error, 'Gave up: the sender stopped responding')
   where status = 'sending' and locked_at < now() - interval '2 minutes' and attempts >= max_attempts;
  return query
    update public.email_outbox o set status = 'sending', locked_at = now(), attempts = o.attempts + 1, updated_at = now()
     where o.id in (
       select q.id from public.email_outbox q
        where (q.status = 'queued' and q.next_attempt_at <= now())
           or (q.status = 'sending' and q.locked_at < now() - interval '2 minutes')
        order by q.next_attempt_at
        limit greatest(p_limit, 0)
        for update skip locked)
    returning o.*;
end $$;

-- Record the outcome of one send. p_retry_in_s = NULL means "do not retry" (permanent error).
create or replace function public.email_finish(p_id uuid, p_ok boolean, p_provider text, p_message_id text, p_error text, p_retry_in_s int)
returns text
language plpgsql security definer set search_path = public as $$
declare v public.email_outbox;
begin
  select * into v from public.email_outbox where id = p_id for update;
  if not found then return null; end if;
  if p_ok then
    update public.email_outbox set status = 'sent', sent_at = now(), link = null, locked_at = null, provider = p_provider,
           provider_message_id = left(p_message_id, 200), last_error = null, updated_at = now() where id = p_id;
    return 'sent';
  end if;
  if p_retry_in_s is null or v.attempts >= v.max_attempts then
    update public.email_outbox set status = 'failed', link = null, locked_at = null, provider = coalesce(p_provider, provider),
           last_error = left(p_error, 300), updated_at = now() where id = p_id;
    return 'failed';
  end if;
  update public.email_outbox set status = 'queued', locked_at = null, provider = coalesce(p_provider, provider),
         next_attempt_at = now() + make_interval(secs => greatest(p_retry_in_s, 1)), last_error = left(p_error, 300), updated_at = now()
   where id = p_id;
  return 'queued';
end $$;

-- Emails each provider accepted in the last minute and the last 24 hours (for quota checks before claiming).
create or replace function public.email_sent_counts() returns table(provider text, last_minute int, last_day int)
language sql stable security definer set search_path = public as $$
  select o.provider, count(*) filter (where o.sent_at > now() - interval '1 minute')::int, count(*)::int
    from public.email_outbox o
   where o.status = 'sent' and o.sent_at > now() - interval '24 hours'
   group by o.provider;
$$;

-- Status for one request id (the browser holds the id it was given; no address is returned).
create or replace function public.email_status(p_request uuid)
returns table(status text, attempts int, last_error text, created_at timestamptz, sent_at timestamptz, next_attempt_at timestamptz, queue_ahead int)
language sql stable security definer set search_path = public as $$
  select o.status, o.attempts,
         case when o.last_error is null then null when o.status = 'failed' then 'The email could not be delivered.' else 'Retrying shortly.' end,
         o.created_at, o.sent_at, o.next_attempt_at,
         case when o.status = 'queued'
              then (select count(*)::int from public.email_outbox q where q.status in ('queued', 'sending') and q.created_at < o.created_at)
              else 0 end
    from public.email_outbox o where o.request_id = p_request;
$$;

do $$ declare f text; begin
  foreach f in array array[
    'public.email_cooldown(text, text, int, int)', 'public.email_enqueue(uuid, uuid, text, text, text)',
    'public.email_claim(int)', 'public.email_finish(uuid, boolean, text, text, text, int)',
    'public.email_sent_counts()', 'public.email_status(uuid)'] loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

-- ───────────────────────────── 4. auth events ─────────────────────────────
create table if not exists public.auth_events (
  id bigserial primary key,
  at timestamptz not null default now(),
  kind text not null check (kind in (
    'signup_ok', 'signup_failed', 'signup_duplicate', 'signup_rate_limited',
    'resend_ok', 'resend_rate_limited', 'reset_ok', 'reset_rate_limited',
    'verify_ok', 'verify_failed')),
  detail text
);
create index if not exists auth_events_at on public.auth_events (at);
create index if not exists auth_events_kind_at on public.auth_events (kind, at);
alter table public.auth_events enable row level security;
revoke all on public.auth_events from anon, authenticated;
grant all on public.auth_events to service_role;

-- verification happens in the browser (the one-time link is redeemed there), so it reports its own outcome
create or replace function public.record_verify_event(p_ok boolean, p_detail text default null) returns void
language plpgsql security definer set search_path = public as $$
declare v_ok boolean;
begin
  select allowed into v_ok from public.rl_take('verify_event', coalesce(auth.uid()::text, 'ip:' || coalesce(public.request_ip(), 'unknown')), 2000, 3600);
  if not v_ok then return; end if; -- monitoring only: never fail the caller
  insert into public.auth_events (kind, detail) values (case when p_ok then 'verify_ok' else 'verify_failed' end, left(p_detail, 120));
end $$;
revoke execute on function public.record_verify_event(boolean, text) from public;
grant execute on function public.record_verify_event(boolean, text) to anon, authenticated;

-- ───────────────────────────── 5. API rollups ─────────────────────────────
-- One row = one server request, or one browser's requests of one kind over a few minutes.
-- hist = request counts per latency bucket: <50, <100, <200, <400, <800, <1600, <3200, >=3200 ms.
create table if not exists public.api_rollups (
  id bigserial primary key,
  at timestamptz not null default now(),
  source text not null check (source in ('server', 'browser')),
  route text not null,
  requests int not null check (requests >= 0),
  errors int not null default 0 check (errors >= 0),
  n429 int not null default 0 check (n429 >= 0),
  total_ms bigint not null default 0,
  max_ms int not null default 0,
  hist int[] not null default '{0,0,0,0,0,0,0,0}'
);
create index if not exists api_rollups_at on public.api_rollups (at);
alter table public.api_rollups enable row level security;
revoke all on public.api_rollups from anon, authenticated;
grant all on public.api_rollups to service_role;

create or replace function public.record_client_rollup(p_rows jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare v_ok boolean; r jsonb; v_hist int[]; n int := 0;
  c_routes constant text[] := array['auth_login', 'auth_signup', 'auth_refresh', 'auth_other', 'rest_read', 'rest_write', 'project_save', 'rpc', 'storage', 'app_api'];
begin
  if jsonb_typeof(p_rows) <> 'array' then return; end if;
  -- signed in: per user; signed out: per IP with a campus-sized allowance. Over the limit = dropped silently.
  select allowed into v_ok from public.rl_take('client_rollup',
    coalesce(auth.uid()::text, 'ip:' || coalesce(public.request_ip(), 'unknown')),
    case when auth.uid() is null then 5000 else 60 end, 3600);
  if not v_ok then return; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    n := n + 1;
    exit when n > 12;
    continue when not (r->>'route' = any(c_routes));
    v_hist := array(select least(greatest(coalesce((x)::int, 0), 0), 100000) from jsonb_array_elements_text(coalesce(r->'hist', '[]'::jsonb)) x);
    if coalesce(array_length(v_hist, 1), 0) <> 8 then v_hist := '{0,0,0,0,0,0,0,0}'; end if;
    insert into public.api_rollups (source, route, requests, errors, n429, total_ms, max_ms, hist) values (
      'browser', r->>'route',
      least(greatest(coalesce((r->>'requests')::int, 0), 0), 100000),
      least(greatest(coalesce((r->>'errors')::int, 0), 0), 100000),
      least(greatest(coalesce((r->>'n429')::int, 0), 0), 100000),
      least(greatest(coalesce((r->>'total_ms')::bigint, 0), 0), 1000000000),
      least(greatest(coalesce((r->>'max_ms')::int, 0), 0), 600000),
      v_hist);
  end loop;
exception when invalid_text_representation or numeric_value_out_of_range then
  return; -- malformed report: monitoring only, ignore
end $$;
revoke execute on function public.record_client_rollup(jsonb) from public;
grant execute on function public.record_client_rollup(jsonb) to anon, authenticated;

-- ───────────────────────────── 6. simulator sessions ─────────────────────────────
create table if not exists public.sim_sessions (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  mode text,
  started_at timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  ended boolean not null default false,
  fps_avg numeric,
  fps_min numeric,
  errors int not null default 0,
  heap_mb numeric
);
create index if not exists sim_sessions_last_seen on public.sim_sessions (last_seen);
alter table public.sim_sessions enable row level security;
revoke all on public.sim_sessions from anon, authenticated;
grant all on public.sim_sessions to service_role;

create or replace function public.sim_heartbeat(p_id uuid, p_mode text, p_fps_avg numeric, p_fps_min numeric, p_errors int, p_heap_mb numeric, p_ended boolean default false)
returns void
language plpgsql security definer set search_path = public as $$
declare v_uid uuid := auth.uid(); v_ok boolean;
begin
  if v_uid is null then return; end if;
  select allowed into v_ok from public.rl_take('sim_heartbeat', v_uid::text, 240, 3600);
  if not v_ok then return; end if;
  insert into public.sim_sessions as s (id, user_id, mode, fps_avg, fps_min, errors, heap_mb, ended)
  values (p_id, v_uid, left(p_mode, 30), least(greatest(p_fps_avg, 0), 1000), least(greatest(p_fps_min, 0), 1000),
          least(greatest(coalesce(p_errors, 0), 0), 100000), least(greatest(p_heap_mb, 0), 100000), coalesce(p_ended, false))
  on conflict (id) do update set last_seen = now(), mode = excluded.mode, fps_avg = excluded.fps_avg, fps_min = excluded.fps_min,
     errors = excluded.errors, heap_mb = excluded.heap_mb, ended = excluded.ended
   where s.user_id = v_uid;
end $$;
revoke execute on function public.sim_heartbeat(uuid, text, numeric, numeric, int, numeric, boolean) from public, anon;
grant execute on function public.sim_heartbeat(uuid, text, numeric, numeric, int, numeric, boolean) to authenticated;

-- ───────────────────────────── 7. EVENT CAPACITY & PLATFORM HEALTH ─────────────────────────────
-- Percentiles from summed histograms: the upper edge of the bucket that holds the requested rank.
create or replace function public.hist_percentile(p_hist bigint[], p_q numeric) returns int
language plpgsql immutable as $$
declare edges int[] := array[50, 100, 200, 400, 800, 1600, 3200, 6400]; total bigint := 0; acc bigint := 0; i int;
begin
  for i in 1..8 loop total := total + coalesce(p_hist[i], 0); end loop;
  if total = 0 then return null; end if;
  for i in 1..8 loop
    acc := acc + coalesce(p_hist[i], 0);
    if acc >= ceil(total * p_q) then return edges[i]; end if;
  end loop;
  return edges[8];
end $$;

create or replace function public.admin_monitoring_event_capacity(p_hours int default 24) returns jsonb
language plpgsql security definer set search_path = public, auth, extensions as $$
declare
  v_from timestamptz;
  v jsonb;
  t0 timestamptz := clock_timestamp();
begin
  perform public.admin_monitoring_guard(false);
  v_from := now() - make_interval(hours => least(greatest(coalesce(p_hours, 24), 1), 24 * 30));
  with api as (
    select source, route, sum(requests) req, sum(errors) err, sum(n429) n429, sum(total_ms) ms, max(max_ms) mx,
           array[sum(hist[1]), sum(hist[2]), sum(hist[3]), sum(hist[4]), sum(hist[5]), sum(hist[6]), sum(hist[7]), sum(hist[8])]::bigint[] h
      from public.api_rollups where at >= v_from group by source, route
  ), api_all as (
    select sum(req) req, sum(err) err, sum(n429) n429, sum(ms) ms,
           array[sum(h[1]), sum(h[2]), sum(h[3]), sum(h[4]), sum(h[5]), sum(h[6]), sum(h[7]), sum(h[8])]::bigint[] h from api
  )
  select jsonb_build_object(
    'from', v_from, 'to', now(), 'hours', extract(epoch from now() - v_from) / 3600,
    'students', jsonb_build_object(
      'registered', (select count(*) from public.profiles where role = 'student'),
      'accounts_total', (select count(*) from auth.users where deleted_at is null),
      'registered_in_window', (select count(*) from auth.users where created_at >= v_from),
      'confirmed_in_window', (select count(*) from auth.users where created_at >= v_from and email_confirmed_at is not null),
      'pending_verification', (select count(*) from auth.users where email_confirmed_at is null and deleted_at is null),
      'signed_in_in_window', (select count(*) from auth.users where last_sign_in_at >= v_from)),
    'auth_events', (select coalesce(jsonb_object_agg(kind, n), '{}') from (select kind, count(*) n from public.auth_events where at >= v_from group by kind) x),
    'logins', (select jsonb_build_object(
        'ok', coalesce(sum(requests - errors), 0), 'failed', coalesce(sum(errors - n429), 0), 'rate_limited', coalesce(sum(n429), 0),
        'reports', count(*))
        from public.api_rollups where at >= v_from and route = 'auth_login'),
    'signups_direct', (select jsonb_build_object('ok', coalesce(sum(requests - errors), 0), 'failed', coalesce(sum(errors), 0), 'rate_limited', coalesce(sum(n429), 0))
        from public.api_rollups where at >= v_from and route = 'auth_signup'),
    'email', jsonb_build_object(
      'by_status', (select coalesce(jsonb_object_agg(status, n), '{}') from (select status, count(*) n from public.email_outbox where created_at >= v_from group by status) x),
      'backlog', (select count(*) from public.email_outbox where status in ('queued', 'sending')),
      'oldest_waiting_s', (select extract(epoch from now() - min(created_at)) from public.email_outbox where status in ('queued', 'sending')),
      'delay_p50_s', (select percentile_cont(0.5) within group (order by extract(epoch from sent_at - created_at)) from public.email_outbox where status = 'sent' and sent_at >= v_from),
      'delay_p95_s', (select percentile_cont(0.95) within group (order by extract(epoch from sent_at - created_at)) from public.email_outbox where status = 'sent' and sent_at >= v_from),
      'by_provider_24h', (select coalesce(jsonb_object_agg(coalesce(provider, 'unknown'), n), '{}') from (select provider, count(*) n from public.email_outbox where status = 'sent' and sent_at > now() - interval '24 hours' group by provider) x),
      'recent_errors', (select coalesce(jsonb_agg(e order by e->>'at' desc), '[]') from (
          select jsonb_build_object('at', updated_at, 'kind', kind, 'status', status, 'attempts', attempts, 'provider', provider, 'error', last_error) e
            from public.email_outbox where last_error is not null and updated_at >= v_from order by updated_at desc limit 10) x),
      'supabase_mailer_sent', (select count(*) from auth.users where confirmation_sent_at >= v_from) + (select count(*) from auth.users where recovery_sent_at >= v_from)),
    'api', jsonb_build_object(
      'requests', (select coalesce(req, 0) from api_all), 'errors', (select coalesce(err, 0) from api_all), 'http_429', (select coalesce(n429, 0) from api_all),
      'avg_ms', (select case when coalesce(req, 0) = 0 then null else round(ms::numeric / req) end from api_all),
      'p50_ms', (select public.hist_percentile(h, 0.5) from api_all), 'p95_ms', (select public.hist_percentile(h, 0.95) from api_all),
      'p99_ms', (select public.hist_percentile(h, 0.99) from api_all),
      'routes', (select coalesce(jsonb_agg(jsonb_build_object('source', source, 'route', route, 'requests', req, 'errors', err, 'http_429', n429,
                   'avg_ms', case when req = 0 then null else round(ms::numeric / req) end, 'max_ms', mx,
                   'p50_ms', public.hist_percentile(h, 0.5), 'p95_ms', public.hist_percentile(h, 0.95), 'p99_ms', public.hist_percentile(h, 0.99)) order by req desc), '[]') from api),
      'browser_reports', (select count(*) from public.api_rollups where at >= v_from and source = 'browser')),
    'rate_limits', jsonb_build_object(
      'db_limited_windows', (select count(*) from public.rate_limits where window_start >= v_from and limit_max is not null and hits > limit_max),
      'db_rejected_requests', (select coalesce(sum(hits - limit_max), 0) from public.rate_limits where window_start >= v_from and limit_max is not null and hits > limit_max),
      'by_bucket', (select coalesce(jsonb_object_agg(bucket, n), '{}') from (select bucket, sum(hits - limit_max) n from public.rate_limits
                     where window_start >= v_from and limit_max is not null and hits > limit_max group by bucket) x)),
    'simulator', jsonb_build_object(
      'active_now', (select count(*) from public.sim_sessions where last_seen > now() - interval '3 minutes' and not ended),
      'sessions_in_window', (select count(*) from public.sim_sessions where started_at >= v_from),
      'students_in_window', (select count(distinct user_id) from public.sim_sessions where last_seen >= v_from),
      'errors_in_window', (select coalesce(sum(errors), 0) from public.sim_sessions where last_seen >= v_from),
      'fps_avg', (select round(avg(fps_avg), 1) from public.sim_sessions where last_seen >= v_from and fps_avg > 0),
      'fps_p10', (select round(percentile_cont(0.1) within group (order by fps_avg)::numeric, 1) from public.sim_sessions where last_seen >= v_from and fps_avg > 0),
      'heap_mb_avg', (select round(avg(heap_mb), 0) from public.sim_sessions where last_seen >= v_from and heap_mb > 0)),
    'projects', jsonb_build_object(
      'saves_reported', (select coalesce(sum(requests), 0) from public.api_rollups where at >= v_from and route = 'project_save'),
      'save_errors', (select coalesce(sum(errors), 0) from public.api_rollups where at >= v_from and route = 'project_save'),
      'projects_updated', (select count(*) from public.projects where updated_at >= v_from)),
    'database', jsonb_build_object(
      'connections', (select count(*) from pg_stat_activity where datname = current_database()),
      'active_connections', (select count(*) from pg_stat_activity where datname = current_database() and state = 'active'),
      'max_connections', current_setting('max_connections')::int,
      'longest_active_query_s', (select coalesce(max(extract(epoch from now() - query_start)), 0) from pg_stat_activity where datname = current_database() and state = 'active' and pid <> pg_backend_pid()),
      'cache_hit_ratio', (select case when blks_hit + blks_read = 0 then null else round(blks_hit::numeric / (blks_hit + blks_read), 4) end from pg_stat_database where datname = current_database()),
      'deadlocks', (select deadlocks from pg_stat_database where datname = current_database()),
      'db_size_bytes', pg_database_size(current_database()))
  ) into v;
  return v || jsonb_build_object('report_ms', round(extract(epoch from clock_timestamp() - t0) * 1000));
end $$;
revoke execute on function public.admin_monitoring_event_capacity(int) from public, anon;
grant execute on function public.admin_monitoring_event_capacity(int) to authenticated;

-- ───────────────────────────── 8. retention ─────────────────────────────
create or replace function public.event_capacity_cleanup() returns void
language sql security definer set search_path = public as $$
  delete from public.api_rollups where at < now() - interval '30 days';
  delete from public.auth_events where at < now() - interval '90 days';
  delete from public.sim_sessions where last_seen < now() - interval '30 days';
  delete from public.signup_requests where created_at < now() - interval '2 days';
  -- a link older than a day has expired: cancel what was never sent
  update public.email_outbox set status = 'cancelled', link = null, updated_at = now(), last_error = coalesce(last_error, 'Expired before it could be sent')
   where status = 'queued' and created_at < now() - interval '24 hours';
  delete from public.email_outbox where created_at < now() - interval '90 days';
$$;
revoke execute on function public.event_capacity_cleanup() from public, anon, authenticated;

do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'beast-event-capacity-cleanup';
    perform cron.schedule('beast-event-capacity-cleanup', '30 18 * * *', $cmd$select public.event_capacity_cleanup()$cmd$);
  end if;
exception when others then raise notice 'cleanup job not scheduled: %', sqlerrm;
end $$;
