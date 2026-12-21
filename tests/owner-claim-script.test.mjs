import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const script = require('../scripts/set-owner-claim.js');
const { parseArgs, applyOwnerClaim, usage, loadAdmin } = script;

const originalConsole = { log: console.log, error: console.error };
let output = { log: [], error: [] };

test.beforeEach(() => {
  output = { log: [], error: [] };
  console.log = (...args) => output.log.push(args.map(String).join(' '));
  console.error = (...args) => output.error.push(args.map(String).join(' '));
});

test.afterEach(() => {
  console.log = originalConsole.log;
  console.error = originalConsole.error;
});

function fakeAuth(user, { hasRevoke = true } = {}) {
  const calls = { getUser: [], setCustomUserClaims: [], revokeRefreshTokens: [] };
  const auth = {
    async getUser(uid) {
      calls.getUser.push(uid);
      return typeof user === 'function' ? user(uid) : user;
    },
    async setCustomUserClaims(uid, claims) {
      calls.setCustomUserClaims.push({ uid, claims });
    },
  };
  if (hasRevoke) {
    auth.revokeRefreshTokens = async (uid) => { calls.revokeRefreshTokens.push(uid); };
  }
  return { auth, calls };
}

test('parseArgs grants, removes, handles help, env fallback and rejects invalid input', () => {
  const saved = process.env.OWNER_UID;
  delete process.env.OWNER_UID;
  try {
    assert.deepEqual(parseArgs(['uid-123']), { uid: 'uid-123', remove: false, help: false });
    assert.deepEqual(parseArgs(['uid-123', '--remove']), { uid: 'uid-123', remove: true, help: false });
    assert.deepEqual(parseArgs(['--revoke-owner', 'uid-123']), { uid: 'uid-123', remove: true, help: false });
    assert.deepEqual(parseArgs(['uid-123', '--revoke-owner']), { uid: 'uid-123', remove: true, help: false });
    assert.deepEqual(parseArgs(['--help']), { uid: '', remove: false, help: true });
    assert.equal(parseArgs(['-h', 'ignored-while-help']).help, true);
    assert.deepEqual(parseArgs(['--help', 'uid', 'extra']), { error: 'Unexpected extra argument.' });
    assert.deepEqual(parseArgs([]), { error: 'Owner Firebase UID is required.' });
    assert.deepEqual(parseArgs(['  ']), { error: 'Owner Firebase UID is required.' });
    assert.deepEqual(parseArgs(['uid with space']), { error: 'Owner Firebase UID is invalid.' });
    assert.deepEqual(parseArgs(['x'.repeat(129)]), { error: 'Owner Firebase UID is invalid.' });
    assert.deepEqual(parseArgs(['uid-1', 'uid-2']), { error: 'Unexpected extra argument.' });
    assert.deepEqual(parseArgs([' uid-1 ']), { uid: 'uid-1', remove: false, help: false });
    assert.deepEqual(parseArgs(null), { error: 'Owner Firebase UID is required.' });

    process.env.OWNER_UID = ' env-uid ';
    assert.deepEqual(parseArgs([]), { uid: 'env-uid', remove: false, help: false });
    assert.deepEqual(parseArgs(['arg-uid']), { uid: 'arg-uid', remove: false, help: false });
    process.env.OWNER_UID = 'bad uid';
    assert.deepEqual(parseArgs([]), { error: 'Owner Firebase UID is invalid.' });
    assert.deepEqual(parseArgs(['--help']), { uid: '', remove: false, help: true });
  } finally {
    if (saved === undefined) delete process.env.OWNER_UID;
    else process.env.OWNER_UID = saved;
  }
});

test('applyOwnerClaim sets strict owner: true while preserving unrelated claims and revoking refresh tokens', async () => {
  const { auth, calls } = fakeAuth({
    uid: 'uid-1',
    email: 'owner@example.com',
    customClaims: { staff: true, gymId: 'ironx', owner: false },
  });
  const res = await applyOwnerClaim(auth, 'uid-1');
  assert.deepEqual(calls.getUser, ['uid-1']);
  assert.deepEqual(calls.setCustomUserClaims, [{ uid: 'uid-1', claims: { staff: true, gymId: 'ironx', owner: true } }]);
  assert.deepEqual(calls.revokeRefreshTokens, ['uid-1']);
  assert.deepEqual(res, {
    uid: 'uid-1',
    email: 'owner@example.com',
    customClaims: { staff: true, gymId: 'ironx', owner: true },
    removed: false,
    refreshTokensRevoked: true,
  });
});

