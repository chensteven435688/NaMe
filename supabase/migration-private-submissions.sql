-- NaMe Magazine — make member submission files private (run once in Supabase SQL Editor)
-- Run AFTER migration-storage-moderation-hardening.sql, and AFTER the matching website code is
-- deployed (it shows submission files through signed links and copies files on publish).
-- Safe to re-run. Does not delete or move any existing file.
--
-- Why: the `submissions` bucket was public, so anyone holding a file's link could open pending or
-- rejected work, even after listing was locked down. Now:
--   • `submissions` is private: only the member who uploaded a file and admins can read it, through
--     short-lived signed links (the owner/admin SELECT policy already exists).
--   • Publishing copies the files into a new public bucket, `published-submissions`, and the post
--     uses those copies. Only admins can write there; nobody can list it.
-- Checked before writing this: no existing post references a file in the `submissions` bucket.

-- 1) Public home for files of submissions an admin has published.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'published-submissions',
  'published-submissions',
  true,
  (select file_size_limit from storage.buckets where id = 'submissions'),
  array['image/*', 'application/pdf', 'video/*']
)
on conflict (id) do update
set public = true,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Admins add published submission files" on storage.objects;
create policy "Admins add published submission files"
  on storage.objects for insert to authenticated
  with check (bucket_id = 'published-submissions' and public.is_admin());

-- Admin-only SELECT so admins can delete these files; public URLs work without any SELECT policy.
drop policy if exists "Admins read published submission files" on storage.objects;
create policy "Admins read published submission files"
  on storage.objects for select to authenticated
  using (bucket_id = 'published-submissions' and public.is_admin());

drop policy if exists "Admins delete published submission files" on storage.objects;
create policy "Admins delete published submission files"
  on storage.objects for delete to authenticated
  using (bucket_id = 'published-submissions' and public.is_admin());

-- 2) Submission uploads become private. Existing public links to them stop working.
update storage.buckets set public = false where id = 'submissions';

-- ─── Checks to run after applying ───
--   select id, public, allowed_mime_types from storage.buckets order by id;
--     → submissions: public = false; published-submissions: public = true
--   select count(*) from public.posts
--   where image_url like '%/object/public/submissions/%'
--      or video_url like '%/object/public/submissions/%'
--      or body like '%/object/public/submissions/%';
--     → 0 (any post listed here would lose its image; republish it before applying)
