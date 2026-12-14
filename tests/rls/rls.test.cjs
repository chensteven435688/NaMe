// Authorization regression tests for NaMe's Supabase policies.
//
// Spins up a throwaway local Postgres cluster, applies supabase/*.sql in deployment order on top of
// tests/rls/supabase-stubs.sql, seeds synthetic users, then runs each check AS the real API roles
// (`anon`, `authenticated` + JWT claims). No privileged key is used for any check under test, and
// nothing connects to the live project.
//
//   npm run test:rls                       # with the hardening migrations
//   NAME_RLS_BASELINE=1 npm run test:rls   # without them, to see what they fix (t2 tests fail)
//
// Needs `initdb`, `pg_ctl` and `psql` (PostgreSQL 15+) on PATH. Skips if they are missing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..', '..');
const baseline = process.env.NAME_RLS_BASELINE === '1';

// Hardening migrations, in deployment order. Tests for the protections they add use t2(), and the
// baseline run leaves these files out so those tests show what each one fixes.
const HARDENING = [
  'migration-storage-moderation-hardening.sql',
  'migration-private-submissions.sql',
  'migration-admin-mfa.sql',
  'migration-rate-limits.sql',
  'migration-comment-integrity.sql',
  'migration-profile-fields.sql',
  'migration-hide-profile-role.sql',
];

const MIGRATIONS = [
  'schema.sql',
  'newsletter.sql',
  'exclusive-metas.sql',
  'post-metas.sql',
  'migration-profile.sql',
  'migration-content-date.sql',
  'migration-artists-type.sql',
  'migration-submission-body-files.sql',
  'migration-community-moderation.sql',
  'grants.sql',
  'admin-policies.sql',
  'fix-post-policies.sql',
  'migration-lock-profile-role.sql',
  'migration-hide-profile-emails.sql',
  'migration-security-hardening.sql',
  'storage-avatars.sql',
  'storage-community.sql',
  'storage-posts.sql',
  'storage-submissions.sql',
  ...(baseline ? [] : HARDENING),
];

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const ADMIN = '00000000-0000-4000-8000-0000000000ad';
const HIDDEN = '10000000-0000-4000-8000-000000000001';
const VISIBLE = '10000000-0000-4000-8000-000000000002';
const SUB_A = '20000000-0000-4000-8000-000000000001';
const POST = '30000000-0000-4000-8000-000000000001';
const COMMENT_B = '40000000-0000-4000-8000-000000000001';
const SUB_PREFIX = 'https://qmrjeljynsywqfisxygj.supabase.co/storage/v1/object/public/submissions/';
const COMMUNITY_PREFIX = 'https://qmrjeljynsywqfisxygj.supabase.co/storage/v1/object/public/community-images/';

// A fixed locale keeps Postgres from refusing to start under some macOS shell locales.
const pgEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
const have = (bin) => spawnSync('which', [bin]).status === 0;
const tools = ['initdb', 'pg_ctl', 'psql'].every(have);

let dir;
let socketDir;
let port;

function psql(sql) {
  const r = spawnSync('psql', ['-h', socketDir, '-p', String(port), '-U', 'postgres', '-d', 'postgres',
    '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'], {
    input: `\\set VERBOSITY verbose\n${sql}`,
    encoding: 'utf8',
    env: pgEnv,
  });
  return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr.trim() };
}

function must(sql) {
  const r = psql(sql);
  if (!r.ok) throw new Error(r.err);
  return r.out;
}

/**
 * Runs `body` as `who` inside a transaction that is always rolled back. `after` runs as postgres.
 * `who` is 'anon', 'service' (the service-role key, as an Edge Function uses), a user id, or
 * { id, aal }. Members sign in with a password only (aal1); the admin's session has passed two-factor
 * (aal2) unless a test says otherwise.
 */
function as(who, body, after = '') {
  const id = typeof who === 'object' ? who.id : who;
  const aal = typeof who === 'object' ? who.aal : (id === ADMIN ? 'aal2' : 'aal1');
  const claims = who === 'anon' ? { role: 'anon' }
    : who === 'service' ? { role: 'service_role' }
      : { sub: id, role: 'authenticated', aal };
  const role = who === 'anon' ? 'anon' : who === 'service' ? 'service_role' : 'authenticated';
  return psql(`begin;
select set_config('request.jwt.claims', '${JSON.stringify(claims)}', true) \\g /dev/null
set local role ${role};
${body}
${after ? `reset role;\n${after}` : ''}
rollback;`);
}

const denied = (r, code = '42501') => {
  assert.equal(r.ok, false, `expected an error, got success: ${r.out}`);
  assert.match(r.err, new RegExp(`ERROR:\\s+${code}`), r.err);
};
const lines = (r) => { assert.ok(r.ok, r.err); return r.out ? r.out.split('\n') : []; };

