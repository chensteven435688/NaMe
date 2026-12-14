// Admin two-factor screen: who sees the dashboard, who is asked for a code, and enrollment.
// Uses admin.html's real markup with a fake Supabase MFA API; nothing touches the live backend.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const source = (name) => fs.readFileSync(path.join(root, name), 'utf8');

function fakeMfa({ level = 'aal1', verified = [], unverified = [], goodCode = '123456' } = {}) {
  const calls = [];
  const state = { level, verified: [...verified], unverified: [...unverified] };
  const mfa = {
    async getAuthenticatorAssuranceLevel() { return { data: { currentLevel: state.level, nextLevel: state.verified.length ? 'aal2' : 'aal1' }, error: null }; },
    async listFactors() {
      const all = [...state.verified.map((f) => ({ ...f, factor_type: 'totp', status: 'verified' })),
        ...state.unverified.map((f) => ({ ...f, factor_type: 'totp', status: 'unverified' }))];
      return { data: { all, totp: all.filter((f) => f.status === 'verified'), phone: [] }, error: null };
    },
    async unenroll({ factorId }) { calls.push(['unenroll', factorId]); state.unverified = state.unverified.filter((f) => f.id !== factorId); return { error: null }; },
    async enroll(opts) {
      calls.push(['enroll', opts.factorType]);
      state.unverified.push({ id: 'new-factor' });
      return { data: { id: 'new-factor', totp: { qr_code: 'data:image/svg+xml;utf-8,<svg/>', secret: 'SECRETKEY' } }, error: null };
    },
    async challengeAndVerify({ factorId, code }) {
      calls.push(['verify', factorId, code]);
      if (code !== goodCode) return { error: { message: 'Invalid TOTP code entered' } };
      state.level = 'aal2';
      state.verified.push({ id: factorId });
      state.unverified = state.unverified.filter((f) => f.id !== factorId);
      return { error: null };
    },
  };
  return { mfa, calls, state };
}

async function boot({ role = 'admin', mfa }) {
  const html = source('admin.html').replace(/<script[\s\S]*?<\/script>/g, '');
  const dom = new JSDOM(html, { url: 'https://name.example/admin.html', runScripts: 'outside-only' });
  const w = dom.window;
  if (w.document.readyState !== 'complete') await new Promise((resolve) => w.addEventListener('load', resolve));
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  w.eval(source('i18n.js') + '\nwindow.NaMeI18n = NaMeI18n;');
  w.NaMeSupabase = { getClient: () => ({ auth: { mfa: mfa.mfa } }) };
  w.NaMeAuth = {
    usesSupabase: () => true,
    isAdmin: () => role === 'admin',
    getUser: () => ({ id: 'u1', email: 'admin@example.test', displayName: 'Admin', role }),
    refresh: async () => {}, initAuthModal() {}, initUI() {}, onChange() {}, logout: async () => {},
  };
  w.eval(source('admin-mfa.js'));
  w.eval(source('admin-common.js') + '\nwindow.NaMeAdmin = NaMeAdmin;');
  return w;
}

const visible = (w, id) => !w.document.getElementById(id).classList.contains('is-hidden');
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function submitCode(w, code) {
  w.document.getElementById('admin-mfa-code').value = code;
  w.document.getElementById('admin-mfa-form').dispatchEvent(new w.Event('submit', { cancelable: true }));
  for (let i = 0; i < 5; i++) await tick();
}

test('an admin with an authenticator must enter a code before the dashboard opens', async () => {
  const mfa = fakeMfa({ verified: [{ id: 'f1' }] });
  const w = await boot({ mfa });
  const opened = w.NaMeAdmin.init();
  for (let i = 0; i < 5; i++) await tick();
  assert.ok(visible(w, 'admin-mfa'));
  assert.ok(!visible(w, 'admin-app'));
  assert.equal(w.document.getElementById('admin-mfa-enroll').hidden, true);

  await submitCode(w, '000000');
  assert.ok(!visible(w, 'admin-app'), 'a wrong code must not open the dashboard');
  assert.equal(w.document.getElementById('admin-mfa-status').hidden, false);

  await submitCode(w, '123456');
  assert.equal(await opened, true);
  assert.ok(visible(w, 'admin-app'));
  assert.ok(!visible(w, 'admin-mfa'));
  assert.deepEqual(mfa.calls.filter((c) => c[0] === 'verify').map((c) => c[1]), ['f1', 'f1']);
});

test('an admin without an authenticator is walked through enrollment first', async () => {
  const mfa = fakeMfa({ unverified: [{ id: 'stale' }] });
  const w = await boot({ mfa });
  const opened = w.NaMeAdmin.init();
  for (let i = 0; i < 8; i++) await tick();
  assert.ok(visible(w, 'admin-mfa'));
  assert.equal(w.document.getElementById('admin-mfa-enroll').hidden, false);
  assert.equal(w.document.getElementById('admin-mfa-secret').textContent, 'SECRETKEY');
  assert.match(w.document.getElementById('admin-mfa-qr').src, /^data:image\/svg\+xml/);
  assert.deepEqual(mfa.calls.slice(0, 2), [['unenroll', 'stale'], ['enroll', 'totp']]);

  await submitCode(w, '123 456');
  assert.equal(await opened, true);
  assert.ok(visible(w, 'admin-app'));
});

test('an admin already at aal2 goes straight in; members never see the two-factor screen', async () => {
  const w = await boot({ mfa: fakeMfa({ level: 'aal2', verified: [{ id: 'f1' }] }) });
  assert.equal(await w.NaMeAdmin.init(), true);
  assert.ok(visible(w, 'admin-app'));

  const m = await boot({ role: 'member', mfa: fakeMfa() });
  assert.equal(await m.NaMeAdmin.init(), false);
  assert.ok(!visible(m, 'admin-mfa'));
  assert.ok(!visible(m, 'admin-app'));
  assert.ok(visible(m, 'admin-gate'));
});
