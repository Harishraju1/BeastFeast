-- 0020 · SMTP delivery details and the SMTP EMAIL MONITORING admin report.
--
--  1. email_outbox records what the SMTP server said: reply time, reply text ("250 2.0.0 OK …"), the failure
--     category (connection / auth / quota / rejected / temporary) and when the last attempt was made.
--     "sent" means ACCEPTED BY THE SMTP SERVER. SMTP gives no inbox-delivery receipt, so nothing here claims one.
--  2. email_finish: failures that are not the message's fault (SMTP down, bad login, daily quota) do not use up
--     the job's attempts, so a configuration problem cannot push hundreds of students into the dead-letter state;
--     "skipped" cancels a job whose student no longer needs it (already confirmed).
--  3. smtp_checks: results of connection/login probes (admin button, queue runs), for the health tiles.
--  4. admin_smtp_monitoring(hours): staff-only report. Never returns links, tokens, passwords or full addresses.
--  5. Queued jobs are cancelled after 48 h instead of 24 h: the worker now makes a fresh link when it sends an
--     older job, so a student who waited for the daily quota still gets a link that works.

alter table public.email_outbox
  add column if not exists smtp_ms int,
  add column if not exists smtp_response text,
  add column if not exists fail_category text,
  add column if not exists last_attempt_at timestamptz;

drop function if exists public.email_finish(uuid, boolean, text, text, text, int);
create or replace function public.email_finish(
  p_id uuid, p_ok boolean, p_provider text, p_message_id text, p_error text, p_retry_in_s int,
  p_ms int default null, p_response text default null, p_category text default null)
returns text
language plpgsql security definer set search_path = public as $$
declare v public.email_outbox;
begin
  select * into v from public.email_outbox where id = p_id for update;
  if not found then return null; end if;
  if p_ok then
    update public.email_outbox set status = 'sent', sent_at = now(), link = null, locked_at = null, provider = p_provider,
           provider_message_id = left(p_message_id, 200), last_error = null, fail_category = null,
           smtp_ms = p_ms, smtp_response = left(p_response, 120), last_attempt_at = now(), updated_at = now()
     where id = p_id;
    return 'sent';
  end if;
  if p_category = 'skipped' then
    update public.email_outbox set status = 'cancelled', link = null, locked_at = null, last_error = left(p_error, 300),
           fail_category = 'skipped', last_attempt_at = now(), updated_at = now() where id = p_id;
    return 'cancelled';
  end if;
  if p_retry_in_s is null or (v.attempts >= v.max_attempts and coalesce(p_category, '') not in ('connection', 'auth', 'quota')) then
    update public.email_outbox set status = 'failed', link = null, locked_at = null, provider = coalesce(p_provider, provider),
           last_error = left(p_error, 300), fail_category = p_category, smtp_ms = coalesce(p_ms, smtp_ms),
           last_attempt_at = now(), updated_at = now() where id = p_id;
    return 'failed';
  end if;
  update public.email_outbox set status = 'queued', locked_at = null, provider = coalesce(p_provider, provider),
         -- the SMTP server was unavailable / refused our login / out of quota: not this email's fault
         attempts = case when p_category in ('connection', 'auth', 'quota') then greatest(attempts - 1, 0) else attempts end,
         next_attempt_at = now() + make_interval(secs => greatest(p_retry_in_s, 1)), last_error = left(p_error, 300),
         fail_category = p_category, smtp_ms = coalesce(p_ms, smtp_ms), last_attempt_at = now(), updated_at = now()
   where id = p_id;
  return 'queued';
end $$;
revoke execute on function public.email_finish(uuid, boolean, text, text, text, int, int, text, text) from public, anon, authenticated;
grant execute on function public.email_finish(uuid, boolean, text, text, text, int, int, text, text) to service_role;

-- ───────────────────────────── SMTP probes ─────────────────────────────
create table if not exists public.smtp_checks (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  ok boolean not null,
  stage text not null check (stage in ('connection', 'auth', 'ok')),
  ms int,
  detail text            -- short reply / error code, never credentials
);
create index if not exists smtp_checks_at on public.smtp_checks (at desc);
alter table public.smtp_checks enable row level security; -- no policies: server functions only
revoke all on public.smtp_checks from anon, authenticated;
grant all on public.smtp_checks to service_role;

