// Subscribe page: signups go through the newsletter-subscribe Edge Function with a Turnstile token,
// never straight into the table, and the page says the same thing for new and existing addresses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const source = (name) => fs.readFileSync(path.join(root, name), 'utf8');

async function page(invokeResult) {
  const dom = new JSDOM(`<!doctype html><form id="subscribe-form"><input type="email"><button type="submit">Go</button></form>
    <p id="subscribe-status"></p>`, { url: 'https://name-magazine.vercel.app/subscribe.html', runScripts: 'outside-only' });
  const w = dom.window;
  if (w.document.readyState !== 'complete') await new Promise((resolve) => w.addEventListener('load', resolve));
  const calls = [];
  w.eval(source('i18n.js') + '\nwindow.NaMeI18n = NaMeI18n;');
  w.NaMeCaptcha = { getToken: async () => 'turnstile-token' };
  w.NaMeAuth = { getUser: () => null };
  w.NaMeSupabase = {
    getClient: () => ({
      functions: { invoke: async (name, opts) => { calls.push(['invoke', name, opts.body]); return invokeResult(opts.body); } },
      from: (table) => { calls.push(['from', table]); return { upsert: async () => ({}), insert: async () => ({}), update: () => ({ eq: async () => ({}) }) }; },
    }),
  };
  w.eval(source('subscribe.js'));
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  return { w, calls };
}

async function submit(w, email) {
  w.document.querySelector('input').value = email;
  w.document.getElementById('subscribe-form').dispatchEvent(new w.Event('submit', { cancelable: true }));
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  return w.document.getElementById('subscribe-status').textContent;
}

const httpError = (status, code) => ({ error: { context: { status, json: async () => ({ error: code }) } } });

test('signup calls the Edge Function with the Turnstile token and never writes the table', async () => {
  const { w, calls } = await page(() => ({ data: { ok: true }, error: null }));
  const msg = await submit(w, ' New@Example.test ');
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['invoke', 'newsletter-subscribe', { email: 'new@example.test', captchaToken: 'turnstile-token' }]]);
  assert.equal(msg, w.NaMeI18n.t('en', 'newsletterThanks'));
});

test('an address already on the list gets the same message as a new one', async () => {
  const { w } = await page(() => ({ data: { ok: true }, error: null }));
  assert.equal(await submit(w, 'someone@example.test'), await submit(w, 'brand-new@example.test'));
});

test('rate limits and CAPTCHA failures show friendly messages', async () => {
  let { w } = await page(() => httpError(429, 'rate_limited'));
  assert.equal(await submit(w, 'a@example.test'), w.NaMeI18n.t('en', 'newsletterRateLimited'));
  ({ w } = await page(() => httpError(400, 'captcha_failed')));
  assert.equal(await submit(w, 'a@example.test'), w.NaMeI18n.t('en', 'authCaptchaFailed'));
});