test.before(() => {
  if (!tools) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'name-rls-'));
  socketDir = dir;
  port = 20000 + Math.floor(Math.random() * 20000);
  const data = path.join(dir, 'data');
  let r = spawnSync('initdb', ['-D', data, '-U', 'postgres', '-A', 'trust', '--no-sync', '--locale=C', '-E', 'UTF8'], { encoding: 'utf8', env: pgEnv });
  if (r.status !== 0) throw new Error(r.stderr);
  r = spawnSync('pg_ctl', ['-D', data, '-l', path.join(dir, 'log'), '-w', '-o',
    `-k ${socketDir} -p ${port} -c listen_addresses=''`, 'start'], { encoding: 'utf8', env: pgEnv });
  if (r.status !== 0) throw new Error(r.stderr + fs.readFileSync(path.join(dir, 'log'), 'utf8'));

  must(fs.readFileSync(path.join(__dirname, 'supabase-stubs.sql'), 'utf8'));
  for (const file of MIGRATIONS) {
    const res = psql(fs.readFileSync(path.join(root, 'supabase', file), 'utf8'));
    if (!res.ok) throw new Error(`${file}: ${res.err}`);
  }

  // Synthetic data only. Triggers create the profiles; the admin role is seeded with the
  // role-change guard disabled (the guard itself is tested below).
  must(`
insert into auth.users (id, email, raw_user_meta_data) values
  ('${A}', 'a@example.test', '{"display_name":"Member A"}'),
  ('${B}', 'b@example.test', '{"display_name":"Member B"}'),
  ('${ADMIN}', 'admin@example.test', '{"display_name":"Admin"}');
alter table public.profiles disable trigger profiles_enforce_role_change;
update public.profiles set role = 'admin' where id = '${ADMIN}';
alter table public.profiles enable trigger profiles_enforce_role_change;

insert into public.posts (id, slug, type, title, body) values ('${POST}', 'public-story', 'article', 'Public story', '<p>Hi</p>');
insert into public.comments (id, post_id, user_id, body) values ('${COMMENT_B}', '${POST}', '${B}', 'B says hi');

insert into public.community_posts (id, user_id, title, image_url, is_hidden) values
  ('${HIDDEN}', '${A}', 'hidden by admin', '${COMMUNITY_PREFIX}${A}/hidden.jpg', true),
  ('${VISIBLE}', '${A}', 'visible', '${COMMUNITY_PREFIX}${A}/visible.jpg', false);
insert into public.community_comments (post_id, user_id, body) values ('${HIDDEN}', '${B}', 'comment on hidden post');
insert into public.community_likes (post_id, user_id) values ('${HIDDEN}', '${B}');

insert into public.submissions (id, user_id, title, medium, file_url, file_mime)
  values ('${SUB_A}', '${A}', 'A pending work', 'photography', '${SUB_PREFIX}${A}/cover.jpg', 'image/jpeg');

insert into public.newsletter_subscribers (email, source) values ('someone@example.test', 'subscribe_page');

insert into storage.objects (bucket_id, name, owner) values
  ('submissions', '${A}/cover.jpg', '${A}'),
  ('submissions', '${B}/private-draft.pdf', '${B}'),
  ('community-images', '${A}/hidden.jpg', '${A}'),
  ('community-images', '${A}/visible.jpg', '${A}'),
  ('post-images', 'covers/public.jpg', null);
`);
});

test.after(() => {
  if (!tools || !dir) return;
  spawnSync('pg_ctl', ['-D', path.join(dir, 'data'), '-m', 'immediate', 'stop'], { env: pgEnv });
  fs.rmSync(dir, { recursive: true, force: true });
});

const t = (name, fn) => test(name, { skip: tools ? false : 'initdb/pg_ctl/psql not on PATH' }, fn);
const t2 = (name, fn) => test(`${name}${baseline ? ' [expected to FAIL in baseline]' : ''}`,
  { skip: tools ? false : 'initdb/pg_ctl/psql not on PATH' }, fn);

// ─── Profiles ───
t('guest can read public profile fields but not emails', () => {
  assert.equal(lines(as('anon', `select count(*) from public.profiles where display_name is not null;`))[0], '3');
  denied(as('anon', 'select email from public.profiles;'));
  denied(as(B, 'select email from public.profiles;'));
});

t('member A can edit own profile text; not role, email, or B\'s profile', () => {
  assert.deepEqual(lines(as(A, `update public.profiles set display_name = 'A2' where id = '${A}' returning display_name;`)), ['A2']);
  denied(as(A, `update public.profiles set role = 'admin' where id = '${A}';`));
  denied(as(A, `update public.profiles set email = 'b@example.test' where id = '${A}';`));
  const r = as(A, `update public.profiles set display_name = 'pwned' where id = '${B}';`,
    `select display_name from public.profiles where id = '${B}';`);
  assert.deepEqual(lines(r), ['Member B']);
  assert.equal(must(`select role from public.profiles where id = '${A}';`), 'member');
});

