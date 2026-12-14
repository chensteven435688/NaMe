// Content-Security-Policy: the policy in vercel.json allows exactly what the site loads, and pages
// keep no inline scripts or inline event handlers (which a script-restricting CSP would block).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const source = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const pages = [
  ...fs.readdirSync(root).filter((f) => f.endsWith('.html')),
  ...fs.readdirSync(path.join(root, 'auth')).filter((f) => f.endsWith('.html')).map((f) => `auth/${f}`),
];

const headers = JSON.parse(source('vercel.json')).headers.find((h) => h.source === '/(.*)').headers;
const header = (key) => headers.find((h) => h.key === key)?.value || '';
function directives(policy) {
  return Object.fromEntries(policy.split(';').map((d) => d.trim()).filter(Boolean)
    .map((d) => { const [name, ...values] = d.split(/\s+/); return [name, values]; }));
}
const csp = directives(header('Content-Security-Policy-Report-Only') || header('Content-Security-Policy'));
const allows = (directive, url) => (csp[directive] || csp['default-src']).some((src) =>
  src === "'self'" ? url.startsWith('/') || !/^https?:/.test(url) : src.endsWith('/') ? url.startsWith(src) : url === src || url.startsWith(`${src}/`) || url.startsWith(`${src}?`));

test('a script-restricting policy is shipped, without unsafe-inline or unsafe-eval for scripts', () => {
  assert.ok(csp['script-src'], 'script-src present');
  assert.ok(!csp['script-src'].includes("'unsafe-inline'"));
  assert.ok(!csp['script-src'].includes("'unsafe-eval'"));
  assert.deepEqual(csp['object-src'], ["'none'"]);
  assert.deepEqual(csp['base-uri'], ["'self'"]);
  // frame-ancestors is ignored in report-only mode, so the enforced header must keep it.
  assert.match(header('Content-Security-Policy'), /frame-ancestors 'none'/);
});

test('no page has inline scripts, inline event handlers, or javascript: URLs', () => {
  for (const page of pages) {
    const html = source(page);
    for (const tag of html.match(/<script\b[^>]*>/gi) || []) {
      if (/type="application\/ld\+json"/i.test(tag)) continue;
      assert.match(tag, /\bsrc="/, `${page}: inline ${tag}`);
    }
    assert.doesNotMatch(html, /<[a-z][^>]*\son[a-z]+\s*=/i, `${page}: inline event handler`);
    assert.doesNotMatch(html, /href\s*=\s*"\s*javascript:/i, `${page}: javascript: URL`);
  }
});

test('every external script on every page is allowed by script-src', () => {
  for (const page of pages) {
    for (const [, src] of source(page).matchAll(/<script\b[^>]*\bsrc="(https?:[^"]+)"/gi)) {
      assert.ok(allows('script-src', src), `${page}: ${src} blocked`);
    }
  }
});

test('scripts and frames the code injects are allowed (Turnstile, Instagram, video embeds)', () => {
  assert.ok(allows('script-src', source('captcha.js').match(/SCRIPT_URL = "([^"]+)"/)[1]));
  assert.ok(allows('script-src', 'https://www.instagram.com/embed.js'));
  assert.ok(allows('frame-src', 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x'));
  for (const frame of ['https://www.youtube-nocookie.com/embed/abc', 'https://player.vimeo.com/video/1']) {
    assert.ok(allows('frame-src', frame), frame);
  }
  assert.ok(!allows('script-src', 'https://cdn.jsdelivr.net/npm/evil-package@1.0.0/x.js'), 'jsdelivr is limited to the pinned package');
});

test('Supabase API, storage images and videos are allowed', () => {
  const sb = 'https://qmrjeljynsywqfisxygj.supabase.co';
  assert.ok(allows('connect-src', `${sb}/rest/v1/posts`));
  assert.ok(allows('connect-src', `${sb}/functions/v1/newsletter-subscribe`));
  assert.ok(allows('img-src', `${sb}/storage/v1/object/public/post-images/a.jpg`));
  assert.ok(allows('media-src', `${sb}/storage/v1/object/public/post-images/a.mp4`));
});
