-- NaMe Magazine — admin powers require two-factor sign-in (run in Supabase SQL Editor)
-- Safe to re-run.
--
-- ⚠ ORDER MATTERS. Run this only AFTER:
--   1. the website code with the admin two-factor screen (admin-mfa.js) is deployed, and
--   2. every admin has enrolled an authenticator app on /admin and signed in with a code at least once.
-- Run it earlier and every admin loses admin rights until they enroll (they can still enroll:
-- enrollment goes through Supabase Auth, not through these policies).
--
-- Why: admin rights were granted to anyone holding an admin account's password. Supabase marks a
-- session that also passed a TOTP code with the JWT claim aal = 'aal2' ("authenticator assurance
-- level 2"). Every admin policy, trigger and RPC goes through public.is_admin(), so requiring aal2
-- here makes a stolen password alone useless for admin actions.
--
-- Members are unaffected: nothing member-facing calls is_admin() as a requirement, only as an
-- "or the caller is an admin" escape.

create or replace function public.is_admin ()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(auth.jwt() ->> 'aal', '') = 'aal2'
    and exists (
      select 1 from public.profiles
      where id = auth.uid() and role = 'admin'
    );
$$;

-- ─── Rollback (only if you are locked out and cannot fix the factor; see the PR) ───
-- create or replace function public.is_admin () returns boolean language sql stable security definer
-- set search_path = public as $$
--   select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin');
-- $$;

-- ─── Checks to run after applying ───
-- 1) The function now mentions aal2:
--   select pg_get_functiondef('public.is_admin()'::regprocedure) like '%aal2%' as requires_mfa;
--     → true
-- 2) Every admin has a verified authenticator (each row should say verified_factors ≥ 1):
--   select p.id, u.email,
--          (select count(*) from auth.mfa_factors f
--            where f.user_id = p.id and f.status = 'verified') as verified_factors
--   from public.profiles p join auth.users u on u.id = p.id
--   where p.role = 'admin';
-- 3) In the SQL Editor you run as `postgres`, so is_admin() returns false there; that is expected.