t2('nobody can read profiles.role from the table (who is an admin stays private)', () => {
  denied(as('anon', 'select role from public.profiles;'));
  denied(as('anon', `select id from public.profiles where role = 'admin';`));
  denied(as(A, `select role from public.profiles where id = '${A}';`));
  denied(as(B, `select display_name from public.profiles where role = 'admin';`));
  denied(as('anon', 'select * from public.profiles;'));
  denied(as('anon', 'select public.my_role();'));
});

t2('a signed-in member reads only their own role, through my_role()', () => {
  assert.deepEqual(lines(as(A, 'select public.my_role();')), ['member']);
  assert.deepEqual(lines(as(B, 'select public.my_role();')), ['member']);
  assert.deepEqual(lines(as(ADMIN, 'select public.my_role();')), ['admin']);
  // Admins still see everyone's role through the admin-only function.
  assert.deepEqual(lines(as(ADMIN, `select role from public.admin_list_profiles() where id = '${A}';`)), ['member']);
  denied(as(A, 'select role from public.admin_list_profiles();'));
});

t('admins can still change a role without reading the column', () => {
  assert.deepEqual(lines(as(ADMIN, `update public.profiles set role = 'admin' where id = '${B}' returning id = '${B}';`)), ['t']);
});

const AVATARS = 'https://qmrjeljynsywqfisxygj.supabase.co/storage/v1/object/public/avatars/';

t2('members cannot change their own join date; the row is unchanged', () => {
  const before = must(`select created_at from public.profiles where id = '${A}';`);
  denied(as(A, `update public.profiles set created_at = '2001-01-01' where id = '${A}';`));
  assert.equal(must(`select created_at from public.profiles where id = '${A}';`), before);
});

t('members can set an avatar from their own folder, or clear it', () => {
  assert.deepEqual(lines(as(A, `update public.profiles set avatar_url = '${AVATARS}${A}/avatar.webp?v=1734200000000' where id = '${A}' returning avatar_url is not null;
    update public.profiles set avatar_url = null where id = '${A}' returning avatar_url is null;`)), ['t', 't']);
});

t2('avatar_url must be a file in the member\'s own avatars folder; the row is unchanged', () => {
  for (const bad of [
    `${AVATARS}${B}/avatar.jpg`,
    `${AVATARS}${A}/../${B}/avatar.jpg`,
    'https://evil.example/pixel.gif',
    `${AVATARS}${A}/avatar.jpg#x`,
    `${AVATARS}${A}/avatar.jpg?v=1&track=me`,
    'javascript:alert(1)',
    `https://qmrjeljynsywqfisxygj.supabase.co/storage/v1/object/public/community-images/${A}/x.jpg`,
  ]) {
    denied(as(A, `update public.profiles set avatar_url = '${bad}' where id = '${A}';`), '23514');
  }
  // Admins are held to the same rule (the URL is shown to everyone).
  denied(as(ADMIN, `update public.profiles set avatar_url = 'https://evil.example/x.gif' where id = '${A}';`), '23514');
  assert.equal(must(`select coalesce(avatar_url, 'none') from public.profiles where id = '${A}';`), 'none');
});

// ─── Posts (intentionally public; admin-only writes) ───
t('guest reads posts; members cannot create, edit, or delete them', () => {
  assert.equal(lines(as('anon', 'select slug from public.posts;'))[0], 'public-story');
  denied(as(A, `insert into public.posts (slug, type, title) values ('x', 'article', 'x');`));
  assert.deepEqual(lines(as(A, `update public.posts set title = 'defaced' where id = '${POST}';`,
    `select title from public.posts where id = '${POST}';`)), ['Public story']);
  assert.deepEqual(lines(as(A, `delete from public.posts where id = '${POST}';`,
    `select count(*) from public.posts;`)), ['1']);
  assert.ok(as(ADMIN, `insert into public.posts (slug, type, title) values ('admin-post', 'article', 'ok');`).ok);
});

// ─── Comments ───
t('members comment as themselves only and cannot delete others\' comments', () => {
  assert.ok(as(A, `insert into public.comments (post_id, user_id, body) values ('${POST}', '${A}', 'mine');`).ok);
  denied(as(A, `insert into public.comments (post_id, user_id, body) values ('${POST}', '${B}', 'forged');`));
  denied(as('anon', `insert into public.comments (post_id, user_id, body) values ('${POST}', '${A}', 'anon');`));
  assert.deepEqual(lines(as(A, `delete from public.comments where id = '${COMMENT_B}';`,
    `select count(*) from public.comments where id = '${COMMENT_B}';`)), ['1']);
  assert.ok(as(ADMIN, `delete from public.comments where id = '${COMMENT_B}';`).ok);
});

