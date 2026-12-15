-- NaMe Magazine — lock profile join date and avatar URL (run in Supabase SQL Editor)
-- Run AFTER migration-comment-integrity.sql. Safe to re-run. Does not change existing rows.
-- No website change is needed: the profile page only ever saves the URL of the member's own upload,
-- `<avatars bucket>/<member id>/avatar.<ext>?v=<timestamp>`, and never sends created_at.
--
-- STEP 1 — before running this file, count the profiles that would fail the new avatar rule:
--
--   select count(*) as would_fail from public.profiles
--   where avatar_url is not null and not (
--     avatar_url ~ ('^https://qmrjeljynsywqfisxygj\.supabase\.co/storage/v1/object/public/avatars/'
--                   || id::text || '/[A-Za-z0-9._-]+(\?v=[0-9]{1,20})?$')
--     and position('..' in avatar_url) = 0 and char_length(avatar_url) <= 512);
--
--   Checked from the public API before writing this: 21 profiles, 2 with an avatar, 0 would fail.
--   If the count is not 0, list them (replace count(*) with id, avatar_url) and clear or fix those
--   avatars first; otherwise the VALIDATE step at the end stops with an error (and changes nothing).
--
-- Why:
--  1) A member could rewrite their own created_at ("member since 2001").
--  2) avatar_url accepted any text: a link to another member's avatar folder, any outside website
--     (tracking pixels shown to everyone reading their comments), or odd schemes. It must now be
--     empty or a file in the member's own folder of the avatars bucket.

-- ─── 1) Join date: only an administrator may change role, email or created_at ───
create or replace function public.enforce_profile_role_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.role is distinct from old.role
     or new.email is distinct from old.email
     or new.created_at is distinct from old.created_at then
    if auth.uid() is null or not public.is_admin() then
      raise exception 'Only an administrator can change a profile role, email or join date'
        using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_enforce_role_change on public.profiles;
create trigger profiles_enforce_role_change
  before update on public.profiles
  for each row
  execute function public.enforce_profile_role_change();

-- ─── 2) Avatar: empty, or a file in the member's own folder of the avatars bucket ───
create or replace function public.is_own_avatar_url(url text, uid uuid)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select url is not null
    and uid is not null
    and char_length(url) <= 512
    and position('..' in url) = 0
    and url ~ (
      '^https://qmrjeljynsywqfisxygj\.supabase\.co/storage/v1/object/public/avatars/'
      || uid::text || '/[A-Za-z0-9._-]+(\?v=[0-9]{1,20})?$'
    );
$$;

alter table public.profiles drop constraint if exists profiles_avatar_own_folder;
alter table public.profiles add constraint profiles_avatar_own_folder
  check (avatar_url is null or public.is_own_avatar_url(avatar_url, id))
  not valid;
alter table public.profiles validate constraint profiles_avatar_own_folder;

-- ─── Checks to run after applying ───
--   select conname, convalidated from pg_constraint where conname = 'profiles_avatar_own_folder';  → true
--   select count(*) from public.profiles where avatar_url is not null and not public.is_own_avatar_url(avatar_url, id); → 0
--   select prosrc like '%created_at%' from pg_proc where proname = 'enforce_profile_role_change';  → true
