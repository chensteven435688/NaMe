// Turnstile CAPTCHA wiring for Supabase Auth. Uses a fake Turnstile and a fake Supabase client;
// nothing loads from Cloudflare or touches the live project.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const source = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const TEST_SITE_KEY = '1x00000000000000000000AA'; // Cloudflare's public always-pass test key

async function setup({ siteKey = '', authError = null, hostname = 'name.example' } = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><form id="f"><input name="e"><button type="submit">Go</button></form></body></html>', {
    url: 'https://name.example/account.html',
    runScripts: 'outside-only',
  });
  const w = dom.window;
  if (w.document.readyState !== 'complete') await new Promise((r) => w.addEventListener('load', r));

  const calls = { signIn: [], signUp: [], resend: [], render: 0, reset: 0, execute: 0 };
  let tokenCount = 0;
  w.turnstile = {
    render(host, opts) {
      calls.render += 1;
      host._opts = opts;
      host.appendChild(w.document.createElement('iframe'));
      return 'widget-1';
    },
    execute() {
      calls.execute += 1;
      const host = w.document.querySelector('.captcha-host');
      setTimeout(() => host._opts.callback(`token-${++tokenCount}`), 0);
    },
    reset() { calls.reset += 1; },
  };
  const result = () => (authError ? { data: {}, error: authError } : { data: { session: null, user: { id: 'u' } }, error: null });
  const sb = {
    auth: {
      signInWithPassword: async (args) => { calls.signIn.push(args); return result(); },
      signUp: async (args) => { calls.signUp.push(args); return result(); },
      resend: async (args) => { calls.resend.push(args); return { error: authError }; },
    },
  };
  w.eval(source('i18n.js') + '\nwindow.NaMeI18n = NaMeI18n;');
  w.NaMeSupabase = { getClient: () => sb, getUrl: () => 'https://project.supabase.example', getAuthRedirectUrl: () => 'https://name.example/auth/callback.html' };
  const captchaSource = source('captcha.js');
  assert.match(captchaSource, /const TURNSTILE_SITE_KEY = "[^"]*";/);
  assert.match(captchaSource, /const TURNSTILE_HOSTNAMES = \[[^\]]*\];/);
  w.eval(captchaSource
    .replace(/const TURNSTILE_SITE_KEY = "[^"]*";/, `const TURNSTILE_SITE_KEY = ${JSON.stringify(siteKey)};`)
    .replace(/const TURNSTILE_HOSTNAMES = \[[^\]]*\];/, `const TURNSTILE_HOSTNAMES = ${JSON.stringify([hostname])};`));
  w.eval(source('auth.js') + '\nwindow.NaMeAuth = NaMeAuth;');
  return { w, calls, form: w.document.getElementById('f') };
}

test('CAPTCHA stays off and sends nothing extra while no site key is set', async () => {
  const { w, calls, form } = await setup();
  assert.equal(w.NaMeCaptcha.isEnabled(), false);
  await w.NaMeAuth.register('a@example.test', 'longpassword', 'A', { captchaTarget: form });
  assert.equal(calls.signUp[0].options.captchaToken, undefined);
  await w.NaMeAuth.resendConfirmationEmail('a@example.test', { captchaTarget: form });
  assert.equal(calls.resend[0].options.captchaToken, undefined);
  assert.equal(calls.render, 0);
  assert.equal(w.document.querySelectorAll('script, .captcha-host').length, 0);
});

test('with a site key, sign-up, sign-in and resend each send a fresh single-use token', async () => {
  const { w, calls, form } = await setup({ siteKey: TEST_SITE_KEY });
  await w.NaMeAuth.register('a@example.test', 'longpassword', 'A', { captchaTarget: form });
  await assert.rejects(w.NaMeAuth.login('a@example.test', 'longpassword', { captchaTarget: form }));
  await w.NaMeAuth.resendConfirmationEmail('a@example.test', { captchaTarget: form });

  assert.equal(calls.signUp[0].options.captchaToken, 'token-1');
  assert.equal(calls.signIn[0].options.captchaToken, 'token-2');
  assert.equal(calls.resend[0].options.captchaToken, 'token-3');
  assert.equal(calls.render, 1, 'one widget per form');
  assert.equal(calls.reset, 2, 'widget reset before reusing it, since tokens are single-use');
  const host = form.querySelector('.captcha-host');
  assert.equal(host.nextElementSibling.type, 'submit', 'widget sits just above the submit button');
  assert.equal(host._opts.sitekey, TEST_SITE_KEY);
  assert.equal(host._opts.appearance, 'interaction-only');
});

test('a CAPTCHA rejection from Supabase shows a plain-language message', async () => {
  const { w, form } = await setup({ siteKey: TEST_SITE_KEY, authError: { message: 'captcha protection: request disallowed (timeout-or-duplicate)' } });
  const expected = w.NaMeI18n.t('en', 'authCaptchaFailed');
  assert.notEqual(expected, 'authCaptchaFailed');
  await assert.rejects(w.NaMeAuth.login('a@example.test', 'longpassword', { captchaTarget: form }), { message: expected });
  await assert.rejects(w.NaMeAuth.register('a@example.test', 'longpassword', 'A', { captchaTarget: form }), { message: expected });
  await assert.rejects(w.NaMeAuth.resendConfirmationEmail('a@example.test', { captchaTarget: form }), { message: expected });
});

test('every page that loads auth.js loads captcha.js first, and the error text exists in all languages', () => {
  const pages = fs.readdirSync(root).filter((f) => f.endsWith('.html')).concat(['auth/callback.html']);
  for (const page of pages) {
    const html = source(page);
    const authAt = html.indexOf('src="auth.js"');
    if (authAt === -1) continue;
    const captchaAt = html.indexOf('src="captcha.js"');
    assert.ok(captchaAt !== -1 && captchaAt < authAt, page);
  }
  for (const file of fs.readdirSync(path.join(root, 'locales'))) {
    assert.ok(JSON.parse(source(`locales/${file}`)).authCaptchaFailed, file);
  }
});

test('the deployed site key is a Turnstile site key, never a secret key', () => {
  const key = source('captcha.js').match(/const TURNSTILE_SITE_KEY = "([^"]*)";/)[1];
  assert.match(key, /^0x[0-9A-Za-z_-]{20,}$/);
  assert.doesNotMatch(source('captcha.js'), /0x[0-9A-Za-z_-]{30,}/, 'a secret key (longer) must never be committed');
});

test('CAPTCHA is skipped on hostnames the Turnstile widget does not allow', async () => {
  const { w, calls, form } = await setup({ siteKey: TEST_SITE_KEY, hostname: 'name-magazine.vercel.app' });
  assert.equal(w.location.hostname, 'name.example');
  assert.equal(w.NaMeCaptcha.isEnabled(), false);
  await w.NaMeAuth.register('a@example.test', 'longpassword', 'A', { captchaTarget: form });
  assert.equal(calls.signUp[0].options.captchaToken, undefined);
  assert.equal(calls.render, 0);
});

test('production hostname list matches the Cloudflare widget', () => {
  assert.match(source('captcha.js'), /const TURNSTILE_HOSTNAMES = \["name-magazine\.vercel\.app"\];/);
});