// ─── Comment integrity ───
const POST2 = '30000000-0000-4000-8000-000000000002';
const asPostgres = (sql) => `reset role;\n${sql}\nset local role authenticated;`;

t2('created_at is set by the server whatever the client sends', () => {
  assert.deepEqual(lines(as(A, `
insert into public.comments (post_id, user_id, body, created_at) values ('${POST}', '${A}', 'old', '2000-01-01') returning created_at = now();
insert into public.comments (post_id, user_id, body, created_at) values ('${POST}', '${A}', 'future', '2999-01-01') returning created_at = now();
insert into public.community_comments (post_id, user_id, body, created_at) values ('${VISIBLE}', '${A}', 'x', '2000-01-01') returning created_at = now();
insert into public.community_posts (user_id, image_url, created_at) values ('${A}', '${COMMUNITY_PREFIX}${A}/t.jpg', '2999-01-01') returning created_at = now();`)),
  ['t', 't', 't', 't']);
});

t2('updates cannot move created_at either (admins included)', () => {
  const before = must(`select created_at from public.community_posts where id = '${VISIBLE}';`);
  assert.deepEqual(lines(as(ADMIN, `update public.community_posts set created_at = '2999-01-01', sort_order = 1 where id = '${VISIBLE}' returning created_at::text, sort_order;`)),
    [`${before}|1`]);
});

t2('a reply must be on the same post as its parent; the comment is not added', () => {
  denied(as(A, `${asPostgres(`insert into public.posts (id, slug, type, title) values ('${POST2}', 'other-story', 'article', 'Other');`)}
insert into public.comments (post_id, user_id, parent_id, body) values ('${POST2}', '${A}', '${COMMENT_B}', 'spliced');`), '23503');
  assert.equal(must(`select count(*) from public.comments where user_id = '${A}';`), '0');
});

t('a reply on the same post is accepted', () => {
  assert.deepEqual(lines(as(A, `insert into public.comments (post_id, user_id, parent_id, body) values ('${POST}', '${A}', '${COMMENT_B}', 'reply') returning body;`)), ['reply']);
});

t2('members cannot comment on or like a hidden community post; nothing is added', () => {
  denied(as(B, `insert into public.community_comments (post_id, user_id, body) values ('${HIDDEN}', '${B}', 'sneaky');`));
  denied(as(B, `${asPostgres(`delete from public.community_likes where post_id = '${HIDDEN}' and user_id = '${B}';`)}
insert into public.community_likes (post_id, user_id) values ('${HIDDEN}', '${B}');`));
  assert.equal(must(`select count(*) from public.community_comments where post_id = '${HIDDEN}';`), '1');
  assert.equal(must(`select count(*) from public.community_likes where post_id = '${HIDDEN}';`), '1');
});

t('visible posts still take comments and likes; authors and admins can still use hidden ones', () => {
  assert.ok(as(B, `insert into public.community_comments (post_id, user_id, body) values ('${VISIBLE}', '${B}', 'nice');
    insert into public.community_likes (post_id, user_id) values ('${VISIBLE}', '${B}');`).ok);
  assert.ok(as(A, `insert into public.community_comments (post_id, user_id, body) values ('${HIDDEN}', '${A}', 'my own');
    insert into public.community_likes (post_id, user_id) values ('${HIDDEN}', '${A}');`).ok);
  assert.ok(as(ADMIN, `insert into public.community_comments (post_id, user_id, body) values ('${HIDDEN}', '${ADMIN}', 'mod note');`).ok);
});

// ─── Submissions (private to author + admins) ───
t('submissions are visible only to their author and admins', () => {
  assert.deepEqual(lines(as(A, 'select title from public.submissions;')), ['A pending work']);
  assert.deepEqual(lines(as(B, 'select title from public.submissions;')), []);
  assert.deepEqual(lines(as('anon', 'select title from public.submissions;')), []);
  assert.deepEqual(lines(as(ADMIN, 'select count(*) from public.submissions;')), ['1']);
});

t('members cannot change submission review state', () => {
  assert.deepEqual(lines(as(A, `update public.submissions set status = 'published' where id = '${SUB_A}';`,
    `select status from public.submissions where id = '${SUB_A}';`)), ['pending']);
  assert.deepEqual(lines(as(B, `delete from public.submissions where id = '${SUB_A}';`,
    `select count(*) from public.submissions;`)), ['1']);
  denied(as(A, `insert into public.submissions (user_id, title, medium, file_url, status)
    values ('${A}', 't', 'photography', '${SUB_PREFIX}${A}/x.jpg', 'published');`));
});

