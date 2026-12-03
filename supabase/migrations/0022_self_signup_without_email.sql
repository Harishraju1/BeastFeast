-- BEAST FEAST — students register themselves again, without email.
--
-- The sign-up form (name, mobile number, NIAT ID, campus, password, optional picture) posts to the server route
-- /api/auth/register, which validates everything, rate-limits per network, and creates the account through the Auth
-- admin API with app_metadata.self_registered = true (only the service role can set app_metadata). The account is
-- usable immediately: no email is ever sent and no confirmation is needed.
--
-- Supabase Auth still needs an internal sign-in identity for every account. New accounts get a random, opaque one
-- (<uuid>@accounts.beastfeast.invalid — not derived from the NIAT ID, and ".invalid" can never receive mail); students
-- never see it. The NIAT ID → account mapping lives in profile_private (unique) and login_identity() (migration 0021).
--
-- This keeps Supabase's own public sign-up endpoint closed: an account must carry one of the server-set flags.

create or replace function public.enforce_signup_profile() returns trigger
language plpgsql security definer set search_path = public, auth as $$
declare
  v_app jsonb;
begin
  select u.raw_app_meta_data into v_app from auth.users u where u.id = new.id;
  if not found then return null; end if;
  if coalesce((v_app->>'skip_profile_checks')::boolean, false) then return null; end if;
  if not (coalesce((v_app->>'created_by_admin')::boolean, false) or coalesce((v_app->>'self_registered')::boolean, false)) then
    raise exception 'Please create your account on the BEAST FEAST sign-up page.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.profile_private pp where pp.user_id = new.id and pp.niat_id is not null) then
    raise exception '%', public.niat_error() using errcode = '22023';
  end if;
  if coalesce((select p.campus from public.profiles p where p.id = new.id), '') = '' then
    raise exception 'Enter your campus name.' using errcode = '22023';
  end if;
  return null;
end $$;
revoke execute on function public.enforce_signup_profile() from public, anon, authenticated;
