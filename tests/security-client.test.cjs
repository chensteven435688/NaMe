// Client-side security regressions: return-URL handling, URL scheme checks, story HTML cleaning,
// and inert HTML-to-text helpers. Fabricated data only; nothing touches the live backend.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const source = (name) => fs.readFileSync(path.join(root, name), 'utf8');

// Scripts are evaluated after the empty test page has loaded, so their page-boot handlers
// (DOMContentLoaded) never run against missing markup; only the functions under test are used.
async function load(url, files) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url, runScripts: 'outside-only' });
  const w = dom.window;
  if (w.document.readyState !== 'complete') await new Promise((resolve) => w.addEventListener('load', resolve));
  w.eval(source('i18n.js') + '\nwindow.NaMeI18n = NaMeI18n;');
  for (const [file, expose] of files) w.eval(source(file) + (expose ? `\nwindow.${expose} = ${expose};` : ''));
  return w;
}

const returnUrl = async (value) => {
  const w = await load(`https://name.example/account.html?return=${encodeURIComponent(value)}`,
    [['base.js'], ['auth.js', 'NaMeAuth']]);
  return w.NaMeAuth.getReturnUrl();
};

test('?return= keeps same-site paths', async () => {
  assert.equal(await returnUrl('/profile.html'), '/profile.html');
  assert.equal(await returnUrl('post.html?slug=a#comments'), '/post.html?slug=a#comments');
  assert.equal(await returnUrl('https://name.example/community.html'), '/community.html');
});

test('?return= never sends the user to another site', async () => {
  for (const attack of [
    '//evil.example', '/\\evil.example', '\\\\evil.example', '/\t/evil.example', '\t//evil.example',
    '/\t\\evil.example', '/\n/evil.example', 'https://evil.example/', 'javascript:alert(1)', 'java\tscript:alert(1)',
  ]) {
    const result = await returnUrl(attack);
    assert.equal(new URL(result, 'https://name.example/').origin, 'https://name.example', `${JSON.stringify(attack)} → ${result}`);
  }
});

test('story HTML keeps formatting but drops script-capable markup', async () => {
  const w = await load('https://name.example/post.html?slug=x', [['base.js'], ['auth.js', 'NaMeAuth'], ['post.js']]);
  const html = w.formatStoryCopy([
    '<p>Hello <strong>world</strong> <a href="https://ok.example/" target="_blank">ok</a></p>',
    '<img src="x" onerror="alert(1)">',
    '<a href="javascript:alert(1)">bad</a><a href="java&#9;script:alert(1)">bad2</a>',
    '<svg onload="alert(1)"><a href="javascript:alert(2)">x</a></svg>',
    '<form action="https://evil.example"><input name="password"></form>',
    '<iframe srcdoc="<script>alert(1)</script>"></iframe><meta http-equiv="refresh" content="0;url=https://evil.example">',
    '<p><a href="mailto:editor@example.test">mail</a></p>',
  ].join(''));
  const doc = new w.DOMParser().parseFromString(html, 'text/html');
  assert.match(html, /<strong>world<\/strong>/);
  assert.equal(doc.querySelector('a[href="https://ok.example/"]').getAttribute('rel'), 'noopener noreferrer');
  assert.ok(doc.querySelector('a[href="mailto:editor@example.test"]'));
  assert.equal(doc.querySelectorAll('svg, form, input, iframe, meta, script').length, 0);
  for (const el of doc.querySelectorAll('*')) {
    for (const attr of el.attributes) {
      assert.ok(!/^on/i.test(attr.name), `${el.tagName} kept ${attr.name}`);
      assert.ok(!/script:/i.test(attr.value.replace(/\s/g, '')), `${el.tagName} kept ${attr.name}=${attr.value}`);
    }
  }
});

test('media URL helpers reject control-character scheme tricks', async () => {
  const w = await load('https://name.example/post.html', [['base.js'], ['auth.js', 'NaMeAuth'], ['post.js']]);
  assert.equal(w.safeMediaUrl('https://cdn.example/a.jpg'), 'https://cdn.example/a.jpg');
  assert.equal(w.safeMediaUrl('/images/hero/hero-1.png'), '/images/hero/hero-1.png');
  assert.equal(w.safeMediaUrl('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
  for (const bad of ['javascript:alert(1)', 'java\tscript:alert(1)', 'java\nscript:alert(1)', ' JaVaScRiPt:alert(1)', 'data:text/html,<script>', 'vbscript:x']) {
    assert.equal(w.safeMediaUrl(bad), '', JSON.stringify(bad));
  }
});

test('homepage text extraction parses post body and meta in an inert document', async () => {
  const w = await load('https://name.example/', [['base.js'], ['auth.js', 'NaMeAuth']]);
  w.eval(source('main.js'));
  // JSDOM never loads images, so assert the precondition instead: markup must not be parsed through
  // the live document (a detached <div>'s <img onerror> still fires in real browsers).
  const create = w.document.createElement;
  w.document.createElement = () => { throw new Error('parsed HTML through the live document'); };
  try {
    assert.equal(w.stripHtml('<b>Studio</b> <img src="x" onerror="alert(1)">notes'), 'Studio notes');
    assert.equal(JSON.stringify(w.storyLines('<p>one</p>\n<img src="x" onerror="alert(1)"><p>two</p>')), '["one","two"]');
  } finally {
    w.document.createElement = create;
  }
});