t('a normal submission with a gallery from the member\'s own folder is accepted', () => {
  const r = as(A, `insert into public.submissions (user_id, title, medium, file_url, file_name, file_mime, body_files)
    values ('${A}', 'ok', 'photography', '${SUB_PREFIX}${A}/c.jpg', 'c.jpg', 'image/jpeg',
    '[{"url":"${SUB_PREFIX}${A}/g1.jpg","name":"g1.jpg","mime":"image/jpeg"}]') returning status;`);
  assert.deepEqual(lines(r), ['pending']);
});

t2('submission gallery cannot reference another member\'s files or outside URLs', () => {
  denied(as(A, `insert into public.submissions (user_id, title, medium, file_url, body_files)
    values ('${A}', 't', 'photography', '${SUB_PREFIX}${A}/c.jpg',
    '[{"url":"${SUB_PREFIX}${B}/private-draft.pdf","name":"x","mime":"image/jpeg"}]');`));
  denied(as(A, `insert into public.submissions (user_id, title, medium, file_url, body_files)
    values ('${A}', 't', 'photography', '${SUB_PREFIX}${A}/c.jpg',
    '[{"url":"https://evil.example/x.jpg","name":"x","mime":"image/jpeg"}]');`));
  denied(as(A, `insert into public.submissions (user_id, title, medium, file_url)
    values ('${A}', 't', 'photography', '${SUB_PREFIX}${A}/../${B}/private-draft.pdf');`));
});

t2('submission medium is limited to the known list (blocks HTML reaching post meta)', () => {
  denied(as(A, `insert into public.submissions (user_id, title, medium, file_url)
    values ('${A}', 't', '<img src=x onerror=alert(1)>', '${SUB_PREFIX}${A}/c.jpg');`));
});

// ─── Community ───
t('visible community posts stay public', () => {
  assert.deepEqual(lines(as('anon', `select title from public.community_posts where id = '${VISIBLE}';`)), ['visible']);
});

t2('hidden community posts, their comments and likes are hidden from guests and other members', () => {
  assert.deepEqual(lines(as('anon', `select title from public.community_posts where id = '${HIDDEN}';`)), []);
  assert.deepEqual(lines(as(B, `select title from public.community_posts where id = '${HIDDEN}';`)), []);
  assert.deepEqual(lines(as('anon', `select body from public.community_comments where post_id = '${HIDDEN}';`)), []);
  assert.deepEqual(lines(as('anon', `select user_id from public.community_likes where post_id = '${HIDDEN}';`)), []);
});

t('author and admins still see a hidden community post', () => {
  assert.equal(lines(as(A, `select count(*) from public.community_posts where id = '${HIDDEN}';`))[0], '1');
  assert.equal(lines(as(ADMIN, `select count(*) from public.community_posts where id = '${HIDDEN}';`))[0], '1');
});

t('members cannot pin, unhide, edit, or delete others\' community posts', () => {
  denied(as(A, `insert into public.community_posts (user_id, image_url, sort_order)
    values ('${A}', '${COMMUNITY_PREFIX}${A}/n.jpg', 0);`));
  denied(as(A, `insert into public.community_posts (user_id, image_url)
    values ('${A}', 'https://evil.example/n.jpg');`));
  assert.deepEqual(lines(as(A, `update public.community_posts set is_hidden = false where id = '${HIDDEN}';`,
    `select is_hidden from public.community_posts where id = '${HIDDEN}';`)), ['t']);
  assert.deepEqual(lines(as(B, `delete from public.community_posts where id = '${VISIBLE}';`,
    `select count(*) from public.community_posts where id = '${VISIBLE}';`)), ['1']);
  assert.ok(as(A, `insert into public.community_posts (user_id, image_url)
    values ('${A}', '${COMMUNITY_PREFIX}${A}/new.jpg');`).ok);
});

// ─── Newsletter ───
t('newsletter list is admin-only', () => {
  assert.deepEqual(lines(as('anon', 'select email from public.newsletter_subscribers;')), []);
  assert.deepEqual(lines(as(A, 'select email from public.newsletter_subscribers;')), []);
  assert.equal(lines(as(ADMIN, 'select count(*) from public.newsletter_subscribers;'))[0], '1');
  denied(as('anon', `insert into public.newsletter_subscribers (email, source) values ('x@example.test', 'admin');`));
  denied(as('anon', `insert into public.newsletter_subscribers (email, user_id) values ('x@example.test', '${A}');`));
});

