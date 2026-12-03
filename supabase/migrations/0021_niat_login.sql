-- BEAST FEAST — NIAT ID + password login, no public sign-up, administrator-managed accounts.
--
-- Supabase Auth identifies accounts by email (or phone). Students never see or type one any more:
--   * the login route (server only) turns a NIAT ID into the account's internal sign-in identity with
--     login_identity() and signs in with Supabase Auth's own password check (bcrypt, never stored by us);
--   * existing accounts keep their user id, password, sign-in email and every row that points at them;
--   * accounts created by administrators get a documented, undeliverable internal identity
--     <niat-id-lowercase>@accounts.beastfeast.invalid (RFC 2606 ".invalid": no mail can ever be sent to it).
-- Nothing here deletes or rewrites existing accounts or data.

-- ───────────── 1. NIAT ID uniqueness, enforced by the database ─────────────
-- Every stored ID already matches the format (checked before writing this migration: 27/27, no duplicates),
-- so the format check can now be validated for existing rows as well.
alter table public.profile_private validate constraint profile_private_niat_id_check;
-- unique already on niat_id; this also covers any future write that bypasses normalisation (case / spaces)
create unique index if not exists profile_private_niat_normalised_key
  on public.profile_private (upper(btrim(niat_id))) where niat_id is not null;

-- ───────────── 2. login helpers (server-only: service role) ─────────────
-- The sign-in identity for a NIAT ID. Never callable by students or visitors.
create or replace function public.login_identity(p_niat text)
returns table (user_id uuid, email text, suspended boolean, activated boolean)
language sql stable security definer set search_path = public, auth as $$
  select u.id, u.email::text, coalesce(u.banned_until > now(), false), u.email_confirmed_at is not null
  from public.profile_private pp join auth.users u on u.id = pp.user_id
  where pp.niat_id = public.normalize_niat(p_niat)
$$;
revoke execute on function public.login_identity(text) from public, anon, authenticated;
grant execute on function public.login_identity(text) to service_role;

-- Failed-login tracking for brute-force protection. Only failures count, so many students signing in from one
-- campus network are not blocked by each other's successful logins.
create table if not exists public.login_attempts (
  id bigserial primary key,
  at timestamptz not null default now(),
  niat_id text not null,
  ip text not null default '',
  ok boolean not null
);
create index if not exists login_attempts_niat_at on public.login_attempts (niat_id, at desc);
create index if not exists login_attempts_ip_at on public.login_attempts (ip, at desc);
alter table public.login_attempts enable row level security;
revoke all on public.login_attempts from anon, authenticated;
grant all on public.login_attempts to service_role;
grant usage, select on sequence public.login_attempts_id_seq to service_role;

-- Seconds to wait before another attempt (0 = go ahead): 10 failures per NIAT ID or 300 per network in 15 minutes.
create or replace function public.login_guard(p_niat text, p_ip text) returns int
language plpgsql stable security definer set search_path = public as $$
declare
  v_niat text := public.normalize_niat(p_niat);
  v_first timestamptz;
begin
  select min(at) into v_first from (
    select at from public.login_attempts where niat_id = v_niat and not ok and at > now() - interval '15 minutes' order by at desc limit 10
  ) f having count(*) >= 10;
  if v_first is not null then return greatest(1, ceil(extract(epoch from (v_first + interval '15 minutes' - now())))::int); end if;
  select min(at) into v_first from (
    select at from public.login_attempts where ip = coalesce(p_ip, '') and p_ip <> '' and not ok and at > now() - interval '15 minutes' order by at desc limit 300
  ) f having count(*) >= 300;
  if v_first is not null then return greatest(1, ceil(extract(epoch from (v_first + interval '15 minutes' - now())))::int); end if;
  return 0;
end $$;

create or replace function public.login_record(p_niat text, p_ip text, p_ok boolean) returns void
language plpgsql security definer set search_path = public as $$
declare v_niat text := coalesce(public.normalize_niat(p_niat), '');
begin
  insert into public.login_attempts (niat_id, ip, ok) values (left(v_niat, 20), left(coalesce(p_ip, ''), 64), p_ok);
  -- a successful login clears that account's failures; old rows are trimmed as we go
  if p_ok then delete from public.login_attempts where niat_id = v_niat and not ok; end if;
  delete from public.login_attempts where at < now() - interval '2 days';
