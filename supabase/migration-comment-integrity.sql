-- NaMe Magazine — comment and community post integrity (run in Supabase SQL Editor)
-- Run AFTER migration-rate-limits.sql. Safe to re-run. Does not change or delete existing rows.
-- No website change is needed: the site never sends created_at and only replies within a post.
--
-- Why:
--  1) created_at was whatever the browser sent, so a member could backdate a comment to the top of a
--     thread, or date it in the future so it stays pinned as "newest".
--  2) A reply's parent_id could point at a comment on a DIFFERENT post, splicing a reply into another
--     story's thread (or confusing moderation and cascading deletes).
--  3) Members could comment on and like community posts an admin had hidden (is_hidden), even though
--     they can no longer see them.

-- ─── 1) Server-set timestamps ───
create or replace function public.force_server_created_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now();
  else
    new.created_at := old.created_at;
  end if;
  return new;
end;
$$;

revoke execute on function public.force_server_created_at() from public, anon, authenticated;

drop trigger if exists comments_server_created_at on public.comments;
create trigger comments_server_created_at before insert or update on public.comments
  for each row execute function public.force_server_created_at();

drop trigger if exists community_comments_server_created_at on public.community_comments;
create trigger community_comments_server_created_at before insert or update on public.community_comments
  for each row execute function public.force_server_created_at();

drop trigger if exists community_posts_server_created_at on public.community_posts;
create trigger community_posts_server_created_at before insert or update on public.community_posts
  for each row execute function public.force_server_created_at();

-- ─── 2) A reply must belong to the same post as its parent ───
-- A foreign key on (parent_id, post_id) → (id, post_id) makes the database check it on every write.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'comments_id_post_key') then
    alter table public.comments add constraint comments_id_post_key unique (id, post_id);
  end if;
end $$;

alter table public.comments drop constraint if exists comments_parent_same_post;
alter table public.comments add constraint comments_parent_same_post
  foreign key (parent_id, post_id) references public.comments (id, post_id) on delete cascade
  not valid;
-- NOT VALID: new rows are checked now. Existing rows are checked by the VALIDATE below, which fails
-- (and only rolls back itself) if an old reply already crosses posts; see check query 2.
alter table public.comments validate constraint comments_parent_same_post;

-- ─── 3) No comments or likes on community posts the member cannot see ───
-- The sub-select runs under the caller's own community_posts policy, so hidden posts are missing
-- for everyone except their author and admins.
drop policy if exists "Members comment on community" on public.community_comments;
create policy "Members comment on community"
  on public.community_comments for insert to authenticated
  with check (
    auth.uid() = user_id
    and exists (select 1 from public.community_posts p where p.id = post_id)
  );

drop policy if exists "Members like community posts" on public.community_likes;
create policy "Members like community posts"
  on public.community_likes for insert to authenticated
  with check (
    auth.uid() = user_id
    and exists (select 1 from public.community_posts p where p.id = post_id)
  );

-- ─── Checks to run after applying ───
-- 1) Triggers present (3 rows):
--   select tgname from pg_trigger where tgname like '%server_created_at' order by 1;
-- 2) Replies that cross posts (must be 0; checked before writing this: 0 of 6 live comments):
--   select c.id from public.comments c join public.comments p on p.id = c.parent_id
--   where c.post_id <> p.post_id;
-- 3) Constraint validated:
--   select conname, convalidated from pg_constraint where conname = 'comments_parent_same_post';  → true
-- 4) Comments or likes already sitting on hidden posts (left in place; delete them if you like):
--   select 'comment' as kind, count(*) from public.community_comments c
--     join public.community_posts p on p.id = c.post_id where p.is_hidden and c.user_id <> p.user_id
--   union all
--   select 'like', count(*) from public.community_likes l
--     join public.community_posts p on p.id = l.post_id where p.is_hidden and l.user_id <> p.user_id;