t2('guests and members cannot insert newsletter rows directly (only the Edge Function can)', () => {
  denied(as('anon', `insert into public.newsletter_subscribers (email) values ('new@example.test');`));
  denied(as(A, `insert into public.newsletter_subscribers (email) values ('new@example.test');`));
  denied(as('anon', `select public.newsletter_signup('new@example.test', 'iphash');`));
  denied(as(A, `select public.newsletter_signup('new@example.test', 'iphash');`));
  assert.equal(must(`select count(*) from public.newsletter_subscribers;`), '1');
});

t2('newsletter signup answers the same for new and existing emails, and is rate-limited per IP', () => {
  const r = as('service', `
select public.newsletter_signup('New@Example.test', 'ip1');
select public.newsletter_signup('someone@example.test', 'ip2');
select count(*) from public.newsletter_subscribers;`);
  assert.deepEqual(lines(r).filter(Boolean), ['2']);
  denied(as('service', `select public.newsletter_signup('not-an-email', 'ip1');`), '22023');
  denied(as('service', `select public.newsletter_signup('x' || g || '@example.test', 'ip1') from generate_series(1, 6) g;`), 'PT429');
  assert.ok(as('service', `select public.newsletter_signup('x' || g || '@example.test', 'ip1') from generate_series(1, 5) g;`).ok);
});

// ─── Rate limits ───
const comment = (who, n, extra = '') => `insert into public.comments (post_id, user_id, body${extra ? ', created_at' : ''})
  select '${POST}', '${who}', 'c' || g${extra ? `, ${extra}` : ''} from generate_series(1, ${n}) g;`;

t2('a member can post 20 comments in 10 minutes; the 21st is refused and nothing is added', () => {
  assert.deepEqual(lines(as(A, `${comment(A, 20)} select count(*) from public.comments where user_id = '${A}';`)), ['20']);
  const r = as(A, `${comment(A, 20)} ${comment(A, 1)}`);
  denied(r, 'PT429');
  assert.equal(must(`select count(*) from public.comments where user_id = '${A}';`), '0');
});

t2('one multi-row INSERT cannot exceed the comment cap', () => {
  denied(as(A, comment(A, 21)), 'PT429');
  denied(as(A, `insert into public.community_comments (post_id, user_id, body)
    select '${VISIBLE}', '${A}', 'c' || g from generate_series(1, 21) g;`), 'PT429');
  assert.equal(must(`select count(*) from public.comments where user_id = '${A}';`), '0');
  assert.equal(must(`select count(*) from public.community_comments where user_id = '${A}';`), '0');
});

t2('backdating created_at or deleting old comments does not reset the count', () => {
  denied(as(A, `${comment(A, 20, `'2000-01-01'`)} ${comment(A, 1, `'2000-01-01'`)}`), 'PT429');
  denied(as(A, `${comment(A, 20)} delete from public.comments where user_id = '${A}'; ${comment(A, 1)}`), 'PT429');
});

t('limits are per member: A at the cap does not block B', () => {
  assert.deepEqual(lines(as(A, `${comment(A, 20)}
set local role postgres;
select set_config('request.jwt.claims', '{"sub":"${B}","role":"authenticated","aal":"aal1"}', true) \\g /dev/null
set local role authenticated;
${comment(B, 1)}
select count(*) from public.comments where user_id = '${B}';`)), ['2']);
});

t2('community posts and submissions: at most 10 per member per day', () => {
  denied(as(A, `insert into public.community_posts (user_id, image_url)
    select '${A}', '${COMMUNITY_PREFIX}${A}/n' || g || '.jpg' from generate_series(1, 11) g;`), 'PT429');
  assert.ok(as(A, `insert into public.community_posts (user_id, image_url)
    select '${A}', '${COMMUNITY_PREFIX}${A}/n' || g || '.jpg' from generate_series(1, 10) g;`).ok);
  denied(as(A, `insert into public.submissions (user_id, title, medium, file_url)
    select '${A}', 't' || g, 'photography', '${SUB_PREFIX}${A}/s' || g || '.jpg' from generate_series(1, 11) g;`), 'PT429');
  assert.equal(must(`select count(*) from public.community_posts where user_id = '${A}';`), '2');
  assert.equal(must(`select count(*) from public.submissions where user_id = '${A}';`), '1');
});

t2('storage uploads are capped per bucket; the cap on one bucket does not block another', () => {
  denied(as(A, `insert into storage.objects (bucket_id, name, owner)
    select 'avatars', '${A}/a' || g || '.jpg', '${A}' from generate_series(1, 11) g;`), 'PT429');
  assert.ok(as(A, `insert into storage.objects (bucket_id, name, owner)
    select 'avatars', '${A}/a' || g || '.jpg', '${A}' from generate_series(1, 10) g;
    insert into storage.objects (bucket_id, name, owner) values ('community-images', '${A}/ok.jpg', '${A}');`).ok);
  denied(as(A, `insert into storage.objects (bucket_id, name, owner)
    select 'community-images', '${A}/c' || g || '.jpg', '${A}' from generate_series(1, 21) g;`), 'PT429');
  assert.equal(must(`select count(*) from storage.objects where bucket_id = 'avatars'
    or (bucket_id = 'community-images' and name ~ '/(c[0-9]+|ok)[.]jpg$');`), '0');
});

