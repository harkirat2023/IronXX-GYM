import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractBearerToken, isOwnerClaims, OWNER_CLAIM } = require('../netlify/lib/auth.js');
const { parseServiceAccount, isConfigError, getDb, getAuth } = require('../netlify/lib/firebase-admin.js');

const TOKEN = 'aaaaaaaaaa.bbbbbbbbbb.cccccccccc';

test('extractBearerToken accepts a well-formed Firebase ID token', () => {
  assert.equal(extractBearerToken({ headers: { authorization: `Bearer ${TOKEN}` } }), TOKEN);
  assert.equal(extractBearerToken({ headers: { Authorization: `bearer ${TOKEN}` } }), TOKEN);
  assert.equal(extractBearerToken({ headers: { AUTHORIZATION: `Bearer   ${TOKEN}` } }), TOKEN);
  // Header name lookup is case-insensitive.
  assert.equal(extractBearerToken({ headers: { AuThOrIzAtIoN: `Bearer ${TOKEN}` } }), TOKEN);
  // A 4096-character token is accepted.
  const maxToken = `${'a'.repeat(1364)}.${'b'.repeat(1364)}.${'c'.repeat(1366)}`;
  assert.equal(maxToken.length, 4096);
  assert.equal(extractBearerToken({ headers: { authorization: `Bearer ${maxToken}` } }), maxToken);
});

test('extractBearerToken rejects missing, malformed, short, long or multi-part tokens', () => {
  const cases = [
    {},
    { headers: {} },
    { headers: { authorization: '' } },
    { headers: { authorization: 'Bearer' } },
    { headers: { authorization: 'Bearer ' } },
    { headers: { authorization: TOKEN } },
    { headers: { authorization: `Basic ${TOKEN}` } },
    { headers: { authorization: `Token ${TOKEN}` } },
    { headers: { authorization: `Bearer ${TOKEN} extra` } },
    { headers: { authorization: `Bearer ${TOKEN}, Bearer ${TOKEN}` } },
    { headers: { authorization: 'Bearer short.two.parts' } }, // < 20 chars
    { headers: { authorization: 'Bearer onlyonepartwithoutdots0123456789' } },
    { headers: { authorization: 'Bearer aaaa.bbbb' } },
    { headers: { authorization: 'Bearer aaaa.bbbb.cccc.dddd' } },
    { headers: { authorization: 'Bearer aaaaaaaaaa.bbbbbbbbbb.cccccccc ccc' } },
    { headers: { authorization: `Bearer ${'a'.repeat(4097)}` } },
    { headers: { authorization: `Bearer ${'a'.repeat(1365)}.${'b'.repeat(1364)}.${'c'.repeat(1369)}` } }, // 4098 chars
    { headers: { authorization: `Bearer ${TOKEN}`.padEnd(5000, 'x') } },
    { headers: { authorization: ['Bearer', TOKEN] } },
  ];
  for (const event of cases) {
    assert.equal(extractBearerToken(event), '', JSON.stringify(event).slice(0, 80));
  }
  assert.equal(extractBearerToken(null), '');
  assert.equal(extractBearerToken(undefined), '');
});

test('isOwnerClaims requires the strict server-signed boolean claim owner === true', () => {
  assert.equal(OWNER_CLAIM, 'owner');
  assert.equal(isOwnerClaims({ owner: true }), true);
  assert.equal(isOwnerClaims({ owner: true, email: 'owner@example.com', user_id: 'uid1' }), true);
  assert.equal(isOwnerClaims({ owner: true, staff: true, role: 'owner' }), true);

  for (const claims of [
    null,
    undefined,
    'owner',
    true,
    1,
    [],
    {},
    { owner: false },
    { owner: 'true' },
    { owner: 'TRUE' },
    { owner: 1 },
    { owner: [true] },
    { owner: { value: true } },
    { admin: true },
    { isOwner: true },
    { role: 'owner' },
    { email: 'owner@ironxgym.com' },
    { uid: 'owner' },
    { owner: null },
  ]) {
    assert.equal(isOwnerClaims(claims), false, JSON.stringify(claims));
  }
});

test('parseServiceAccount validates env JSON and normalizes escaped newlines', () => {
  const key = '-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----\n';
  const raw = JSON.stringify({
    project_id: 'ironx-gym',
    client_email: 'test@ironx-gym.iam.gserviceaccount.com',
    private_key: key.replace(/\n/g, '\\n'),
  });
  const parsed = parseServiceAccount(raw);
  assert.equal(parsed.project_id, 'ironx-gym');
  assert.equal(parsed.client_email, 'test@ironx-gym.iam.gserviceaccount.com');
  assert.equal(parsed.private_key, key);

  for (const bad of [
    undefined,
    null,
    '',
    '   ',
    123,
    '{not json',
    '{}',
    JSON.stringify({ project_id: 'x', client_email: 'y' }),
    JSON.stringify({ project_id: 'x', client_email: 'y', private_key: 'not-a-key' }),
    JSON.stringify({ project_id: 1, client_email: 'y', private_key: key }),
    JSON.stringify({ project_id: 'x', client_email: 1, private_key: key }),
    JSON.stringify({ project_id: 'x', client_email: 'y', private_key: 1 }),
    'null',
  ]) {
    assert.throws(() => parseServiceAccount(bad), (err) => {
      assert.equal(isConfigError(err), true);
      assert.equal(err.message.includes('private_key'), false);
      return true;
    });
  }
  assert.equal(isConfigError(new Error('other')), false);
  assert.equal(isConfigError(null), false);
});

test('firebase-admin helpers are lazy: requiring the module needs no env or installed SDK', () => {
  // The module was required at the top of this test without FIREBASE_SERVICE_ACCOUNT
  // and without firebase-admin installed in the workspace root.
  const original = process.env.FIREBASE_SERVICE_ACCOUNT;
  delete process.env.FIREBASE_SERVICE_ACCOUNT;
  try {
    // Calling getDb/getAuth without config throws a controlled IRONX_CONFIG or
    // module-not-found error — never a top-level crash at import time.
    for (const fn of [getDb, getAuth]) {
      assert.throws(() => fn(), (err) => {
        assert.equal(typeof err.message, 'string');
        assert.equal(err.message.includes('BEGIN PRIVATE KEY'), false);
        return true;
      });
    }
  } finally {
    if (original !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT = original;
  }
});