-- ───────────────────────────── report ─────────────────────────────
create or replace function public.admin_smtp_monitoring(p_hours int default 24) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_from timestamptz; v jsonb;
begin
  perform public.admin_monitoring_guard(false);
  v_from := now() - make_interval(hours => least(greatest(coalesce(p_hours, 24), 1), 24 * 30));
  select jsonb_build_object(
    'from', v_from, 'to', now(),
    'last_check', (select jsonb_build_object('at', at, 'ok', ok, 'stage', stage, 'ms', ms, 'detail', detail) from public.smtp_checks order by at desc limit 1),
    'last_connection_ok', (select max(at) from public.smtp_checks where stage <> 'connection'),
    'last_auth_ok', (select max(at) from public.smtp_checks where ok),
    'accepted', (select count(*) from public.email_outbox where status = 'sent' and sent_at >= v_from),
    'accepted_24h', (select count(*) from public.email_outbox where status = 'sent' and sent_at > now() - interval '24 hours'),
    'accepted_1h', (select count(*) from public.email_outbox where status = 'sent' and sent_at > now() - interval '1 hour'),
    'pending', (select count(*) from public.email_outbox where status = 'queued' and attempts = 0),
    'retry_scheduled', (select count(*) from public.email_outbox where status = 'queued' and attempts > 0),
    'processing', (select count(*) from public.email_outbox where status = 'sending'),
    'failed', (select count(*) from public.email_outbox where status = 'failed' and updated_at >= v_from),
    'rejected', (select count(*) from public.email_outbox where status = 'failed' and fail_category = 'rejected' and updated_at >= v_from),
    'skipped', (select count(*) from public.email_outbox where status = 'cancelled' and updated_at >= v_from),
    'retries', (select coalesce(sum(greatest(attempts - 1, 0)), 0) from public.email_outbox where created_at >= v_from),
    'backlog', (select count(*) from public.email_outbox where status in ('queued', 'sending')),
    'oldest_waiting_s', (select extract(epoch from now() - min(created_at)) from public.email_outbox where status in ('queued', 'sending')),
    'errors_by_category', (select coalesce(jsonb_object_agg(fail_category, n), '{}') from (
        select fail_category, count(*) n from public.email_outbox where fail_category is not null and last_attempt_at >= v_from group by fail_category) x),
    'latency_ms', (select jsonb_build_object(
        'p50', percentile_cont(0.5) within group (order by smtp_ms), 'p95', percentile_cont(0.95) within group (order by smtp_ms), 'max', max(smtp_ms))
        from public.email_outbox where status = 'sent' and sent_at >= v_from and smtp_ms is not null),
    'queue_delay_s', (select jsonb_build_object(
        'p50', percentile_cont(0.5) within group (order by extract(epoch from sent_at - created_at)),
        'p95', percentile_cont(0.95) within group (order by extract(epoch from sent_at - created_at)))
        from public.email_outbox where status = 'sent' and sent_at >= v_from),
    'last_success', (select jsonb_build_object('at', sent_at, 'kind', kind, 'response', smtp_response, 'ms', smtp_ms)
        from public.email_outbox where status = 'sent' order by sent_at desc limit 1),
    'last_failure', (select jsonb_build_object('at', last_attempt_at, 'kind', kind, 'status', status, 'category', fail_category, 'error', last_error)
        from public.email_outbox where last_error is not null and fail_category is distinct from 'skipped' order by last_attempt_at desc nulls last limit 1),
    'recent_errors', (select coalesce(jsonb_agg(e), '[]') from (
        select jsonb_build_object('at', last_attempt_at, 'kind', kind, 'status', status, 'attempts', attempts, 'category', fail_category, 'error', last_error,
                                  -- masked recipient: first letter and the domain only
                                  'to', left(email, 1) || '…@' || split_part(email, '@', 2)) e
          from public.email_outbox where last_error is not null and last_attempt_at >= v_from order by last_attempt_at desc limit 15) x),
    'hourly', (select coalesce(jsonb_agg(jsonb_build_object('hour', h, 'accepted', a, 'failed', f) order by h), '[]') from (
        select date_trunc('hour', coalesce(sent_at, last_attempt_at)) h, count(*) filter (where status = 'sent') a, count(*) filter (where status = 'failed') f
          from public.email_outbox where coalesce(sent_at, last_attempt_at) >= greatest(v_from, now() - interval '48 hours') group by 1) x),
    'supabase_mailer_sent', (select count(*) from auth.users where confirmation_sent_at >= v_from) + (select count(*) from auth.users where recovery_sent_at >= v_from)
  ) into v;
  return v;
end $$;
revoke execute on function public.admin_smtp_monitoring(int) from public, anon;
grant execute on function public.admin_smtp_monitoring(int) to authenticated;

-- ───────────────────────────── retention ─────────────────────────────
create or replace function public.event_capacity_cleanup() returns void
language sql security definer set search_path = public as $$
  delete from public.api_rollups where at < now() - interval '30 days';
  delete from public.auth_events where at < now() - interval '90 days';
  delete from public.sim_sessions where last_seen < now() - interval '30 days';
  delete from public.signup_requests where created_at < now() - interval '2 days';
  delete from public.smtp_checks where at < now() - interval '30 days';
  -- the worker refreshes old links when it sends, but a job nobody could send in two days is given up
  update public.email_outbox set status = 'cancelled', link = null, updated_at = now(), last_error = coalesce(last_error, 'Expired before it could be sent')
   where status = 'queued' and created_at < now() - interval '48 hours';
  delete from public.email_outbox where created_at < now() - interval '90 days';
$$;
revoke execute on function public.event_capacity_cleanup() from public, anon, authenticated;