t2('the rate-limit log and settings are invisible to guests and members', () => {
  denied(as('anon', 'select * from app_private.rate_limits;'));
  denied(as(A, 'select * from app_private.rate_limit_events;'));
  denied(as(A, `delete from app_private.rate_limit_events;`));
  denied(as(A, `update app_private.rate_limits set max_count = 100000;`));
  denied(as(A, `select app_private.hit_rate_limit('comments', '${B}');`));
});

t('admins are not rate-limited', () => {
  assert.ok(as(ADMIN, comment(ADMIN, 25)).ok);
});

// ─── Privileged functions ───
t('admin RPCs reject guests and members', () => {
  denied(as('anon', `select public.admin_delete_user('${B}');`));
  const r = as(A, `select public.admin_delete_user('${B}');`);
  assert.equal(r.ok, false);
  assert.match(r.err, /Not allowed/);
  assert.equal(must(`select count(*) from auth.users where id = '${B}';`), '1');
  denied(as(A, 'select * from public.admin_list_profiles();'));
  denied(as(A, `select * from public.admin_profile_emails(array['${B}']::uuid[]);`));
  denied(as('anon', 'select * from public.admin_list_profiles();'));
  assert.equal(lines(as(ADMIN, `select email from public.admin_profile_emails(array['${B}']::uuid[]);`))[0], 'b@example.test');
});

// ─── Admin two-factor ───
const ADMIN_PASSWORD_ONLY = { id: ADMIN, aal: 'aal1' };

t2('an admin signed in with a password only (aal1) has no admin powers', () => {
  assert.deepEqual(lines(as(ADMIN_PASSWORD_ONLY, 'select public.is_admin();')), ['f']);
  // Denied writes leave the data unchanged.
  denied(as(ADMIN_PASSWORD_ONLY, `insert into public.posts (slug, type, title) values ('aal1-post', 'article', 'x');`));
  assert.deepEqual(lines(as(ADMIN_PASSWORD_ONLY, `update public.posts set title = 'defaced' where id = '${POST}';`,
    `select title from public.posts where id = '${POST}';`)), ['Public story']);
  assert.deepEqual(lines(as(ADMIN_PASSWORD_ONLY, `delete from public.comments where id = '${COMMENT_B}';`,
    `select count(*) from public.comments where id = '${COMMENT_B}';`)), ['1']);
  assert.deepEqual(lines(as(ADMIN_PASSWORD_ONLY, `update public.submissions set status = 'published' where id = '${SUB_A}';`,
    `select status from public.submissions where id = '${SUB_A}';`)), ['pending']);
  assert.deepEqual(lines(as(ADMIN_PASSWORD_ONLY, `update public.profiles set role = 'admin' where id = '${A}';`,
    `select role from public.profiles where id = '${A}';`)), ['member']);
  const r = as(ADMIN_PASSWORD_ONLY, `select public.admin_delete_user('${B}');`);
  assert.equal(r.ok, false);
  assert.equal(must(`select count(*) from auth.users where id = '${B}';`), '1');
  // Denied reads return nothing private.
  denied(as(ADMIN_PASSWORD_ONLY, 'select * from public.admin_list_profiles();'));
  denied(as(ADMIN_PASSWORD_ONLY, `select * from public.admin_profile_emails(array['${B}']::uuid[]);`));
  assert.deepEqual(lines(as(ADMIN_PASSWORD_ONLY, 'select email from public.newsletter_subscribers;')), []);
  assert.deepEqual(lines(as(ADMIN_PASSWORD_ONLY, 'select title from public.submissions;')), []);
  assert.deepEqual(lines(as(ADMIN_PASSWORD_ONLY, `select title from public.community_posts where id = '${HIDDEN}';`)), []);
  assert.deepEqual(lines(as(ADMIN_PASSWORD_ONLY, `select name from storage.objects where bucket_id = 'submissions';`)), []);
  denied(as(ADMIN_PASSWORD_ONLY, `insert into storage.objects (bucket_id, name, owner) values ('post-images', 'covers/aal1.jpg', '${ADMIN}');`));
});

t('two-factor alone does not make a member an admin', () => {
  assert.deepEqual(lines(as({ id: A, aal: 'aal2' }, 'select public.is_admin();')), ['f']);
  assert.deepEqual(lines(as({ id: A, aal: 'aal2' }, 'select title from public.submissions;')), ['A pending work']);
  assert.deepEqual(lines(as({ id: B, aal: 'aal2' }, 'select title from public.submissions;')), []);
});

