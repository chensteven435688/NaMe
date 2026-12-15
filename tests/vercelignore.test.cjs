// Internal files stay off the public site, and the site never loads anything from them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const ignored = fs.readFileSync(path.join(root, '.vercelignore'), 'utf8')
  .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

test('.vercelignore keeps internal folders and notes off the deployment', () => {
  for (const entry of ['/server/', '/supabase/', '/tests/', '/scripts/', '/REFRESH-NOTES.md']) {
    assert.ok(ignored.includes(entry), entry);
  }
  // Anchored entries: the root-level supabase.js client must still deploy.
  assert.ok(!ignored.includes('supabase') && !ignored.includes('supabase*'));
});

test('no page or script loads a file from an ignored path', () => {
  const runtime = fs.readdirSync(root).filter((f) => /\.(html|js|css)$/.test(f))
    .concat(fs.readdirSync(path.join(root, 'auth')).map((f) => `auth/${f}`));
  const prefixes = ignored.map((e) => e.replace(/^\//, '').replace(/\/$/, ''));
  for (const file of runtime) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const m of text.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']|fetch\(\s*[`"']([^`"']+)[`"']/g)) {
      const url = m[1] || m[2];
      const clean = url.replace(/^(\.\.\/|\.\/|\/)+/, '');
      for (const prefix of prefixes) {
        assert.ok(!(clean === prefix || clean.startsWith(`${prefix}/`)), `${file} loads ${url}`);
      }
    }
  }
});
