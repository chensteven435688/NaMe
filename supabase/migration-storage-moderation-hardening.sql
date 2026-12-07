-- NaMe Magazine — storage listing, hidden community posts, submission payloads
-- Run once in the Supabase SQL Editor AFTER migration-community-moderation.sql and
-- migration-security-hardening.sql. Safe to re-run. Does not modify or delete existing rows or files.
--
-- Why:
--  1) The `submissions` bucket had a SELECT policy matching the whole bucket. Any visitor (no login)
--     could list every member's folder (member ids are public) and download pending or rejected
--     work. Public-URL downloads skip RLS entirely, so published submissions keep working without it.
--  2) The same bucket-wide SELECT on `community-images` let anyone enumerate every image, including
--     images of posts an admin hid.
--  3) Hidden community posts (is_hidden = true) were still returned by the Data API to everyone; only
--     the page's JavaScript filtered them. Their comments and likes were readable too.
--  4) Members could store arbitrary `body_files` JSON (any URL, any MIME) on a submission. Admin
--     "delete submission" removes every storage path found in that JSON, so a member could point it
--     at ANOTHER member's files and have the admin's delete wipe them. Those URLs also flow into the
--     published post body.

-- ─── 1 & 2) Storage: owners and admins may list/read through the API; public URLs keep working ───
drop policy if exists "Anyone can read submission files" on storage.objects;
drop policy if exists "Owners and admins read submission files" on storage.objects;
create policy "Owners and admins read submission files"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'submissions'
    and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin())
  );

drop policy if exists "Anyone can read community images" on storage.objects;
drop policy if exists "Owners and admins read community images" on storage.objects;
create policy "Owners and admins read community images"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'community-images'
    and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin())
  );

-- Refuse non-media uploads at the storage layer (the browser check alone can be skipped).
update storage.buckets set allowed_mime_types = array['image/*']
  where id in ('avatars', 'community-images', 'post-images');
update storage.buckets set allowed_mime_types = array['image/*', 'application/pdf', 'video/*']
  where id = 'submissions';

-- ─── 3) Hidden community posts are visible only to their author and admins ───
drop policy if exists "Community posts are public" on public.community_posts;
drop policy if exists "Visible community posts are public" on public.community_posts;
create policy "Visible community posts are public"
  on public.community_posts for select
  using (is_hidden = false or auth.uid() = user_id or public.is_admin());

-- The sub-select runs under the caller's own community_posts policy, so a hidden post's
-- comments and likes disappear with it.
drop policy if exists "Community comments are public" on public.community_comments;
create policy "Community comments are public"
  on public.community_comments for select
  using (exists (select 1 from public.community_posts p where p.id = post_id));

drop policy if exists "Community likes are public" on public.community_likes;
create policy "Community likes are public"
  on public.community_likes for select
  using (exists (select 1 from public.community_posts p where p.id = post_id));

-- ─── 4) Submissions: every file a member attaches must live in their own folder ───
create or replace function public.is_own_submission_url(url text, uid uuid)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select url is not null
    and uid is not null
    and starts_with(
      url,
      'https://qmrjeljynsywqfisxygj.supabase.co/storage/v1/object/public/submissions/' || uid::text || '/'
    )
    and position('..' in url) = 0
    and position('\' in url) = 0
    and position('?' in url) = 0
    and position('#' in url) = 0
    and char_length(url) <= 512;
$$;

create or replace function public.valid_submission_body_files(files jsonb, uid uuid)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when files is null then false
    when jsonb_typeof(files) <> 'array' then false
    when jsonb_array_length(files) > 30 then false
    else not exists (
      select 1
      from jsonb_array_elements(files) as f
      where jsonb_typeof(f) <> 'object'
         or not public.is_own_submission_url(f ->> 'url', uid)
         or coalesce(f ->> 'mime', '') !~ '^image/[A-Za-z0-9.+-]+$'
         or char_length(coalesce(f ->> 'name', '')) > 255
    )
  end;
$$;

revoke execute on function public.is_own_submission_url(text, uuid) from public, anon;
revoke execute on function public.valid_submission_body_files(jsonb, uuid) from public, anon;
grant execute on function public.is_own_submission_url(text, uuid) to authenticated;
grant execute on function public.valid_submission_body_files(jsonb, uuid) to authenticated;

drop policy if exists "Members submit work" on public.submissions;
create policy "Members submit work"
  on public.submissions for insert to authenticated
  with check (
    auth.uid() = user_id
    and status = 'pending'
    and post_id is null
    and admin_note is null
    and reviewed_at is null
    and reviewed_by is null
    and medium in ('photography', 'design', 'film', 'writing', 'visual-art', 'other')
    and public.is_own_submission_url(file_url, auth.uid())
    and (file_mime is null or file_mime ~ '^(image/[A-Za-z0-9.+-]+|video/[A-Za-z0-9.+-]+|application/pdf)$')
    and (file_name is null or char_length(file_name) <= 255)
    and public.valid_submission_body_files(body_files, auth.uid())
  );

-- ─── Checks to run after applying (SQL Editor) ───
-- Existing submissions that would fail the new rules (review before deleting any of them):
--   select id, user_id, created_at from public.submissions
--   where not public.valid_submission_body_files(body_files, user_id)
--      or not public.is_own_submission_url(file_url, user_id);
-- No bucket-wide SELECT policy should remain on these buckets:
--   select policyname, qual from pg_policies where schemaname = 'storage' and tablename = 'objects';