end $$;
revoke execute on function public.login_guard(text, text) from public, anon, authenticated;
revoke execute on function public.login_record(text, text, boolean) from public, anon, authenticated;
grant execute on function public.login_guard(text, text) to service_role;
grant execute on function public.login_record(text, text, boolean) to service_role;

-- Sign a user out everywhere (after a password reset or deactivation). Access tokens already issued stay valid until
-- they expire (at most the project's JWT lifetime, 1 hour by default); they can no longer be refreshed.
create or replace function public.admin_revoke_sessions(p_user uuid) returns int
language plpgsql security definer set search_path = public, auth as $$
declare v int;
begin
  delete from auth.refresh_tokens where user_id = p_user::text;
  delete from auth.sessions where user_id = p_user;
  get diagnostics v = row_count;
  return v;
end $$;
revoke execute on function public.admin_revoke_sessions(uuid) from public, anon, authenticated;
grant execute on function public.admin_revoke_sessions(uuid) to service_role;

-- ───────────── 3. audit log for account administration ─────────────
alter table public.admin_change_log drop constraint if exists admin_change_log_field_check;
alter table public.admin_change_log add constraint admin_change_log_field_check
  check (field in ('campus', 'niat_id', 'account_created', 'password_reset', 'deactivated', 'activated'));
alter table public.admin_change_log add column if not exists note text check (note is null or length(note) <= 300);

-- ───────────── 4. no public sign-up (database backstop) ─────────────
-- New accounts must be made by an administrator (server route, app_metadata.created_by_admin) or by an owner's
-- script (app_metadata.skip_profile_checks). Both flags can only be set with the service role. This also closes
-- Supabase Auth's own public sign-up endpoint and new Google sign-ins, even before "Allow new users to sign up"
-- is switched off in the Supabase dashboard. Checked at commit (app_metadata is written after the insert).
create or replace function public.enforce_signup_profile() returns trigger
language plpgsql security definer set search_path = public, auth as $$
declare
  v_app jsonb;
  v_admin boolean;
begin
  select u.raw_app_meta_data into v_app from auth.users u where u.id = new.id;
  if not found then return null; end if;
  if coalesce((v_app->>'skip_profile_checks')::boolean, false) then return null; end if;
  v_admin := coalesce((v_app->>'created_by_admin')::boolean, false);
  if not v_admin then
    raise exception 'Public sign-up is closed. Please contact the administrator.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.profile_private pp where pp.user_id = new.id and pp.niat_id is not null) then
    raise exception '%', public.niat_error() using errcode = '22023';
  end if;
  return null;
end $$;
revoke execute on function public.enforce_signup_profile() from public, anon, authenticated;

-- ───────────── 5. staff lookups by NIAT ID (no email shown to anyone) ─────────────
create or replace function public.admin_find_user_by_niat(p_niat text)
returns table (id uuid, name text, niat_id text, role text, created_at timestamptz)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
begin
  perform public.rl_hit('admin-search', 60, 600);
  if auth.uid() is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  if not public.is_super_admin() then raise exception 'Only the Super Admin can look up accounts' using errcode = '42501'; end if;
  return query
    select p.id, p.name, pp.niat_id, p.role, p.created_at
    from public.profiles p join public.profile_private pp on pp.user_id = p.id
    where pp.niat_id = public.normalize_niat(p_niat);
end $$;
revoke execute on function public.admin_find_user_by_niat(text) from public, anon;
grant execute on function public.admin_find_user_by_niat(text) to authenticated;

drop function if exists public.admin_list_staff();
create or replace function public.admin_list_staff()
returns table (id uuid, name text, niat_id text, role text, created_at timestamptz)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
begin
  perform public.rl_hit('admin-list', 120, 600);
  if not public.is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  return query
    select p.id, p.name, pp.niat_id, p.role, p.created_at
    from public.profiles p left join public.profile_private pp on pp.user_id = p.id
    where p.role in ('admin', 'super_admin')
    order by case p.role when 'super_admin' then 0 else 1 end, p.name;
end $$;
revoke execute on function public.admin_list_staff() from public, anon;
grant execute on function public.admin_list_staff() to authenticated;
