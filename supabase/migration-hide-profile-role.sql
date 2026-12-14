-- NaMe Magazine — hide who is an admin (run in Supabase SQL Editor)
-- Run AFTER migration-profile-fields.sql, and AFTER the matching website code is deployed (it reads
-- the signed-in member's role through my_role() and admin stats through admin_list_profiles()).
-- Safe to re-run.
--
-- Why: profiles.role was readable by anyone with the publishable key, so a visitor could list every
-- admin account (`select id, display_name from profiles where role = 'admin'`) and aim phishing or
-- password guessing at exactly those people. Nothing public on the site uses role: guests only see
-- display name, avatar and signature. The signed-in member needs their own role (to show the admin
-- link), and admins need everyone's (Users screen), so:
--   • anon/authenticated lose SELECT on the role column;
--   • public.my_role() returns the caller's own role;
--   • admins keep using public.admin_list_profiles() (already admin-only).
-- Admins can still change roles (UPDATE is unchanged; the role-change trigger still applies).

revoke select (role) on table public.profiles from anon, authenticated;

create or replace function public.my_role()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select p.role from public.profiles p where p.id = auth.uid();
$$;

revoke execute on function public.my_role() from public, anon;
grant execute on function public.my_role() to authenticated;

-- ─── Checks to run after applying ───
-- 1) Column privileges: role must not be listed for anon or authenticated.
--   select grantee, column_name from information_schema.column_privileges
--   where table_schema = 'public' and table_name = 'profiles' and privilege_type = 'SELECT'
--     and grantee in ('anon', 'authenticated') order by 1, 2;
--     → avatar_url, created_at, display_name, id, signature (for each role); no role, no email
-- 2) In the browser, signed in as yourself: the admin link still appears; /admin still opens.
-- Rollback:
--   grant select (role) on table public.profiles to anon, authenticated;
