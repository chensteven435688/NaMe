-- NaMe Magazine — write rate limits + newsletter signups through an Edge Function
-- Run in the Supabase SQL Editor AFTER migration-admin-mfa.sql. Safe to re-run: re-running keeps any
-- limits you have already adjusted.
--
-- ⚠ Newsletter: run this only AFTER the `newsletter-subscribe` Edge Function is deployed and the
-- website code that calls it is live. This migration removes direct newsletter inserts, so the old
-- subscribe page stops working the moment it runs.
--
-- Why:
--  1) A signed-in member could insert comments, community posts, submissions and uploads as fast as
--     the API allows (spam, storage bills, moderator overload). Each write now records an event in a
--     private log and is refused once the member reaches the limit for that kind of write.
--     Events are logged separately from the rows themselves, so deleting old comments, or sending a
--     fake created_at, does not reset the count. One multi-row INSERT is counted row by row.
--  2) Anyone could insert straight into newsletter_subscribers with the publishable key (no CAPTCHA,
--     no rate limit), and the subscribe page showed a different error for an email already on the
--     list, revealing who is subscribed. Signups now go only through the Edge Function, which checks
--     a Turnstile token server-side, rate-limits by IP, and gives the same answer either way.
--
-- Admins (two-factor sessions) and server-side jobs are not limited.
-- To change a limit later:  update app_private.rate_limits set max_count = 30 where scope = 'comments';
-- To switch one off:        delete from app_private.rate_limits where scope = 'comments';

-- ─── Private schema: not exposed by the Data API, not readable by anon/authenticated ───
create schema if not exists app_private;
revoke all on schema app_private from public, anon, authenticated;

create table if not exists app_private.rate_limits (
  scope text primary key,
  max_count integer not null check (max_count > 0),
  window_seconds integer not null check (window_seconds > 0),
  note text
);

create table if not exists app_private.rate_limit_events (
  id bigint generated always as identity primary key,
  scope text not null,
  subject text not null,
  created_at timestamptz not null default now()
);

create index if not exists rate_limit_events_lookup
  on app_private.rate_limit_events (scope, subject, created_at);

revoke all on all tables in schema app_private from public, anon, authenticated;

-- Proposed limits. `on conflict do nothing` keeps values you changed by hand.
insert into app_private.rate_limits (scope, max_count, window_seconds, note) values
  ('comments',                 20,   600, 'Post comments per member per 10 minutes'),
  ('community_comments',       20,   600, 'Mood board comments per member per 10 minutes'),
  ('community_posts',          10, 86400, 'Mood board posts per member per day'),
  ('submissions',              10, 86400, 'Submissions per member per day'),
  ('upload:avatars',           10,  3600, 'Avatar uploads per member per hour'),
  ('upload:community-images',  20, 86400, 'Mood board image uploads per member per day (2x posts, for retries)'),
  ('upload:submissions',      100, 86400, 'Submission file uploads per member per day (a submission may carry 31 files)'),
  ('newsletter:ip',             5,  3600, 'Newsletter signups per visitor IP per hour (Edge Function)'),
  ('newsletter:all',          300,  3600, 'Newsletter signups for the whole site per hour (Edge Function)')
on conflict (scope) do nothing;

-- Records one event for `subject` (a member id or a hashed IP) or raises PT429 (HTTP 429) when the
-- limit is already reached. Raising undoes the whole statement, so refused writes are not counted.
create or replace function app_private.hit_rate_limit(p_scope text, p_subject text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  lim record;
  used integer;
begin
  select max_count, window_seconds into lim from app_private.rate_limits where scope = p_scope;
  if not found then
    return;
  end if;
  -- Serialises concurrent writes by the same member so two parallel requests cannot both slip in.
  perform pg_advisory_xact_lock(hashtextextended(p_scope || ':' || p_subject, 0));
  delete from app_private.rate_limit_events
    where scope = p_scope and subject = p_subject
      and created_at < now() - make_interval(secs => lim.window_seconds);
  select count(*) into used from app_private.rate_limit_events
    where scope = p_scope and subject = p_subject;
  if used >= lim.max_count then
    raise exception 'Rate limit reached for %: at most % per % seconds', p_scope, lim.max_count, lim.window_seconds
      using errcode = 'PT429', hint = 'Try again later.';
  end if;
  insert into app_private.rate_limit_events (scope, subject) values (p_scope, p_subject);
end;
$$;

revoke execute on function app_private.hit_rate_limit(text, text) from public, anon, authenticated;

-- ─── 1) Table writes: BEFORE INSERT, once per row ───
create or replace function public.enforce_write_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or public.is_admin() then
    return new;
  end if;
  perform app_private.hit_rate_limit(tg_argv[0], auth.uid()::text);
  return new;
