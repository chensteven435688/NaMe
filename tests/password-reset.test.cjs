// "Forgot password": request form on account.html (Turnstile token, same answer for any email),
// recovery hand-off in auth/callback, and the set-new-password page. Fake Supabase client only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const source = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const ticks = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const plain = (v) => JSON.parse(JSON.stringify(v));

async function pageFrom(file, url) {
  const html = source(file).replace(/<script[\s\S]*?<\/script>/g, '');
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  const w = dom.window;
  if (w.document.readyState !== 'complete') await new Promise((r) => w.addEventListener('load', r));
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  w.eval(source('i18n.js') + '\nwindow.NaMeI18n = NaMeI18n;');
  return w;
}

function fakeAuth(overrides = {}) {
  const calls = [];
  const auth = {
    getSession: async () => ({ data: { session: null }, error: null }),
    getUser: async () => ({ data: { user: null }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    resetPasswordForEmail: async (email, opts) => { calls.push(['reset', email, opts]); return { data: {}, error: null }; },
    ...overrides,
  };
  return { auth, calls };
}

async function accountPage(resetResult) {
  const w = await pageFrom('account.html', 'https://name-magazine.vercel.app/account.html');
  const { auth, calls } = fakeAuth(resetResult ? { resetPasswordForEmail: async (email, opts) => { calls.push(['reset', email, opts]); return resetResult; } } : {});
  w.NaMeSupabase = { getClient: () => ({ auth, from: () => ({}) }), getAuthRedirectUrl: () => 'https://name-magazine.vercel.app/auth/callback.html', getUrl: () => 'https://project.supabase.example' };
  w.NaMeCaptcha = { isEnabled: () => true, getToken: async () => 'turnstile-token' };
  w.eval(source('auth.js') + '\nwindow.NaMeAuth = NaMeAuth;');
  w.eval(source('auth-page.js'));
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  await ticks();
  return { w, calls };
}

async function requestReset(w, email) {
  w.document.querySelector('#auth-login-form [data-login-email]').value = email;
  w.document.querySelector('[data-auth-forgot]').click();
  w.document.getElementById('auth-reset-form').dispatchEvent(new w.Event('submit', { cancelable: true }));
  await ticks();
  return w.document.getElementById('auth-error').textContent;
}

test('"Forgot password?" opens the reset form with the typed email and sends a Turnstile token', async () => {
  const { w, calls } = await accountPage();
  const msg = await requestReset(w, 'member@example.test');
  assert.equal(w.document.getElementById('auth-reset-form').classList.contains('is-hidden'), false);
  assert.equal(w.document.getElementById('auth-login-form').classList.contains('is-hidden'), true);
  assert.deepEqual(plain(calls), [['reset', 'member@example.test', {
    redirectTo: 'https://name-magazine.vercel.app/auth/callback.html', captchaToken: 'turnstile-token' }]]);
  assert.equal(msg, w.NaMeI18n.t('en', 'authResetSent'));
});

test('the reset form says the same thing whether or not the email has an account', async () => {
  const known = await accountPage({ data: {}, error: null });
  const unknown = await accountPage({ data: null, error: { status: 400, code: 'user_not_found', message: 'User not found' } });
  assert.equal(await requestReset(known.w, 'member@example.test'), await requestReset(unknown.w, 'nobody@example.test'));
});

test('CAPTCHA and rate-limit failures are reported', async () => {
  let { w } = await accountPage({ data: null, error: { status: 429, message: 'email rate limit exceeded' } });
  assert.equal(await requestReset(w, 'a@example.test'), w.NaMeI18n.t('en', 'authResetRateLimited'));
  ({ w } = await accountPage({ data: null, error: { status: 400, message: 'captcha protection: request disallowed' } }));
  assert.equal(await requestReset(w, 'a@example.test'), w.NaMeI18n.t('en', 'authCaptchaFailed'));
});

test('supabase.js remembers a PASSWORD_RECOVERY sign-in for this tab only', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://name-magazine.vercel.app/auth/callback.html', runScripts: 'outside-only' });
  const w = dom.window;
  let listener;
  w.supabase = { createClient: () => ({ auth: { onAuthStateChange: (fn) => { listener = fn; } } }) };
  w.eval(source('supabase.js') + '\nwindow.NaMeSupabase = NaMeSupabase;');
  assert.equal(w.NaMeSupabase.isPasswordRecovery(), false);
  listener('SIGNED_IN', {});
  assert.equal(w.NaMeSupabase.isPasswordRecovery(), false);
  listener('PASSWORD_RECOVERY', {});
  assert.equal(w.NaMeSupabase.isPasswordRecovery(), true);
  w.NaMeSupabase.clearPasswordRecovery();
  assert.equal(w.NaMeSupabase.isPasswordRecovery(), false);
});

async function resetPage({ session = true, recovery = true, updateResults = [{ error: null }] } = {}) {
  const w = await pageFrom('auth/reset-password.html', 'https://name-magazine.vercel.app/auth/reset-password.html');
  const calls = [];
  const auth = {
    getSession: async () => ({ data: { session: session ? { user: { id: 'u1' } } : null } }),
    updateUser: async (attrs) => { calls.push(['updateUser', attrs]); return updateResults.shift() || { error: null }; },
    signOut: async (opts) => { calls.push(['signOut', opts]); return { error: null }; },
    mfa: {
      listFactors: async () => ({ data: { totp: [{ id: 'f1' }] }, error: null }),
      challengeAndVerify: async (args) => { calls.push(['mfa', args]); return { error: null }; },
    },
  };
  let recovering = recovery;
  w.NaMeSupabase = { getClient: () => ({ auth }), isPasswordRecovery: () => recovering, clearPasswordRecovery: () => { recovering = false; calls.push(['clearRecovery']); } };
  w.eval(source('auth/reset-password.js'));
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  await ticks();
  return { w, calls, form: w.document.getElementById('reset-form') };
}

async function save(w, form, pw, confirm = pw, code = '') {
  form.elements.newPassword.value = pw;
  form.elements.confirmPassword.value = confirm;
  form.elements.mfaCode.value = code;
  form.dispatchEvent(new w.Event('submit', { cancelable: true }));
  await ticks();
  return w.document.getElementById('reset-message').textContent;
}

test('without a recovery session the page offers a new link and no form', async () => {
  for (const opts of [{ session: false }, { recovery: false }]) {
    const { w, form, calls } = await resetPage(opts);
    assert.ok(form.classList.contains('is-hidden'));
    assert.ok(!w.document.getElementById('reset-link').classList.contains('is-hidden'));
    assert.equal(w.document.getElementById('reset-message').textContent, w.NaMeI18n.t('en', 'resetExpired'));
    assert.match(w.document.getElementById('reset-link').href, /account\.html\?tab=reset$/);
    assert.deepEqual(calls, []);
  }
});

test('a new password is saved, then every session is signed out', async () => {
  const { w, form, calls } = await resetPage();
  assert.equal(await save(w, form, 'short'), w.NaMeI18n.t('en', 'resetTooShort'));
  assert.equal(await save(w, form, 'long-enough-1', 'long-enough-2'), w.NaMeI18n.t('en', 'resetMismatch'));
  assert.deepEqual(calls, [], 'nothing sent for invalid input');
  assert.equal(await save(w, form, 'long-enough-1'), w.NaMeI18n.t('en', 'resetDone'));
  assert.deepEqual(plain(calls), [['updateUser', { password: 'long-enough-1' }], ['clearRecovery'], ['signOut', { scope: 'global' }]]);
  assert.ok(form.classList.contains('is-hidden'));
});

test('an account with two-factor sign-in enters its code before the password changes', async () => {
  const { w, form, calls } = await resetPage({ updateResults: [{ error: { code: 'insufficient_aal', message: 'AAL2 session is required' } }, { error: null }] });
  assert.equal(await save(w, form, 'long-enough-1'), w.NaMeI18n.t('en', 'resetMfaNeeded'));
  assert.ok(!w.document.getElementById('reset-mfa').classList.contains('is-hidden'));
  assert.equal(await save(w, form, 'long-enough-1', 'long-enough-1', '123 456'), w.NaMeI18n.t('en', 'resetDone'));
  assert.deepEqual(plain(calls.map((c) => c[0])), ['updateUser', 'mfa', 'updateUser', 'clearRecovery', 'signOut']);
  assert.deepEqual(plain(calls[1][1]), { factorId: 'f1', code: '123456' });
});

test('every reset string exists in all 8 locales', () => {
  const keys = ['authForgotLink', 'authResetIntro', 'authResetSend', 'authResetBack', 'authResetSent', 'authResetRateLimited',
    'authResetUnavailable', 'authResetFailed', 'resetPageTitle', 'resetPageDescription', 'resetPageIntro', 'resetNewPassword',
    'resetConfirmPassword', 'resetSaveBtn', 'resetTooShort', 'resetMismatch', 'resetMfaNeeded', 'resetSamePassword',
    'resetFailed', 'resetDone', 'resetExpired', 'resetRequestNew', 'resetGoLogin'];
  for (const lang of ['en', 'ko', 'it', 'fr', 'es', 'ja', 'zh-Hans', 'zh-Hant']) {
    const pack = JSON.parse(source(`locales/${lang}.json`));
    for (const key of keys) assert.ok(pack[key]?.trim(), `${lang}.${key}`);
  }
  assert.match(source('i18n.js'), /"resetGoLogin": "前往登入"/, 'i18n.js rebuilt from locales/');
});

async function callbackPage({ recovery }) {
  const w = await pageFrom('auth/callback.html', 'https://name-magazine.vercel.app/auth/callback.html');
  const calls = [];
  w.NaMeAuth = { refresh: async () => {}, isLoggedIn: () => true, logout: async () => { calls.push('logout'); } };
  w.NaMeSupabase = { isPasswordRecovery: () => recovery };
  w.eval(source('auth/callback.js').replace(/location\.replace\(/g, 'window.__replace('));
  w.__replace = (url) => calls.push(`replace:${url}`);
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  await new Promise((r) => setTimeout(r, 120));
  return calls;
}

test('auth/callback sends a reset link to the new-password page and keeps its session', async () => {
  assert.deepEqual(await callbackPage({ recovery: true }), ['replace:reset-password.html']);
  assert.deepEqual(await callbackPage({ recovery: false }), ['logout'], 'email confirmation links behave as before');
});
