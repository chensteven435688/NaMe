// Private submission files: signed links for viewers, public copies only at publish time.
// Fake Supabase client; nothing touches the live project.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const source = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const URL_BASE = 'https://project.supabase.example';
const OWNER = '00000000-0000-4000-8000-00000000000a';
const OTHER = '00000000-0000-4000-8000-00000000000b';
const SUB_ID = '20000000-0000-4000-8000-000000000001';
const pub = (bucket, p) => `${URL_BASE}/storage/v1/object/public/${bucket}/${p}`;

const submissionRow = () => ({
  id: SUB_ID,
  user_id: OWNER,
  title: 'Night walk',
  medium: 'photography',
  description: 'Shot on film.',
  file_url: pub('submissions', `${OWNER}/cover.jpg`),
  file_name: 'cover.jpg',
  file_mime: 'image/jpeg',
  body_files: [
    { url: pub('submissions', `${OWNER}/g1.jpg`), name: 'g1.jpg', mime: 'image/jpeg' },
    { url: pub('submissions', `${OTHER}/theirs.jpg`), name: 'theirs.jpg', mime: 'image/jpeg' },
  ],
  status: 'pending',
  created_at: '2026-12-01T00:00:00Z',
});

async function setup({ role = 'admin' } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://name.example/admin.html', runScripts: 'outside-only' });
  const w = dom.window;
  if (w.document.readyState !== 'complete') await new Promise((r) => w.addEventListener('load', r));

  const log = { queries: [], copies: [], signed: [], removed: [] };
  const respond = (q) => {
    const op = (name) => q.ops.find(([n]) => n === name);
    if (q.table === 'profiles') return { data: { id: OWNER, display_name: 'Tester', role }, error: null };
    if (q.table === 'submissions' && op('update')) {
      return { data: { ...submissionRow(), status: 'published', post_id: 'post-1', profiles: { id: OWNER, display_name: 'Tester' } }, error: null };
    }
    if (q.table === 'submissions') {
      return op('single') ? { data: submissionRow(), error: null } : { data: [submissionRow()], error: null };
    }
    if (q.table === 'posts' && op('insert')) return { data: { id: 'post-1', slug: 'night-walk', type: 'article', title: 'Night walk' }, error: null };
    if (q.table === 'posts' && op('maybeSingle')) return { data: null, error: null };
    if (q.table === 'posts' && op('delete')) return { error: null };
    if (q.table === 'posts' && op('single')) {
      return { data: { image_url: pub('published-submissions', `${SUB_ID}/cover.jpg`), video_url: null }, error: null };
    }
    return { data: null, error: null };
  };
  const from = (table) => {
    const q = { table, ops: [] };
    log.queries.push(q);
    const builder = new Proxy({}, {
      get(_t, prop) {
        if (prop === 'then') return (ok, ko) => Promise.resolve(respond(q)).then(ok, ko);
        return (...args) => { q.ops.push([prop, args]); return builder; };
      },
    });
    return builder;
  };
  const sb = {
    from,
    rpc: async (name) => ({ data: name === 'my_role' ? role : [], error: null }),
    auth: {
      signInWithPassword: async () => ({ data: { session: { user: { id: OWNER, email: 'a@example.test' } } }, error: null }),
      getUser: async () => ({ data: { user: null } }),
    },
    storage: {
      from: (bucket) => ({
        getPublicUrl: (p) => ({ data: { publicUrl: pub(bucket, p) } }),
        copy: async (src, dst, opts) => { log.copies.push({ bucket, src, dst, dest: opts?.destinationBucket }); return { data: {}, error: null }; },
        createSignedUrls: async (paths, seconds) => {
          log.signed.push({ bucket, paths, seconds });
          return { data: paths.map((p) => ({ path: p, signedUrl: `${URL_BASE}/storage/v1/object/sign/${bucket}/${p}?token=t` })), error: null };
        },
        remove: async (paths) => { log.removed.push({ bucket, paths }); return { error: null }; },
      }),
    },
  };
  w.eval(source('i18n.js') + '\nwindow.NaMeI18n = NaMeI18n;');
  w.NaMeSupabase = { getClient: () => sb, getUrl: () => URL_BASE, getAuthRedirectUrl: () => '' };
  w.eval(source('auth.js') + '\nwindow.NaMeAuth = NaMeAuth;');
  await w.NaMeAuth.login('a@example.test', 'longpassword');
  return { w, log };
}

test('members see their own submission files through short-lived signed links', async () => {
  const { w, log } = await setup({ role: 'member' });
  const { submissions } = await w.NaMeAuth.fetchMySubmissions();
  const [s] = submissions;
  assert.match(s.fileUrl, /\/object\/sign\/submissions\/.*cover\.jpg\?token=/);
  assert.match(s.bodyFiles[0].url, /\/object\/sign\/submissions\/.*g1\.jpg\?token=/);
  assert.equal(log.signed[0].bucket, 'submissions');
  assert.equal(log.signed[0].seconds, 3600);
  assert.ok(!JSON.stringify(submissions).includes('/object/public/submissions/'));
});

test('admin review list also uses signed links', async () => {
  const { w } = await setup();
  const { submissions } = await w.NaMeAuth.fetchAdminSubmissions();
  assert.match(submissions[0].fileUrl, /\/object\/sign\/submissions\//);
});

test('publishing copies only the submitter\'s files to the public bucket and the post uses the copies', async () => {
  const { w, log } = await setup();
  const { submission } = await w.NaMeAuth.publishSubmission(SUB_ID, { type: 'article' });

  assert.deepEqual(log.copies.map((c) => [c.bucket, c.src, c.dest, c.dst]), [
    ['submissions', `${OWNER}/cover.jpg`, 'published-submissions', `${SUB_ID}/cover.jpg`],
    ['submissions', `${OWNER}/g1.jpg`, 'published-submissions', `${SUB_ID}/g1.jpg`],
  ]);
  const insert = log.queries.find((q) => q.table === 'posts' && q.ops.some(([n]) => n === 'insert'));
  const post = insert.ops.find(([n]) => n === 'insert')[1][0];
  assert.equal(post.image_url, pub('published-submissions', `${SUB_ID}/cover.jpg`));
  assert.match(post.body, new RegExp(`published-submissions/${SUB_ID}/g1\\.jpg`));
  assert.ok(!post.body.includes('/submissions/' + OTHER), 'another member\'s file never reaches the post');
  assert.ok(!JSON.stringify(post).includes('/object/public/submissions/'), 'post never points at the private bucket');
  assert.match(submission.fileUrl, /\/object\/sign\/submissions\//);
});

test('deleting a post removes its published submission copy', async () => {
  const { w, log } = await setup();
  await w.NaMeAuth.deletePost('post-1');
  assert.equal(JSON.stringify(log.removed), JSON.stringify([{ bucket: 'published-submissions', paths: [`${SUB_ID}/cover.jpg`] }]));
});