end;
$$;

revoke execute on function public.enforce_write_rate_limit() from public, anon, authenticated;

drop trigger if exists comments_rate_limit on public.comments;
create trigger comments_rate_limit before insert on public.comments
  for each row execute function public.enforce_write_rate_limit('comments');

drop trigger if exists community_comments_rate_limit on public.community_comments;
create trigger community_comments_rate_limit before insert on public.community_comments
  for each row execute function public.enforce_write_rate_limit('community_comments');

drop trigger if exists community_posts_rate_limit on public.community_posts;
create trigger community_posts_rate_limit before insert on public.community_posts
  for each row execute function public.enforce_write_rate_limit('community_posts');

drop trigger if exists submissions_rate_limit on public.submissions;
create trigger submissions_rate_limit before insert on public.submissions
  for each row execute function public.enforce_write_rate_limit('submissions');

-- ─── 2) Storage uploads: a RESTRICTIVE insert policy (ANDed with the existing upload policies) ───
-- A policy is used rather than a trigger because Supabase manages the storage schema's tables;
-- policies on storage.objects are already part of this project.
create or replace function public.storage_upload_rate_ok(bucket text)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or public.is_admin() then
    return true;
  end if;
  perform app_private.hit_rate_limit('upload:' || bucket, auth.uid()::text);
  return true;
end;
$$;

revoke execute on function public.storage_upload_rate_ok(text) from public, anon;
grant execute on function public.storage_upload_rate_ok(text) to authenticated;

drop policy if exists "Upload rate limit" on storage.objects;
create policy "Upload rate limit"
  on storage.objects as restrictive for insert to authenticated
  with check (public.storage_upload_rate_ok(bucket_id));

-- ─── 3) Newsletter: no direct inserts; the Edge Function calls newsletter_signup() ───
drop policy if exists "Anyone can subscribe" on public.newsletter_subscribers;
revoke insert on table public.newsletter_subscribers from anon, authenticated;

create or replace function public.newsletter_signup(p_email text, p_ip_hash text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
begin
  if char_length(v_email) > 254 or v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Invalid email' using errcode = '22023';
  end if;
  perform app_private.hit_rate_limit('newsletter:ip', coalesce(nullif(p_ip_hash, ''), 'unknown'));
  perform app_private.hit_rate_limit('newsletter:all', 'all');
  -- Same result whether or not the address is already listed (and an address that opted out is
  -- not silently re-subscribed by someone else).
  insert into public.newsletter_subscribers (email, source)
  values (v_email, 'subscribe_page')
  on conflict (email) do nothing;
end;
$$;

revoke execute on function public.newsletter_signup(text, text) from public, anon, authenticated;
grant execute on function public.newsletter_signup(text, text) to service_role;

-- ─── Checks to run after applying ───
-- 1) Current limits (edit with UPDATE as shown at the top):
--   select scope, max_count, window_seconds, note from app_private.rate_limits order by scope;
-- 2) Triggers and the storage policy exist:
--   select tgname from pg_trigger where tgname like '%rate_limit' order by 1;            → 4 rows
--   select policyname, permissive from pg_policies where policyname = 'Upload rate limit'; → RESTRICTIVE
-- 3) Guests and members can no longer insert newsletter rows directly:
--   select grantee, privilege_type from information_schema.role_table_grants
--   where table_name = 'newsletter_subscribers' and privilege_type = 'INSERT';  → no anon/authenticated
-- 4) Who is hitting limits (busiest subjects in the last day):
--   select scope, subject, count(*) from app_private.rate_limit_events
--   where created_at > now() - interval '1 day' group by 1, 2 order by 3 desc limit 20;