t('an admin who passed two-factor (aal2) keeps admin powers', () => {
  assert.deepEqual(lines(as(ADMIN, 'select public.is_admin();')), ['t']);
  assert.deepEqual(lines(as(ADMIN, `update public.posts set title = 'Edited' where id = '${POST}' returning title;`)), ['Edited']);
});

// ─── Storage ───
t2('guests and other members cannot list private submission files', () => {
  assert.deepEqual(lines(as('anon', `select name from storage.objects where bucket_id = 'submissions';`)), []);
  assert.deepEqual(lines(as(B, `select name from storage.objects where bucket_id = 'submissions' and name like '${A}/%';`)), []);
  assert.deepEqual(lines(as(A, `select name from storage.objects where bucket_id = 'submissions' and name like '${B}/%';`)), []);
});

t2('submission owners and admins can still list / delete their files', () => {
  assert.deepEqual(lines(as(A, `select name from storage.objects where bucket_id = 'submissions';`)), [`${A}/cover.jpg`]);
  assert.equal(lines(as(ADMIN, `select count(*) from storage.objects where bucket_id = 'submissions';`))[0], '2');
  assert.deepEqual(lines(as(ADMIN, `delete from storage.objects where bucket_id = 'submissions' and name = '${B}/private-draft.pdf' returning name;`)),
    [`${B}/private-draft.pdf`]);
});

t2('guests cannot enumerate community images (including hidden posts\')', () => {
  assert.deepEqual(lines(as('anon', `select name from storage.objects where bucket_id = 'community-images';`)), []);
});

t('members upload only into their own folder and delete only their own files', () => {
  denied(as(A, `insert into storage.objects (bucket_id, name, owner) values ('submissions', '${B}/planted.jpg', '${A}');`));
  denied(as(A, `insert into storage.objects (bucket_id, name, owner) values ('post-images', 'covers/x.jpg', '${A}');`));
  assert.ok(as(A, `insert into storage.objects (bucket_id, name, owner) values ('submissions', '${A}/new.jpg', '${A}');`).ok);
  assert.deepEqual(lines(as(B, `delete from storage.objects where bucket_id = 'community-images' and name = '${A}/visible.jpg';`,
    `select count(*) from storage.objects where name = '${A}/visible.jpg';`)), ['1']);
  assert.deepEqual(lines(as(A, `delete from storage.objects where bucket_id = 'community-images' and name = '${A}/visible.jpg' returning name;`)),
    [`${A}/visible.jpg`]);
});

t2('buckets only accept media MIME types', () => {
  assert.deepEqual(lines(psql(`select id || '=' || array_to_string(allowed_mime_types, ',') from storage.buckets order by id;`)), [
    'avatars=image/*',
    'community-images=image/*',
    'post-images=image/*',
    'published-submissions=image/*,application/pdf,video/*',
    'submissions=image/*,application/pdf,video/*',
  ]);
});

t2('member uploads are private; only published copies are public', () => {
  assert.deepEqual(lines(psql(`select id || '=' || public from storage.buckets where id like '%submissions' order by id;`)), [
    'published-submissions=true',
    'submissions=false',
  ]);
});

t2('only admins can add, list, or delete published submission files', () => {
  must(`insert into storage.objects (bucket_id, name) values ('published-submissions', '${SUB_A}/cover.jpg');`);
  denied(as(A, `insert into storage.objects (bucket_id, name, owner) values ('published-submissions', 'x/fake.jpg', '${A}');`));
  denied(as('anon', `insert into storage.objects (bucket_id, name) values ('published-submissions', 'x/fake.jpg');`));
  assert.deepEqual(lines(as('anon', `select name from storage.objects where bucket_id = 'published-submissions';`)), []);
  assert.deepEqual(lines(as(A, `select name from storage.objects where bucket_id = 'published-submissions';`)), []);
  assert.deepEqual(lines(as(A, `delete from storage.objects where bucket_id = 'published-submissions';`,
    `select count(*) from storage.objects where bucket_id = 'published-submissions';`)), ['1']);
  assert.deepEqual(lines(as(ADMIN, `select name from storage.objects where bucket_id = 'published-submissions';`)), [`${SUB_A}/cover.jpg`]);
  assert.ok(as(ADMIN, `insert into storage.objects (bucket_id, name, owner) values ('published-submissions', '${SUB_A}/g1.jpg', '${ADMIN}');`).ok);
  assert.deepEqual(lines(as(ADMIN, `delete from storage.objects where bucket_id = 'published-submissions' and name = '${SUB_A}/cover.jpg' returning name;`)),
    [`${SUB_A}/cover.jpg`]);
});