test('applyOwnerClaim removes only the owner claim and preserves other claims; empty claims become null', async () => {
  let fake = fakeAuth({ uid: 'uid-2', customClaims: { owner: true, staff: true } });
  let res = await applyOwnerClaim(fake.auth, 'uid-2', { remove: true });
  assert.deepEqual(fake.calls.setCustomUserClaims, [{ uid: 'uid-2', claims: { staff: true } }]);
  assert.deepEqual(fake.calls.revokeRefreshTokens, ['uid-2']);
  assert.equal(res.removed, true);
  assert.equal(res.email, '');
  assert.deepEqual(res.customClaims, { staff: true });

  fake = fakeAuth({ uid: 'uid-3', customClaims: { owner: true } });
  res = await applyOwnerClaim(fake.auth, 'uid-3', { remove: true });
  assert.deepEqual(fake.calls.setCustomUserClaims, [{ uid: 'uid-3', claims: null }]);

  fake = fakeAuth({ uid: 'uid-4', customClaims: null });
  res = await applyOwnerClaim(fake.auth, 'uid-4', { remove: true });
  assert.deepEqual(fake.calls.setCustomUserClaims, [{ uid: 'uid-4', claims: null }]);
  assert.deepEqual(fake.calls.revokeRefreshTokens, ['uid-4']);

  fake = fakeAuth({ uid: 'uid-5' });
  res = await applyOwnerClaim(fake.auth, 'uid-5');
  assert.deepEqual(fake.calls.setCustomUserClaims, [{ uid: 'uid-5', claims: { owner: true } }]);

  // Trims UID before calling Admin SDK.
  fake = fakeAuth({ uid: 'uid-6', customClaims: {} });
  await applyOwnerClaim(fake.auth, '  uid-6  ');
  assert.deepEqual(fake.calls.getUser, ['uid-6']);
  assert.deepEqual(fake.calls.setCustomUserClaims, [{ uid: 'uid-6', claims: { owner: true } }]);
  assert.deepEqual(fake.calls.revokeRefreshTokens, ['uid-6']);

  // Also works when revokeRefreshTokens is absent (still reports success for claims only).
  fake = fakeAuth({ uid: 'uid-7', customClaims: {} }, { hasRevoke: false });
  res = await applyOwnerClaim(fake.auth, 'uid-7');
  assert.equal(res.removed, false);
});

test('applyOwnerClaim rejects invalid auth instances and UIDs', async () => {
  const { auth } = fakeAuth({ uid: 'u', customClaims: {} });
  for (const badAuth of [null, undefined, {}, { getUser: async () => ({}) }, { setCustomUserClaims: async () => {} }]) {
    await assert.rejects(applyOwnerClaim(badAuth, 'u'), /Firebase Admin Auth instance is required/);
  }
  for (const uid of ['', '   ', null, undefined, 123, 'uid with space', 'line\nbreak']) {
    await assert.rejects(applyOwnerClaim(auth, uid), /Owner Firebase UID is required/);
  }
});

test('loadAdmin returns the SDK when available or throws a controlled install hint', () => {
  let admin;
  try {
    admin = loadAdmin();
  } catch (err) {
    assert.equal(err.code, 'IRONX_ADMIN_MISSING');
    assert.match(err.message, /npm install --prefix netlify\/functions/);
    return;
  }
  assert.equal(typeof admin.initializeApp, 'function');
  assert.equal(typeof admin.auth, 'function');
  assert.equal(typeof admin.credential.cert, 'function');
});

test('usage documents both grant/remove commands and credential inputs without real secrets', () => {
  const text = usage();
  assert.match(text, /node scripts\/set-owner-claim\.js <OWNER_FIREBASE_UID>/);
  assert.match(text, /--remove/);
  assert.match(text, /FIREBASE_SERVICE_ACCOUNT/);
  assert.match(text, /GOOGLE_APPLICATION_CREDENTIALS/);
  assert.match(text, /Never commit service-account files/);
});

test('main returns success/error codes for help, bad args and missing configuration without leaking env values', async () => {
  const saved = {
    OWNER_UID: process.env.OWNER_UID,
    FIREBASE_SERVICE_ACCOUNT: process.env.FIREBASE_SERVICE_ACCOUNT,
    GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
  };
  delete process.env.OWNER_UID;
  delete process.env.FIREBASE_SERVICE_ACCOUNT;
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  try {
    assert.equal(await script.main(['--help']), 0);
    assert.equal(output.log.join('\n').includes('Usage:'), true);

    output = { log: [], error: [] };
    assert.equal(await script.main([]), 1);
    assert.equal(output.error.join('\n').includes('Owner Firebase UID is required.'), true);

    output = { log: [], error: [] };
    assert.equal(await script.main(['bad uid']), 1);
    assert.equal(output.error.join('\n').includes('Owner Firebase UID is invalid.'), true);

    // Without firebase-admin installed, loadAdmin fails cleanly before credentials
    // are touched; if it is installed, no credentials configured fails cleanly.
    output = { log: [], error: [] };
    assert.equal(await script.main(['some-uid']), 1);
    const errText = output.error.join('\n');
    assert.equal(errText.includes('secret'), false);
    assert.match(errText, /firebase-admin is not installed|no credentials configured/);

    // A malformed service-account JSON never echoes its contents.
    process.env.FIREBASE_SERVICE_ACCOUNT = '{"private_key":"-----BEGIN PRIVATE KEY-----SECRET-MATERIAL","client_email":"x","project_id":"p"}';
    output = { log: [], error: [] };
    assert.equal(await script.main(['some-uid']), 1);
    assert.equal(output.error.join('\n').includes('SECRET-MATERIAL'), false);
    assert.equal(output.log.length, 0);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
