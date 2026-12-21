import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeFirestore } from './helpers/fake-firestore.mjs';

const require = createRequire(import.meta.url);
const { createOwnerHandler } = require('../netlify/lib/owner-handler.js');
const createMemberFn = require('../netlify/functions/create-member.js');
const renewMembershipFn = require('../netlify/functions/renew-membership.js');
const recordPaymentFn = require('../netlify/functions/record-payment.js');
const convertLeadFn = require('../netlify/functions/convert-lead.js');

const TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJvd25lciI6dHJ1ZX0.signaturevalue123456';
const OTHER_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJvd25lciI6ZmFsc2V9.signaturevalue654321';
const ORIGIN = 'https://gym.example';
const NOW = Date.UTC(2026, 11, 21, 10, 0, 0);

const ENV_KEYS = ['ALLOWED_ORIGIN', 'ALLOWED_ORIGINS', 'SITE_URL', 'URL', 'DEPLOY_PRIME_URL'];
const originalEnv = {};
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;
let logs = { error: [], warn: [] };

test.beforeEach(() => {
  logs = { error: [], warn: [] };
  console.error = (...args) => logs.error.push(args.map(String).join(' '));
  console.warn = (...args) => logs.warn.push(args.map(String).join(' '));
  for (const key of ENV_KEYS) {
    originalEnv[key] = process.env[key];
    delete process.env[key];
  }
});

test.afterEach(() => {
  console.error = originalConsoleError;
  console.warn = originalConsoleWarn;
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

function makeEvent({ method = 'POST', headers = {}, body, isBase64Encoded = false } = {}) {
  const merged = { 'content-type': 'application/json', ...headers };
  let rawBody;
  if (body === undefined) rawBody = '{}';
  else if (typeof body === 'string') rawBody = body;
  else rawBody = JSON.stringify(body);
  return { httpMethod: method, headers: merged, body: rawBody, isBase64Encoded };
}

function ownerEvent(options = {}) {
  const headers = { authorization: `Bearer ${TOKEN}`, ...(options.headers || {}) };
  return makeEvent({ ...options, headers });
}

function makeAuth({ claims = { owner: true, user_id: 'owner-uid', email: 'owner@example.com' }, verifyError = null } = {}) {
  const calls = [];
  const auth = {
    verifyIdToken: async (token, checkRevoked) => {
      calls.push({ token, checkRevoked });
      if (verifyError) throw verifyError;
      return claims;
    },
  };
  return { auth, calls };
}

function makeOwnerHandler({ claims, verifyError, getAuth, getDb, action, now = () => NOW, rateLimit } = {}) {
  const authState = makeAuth({ claims, verifyError });
  const state = {
    authCalls: authState.calls,
    actionCalls: [],
    dbCalls: 0,
  };
  const actualAction = action || (async (ctx) => ({ ok: true, received: ctx.body }));
  const handler = createOwnerHandler({
    scope: 'test-endpoint',
    getAuth: getAuth || (() => { state.authCalls = authState.calls; return authState.auth; }),
    getDb: getDb || (() => { state.dbCalls += 1; return { fake: 'db' }; }),
    action: async (ctx) => {
      state.actionCalls.push(ctx);
      return actualAction(ctx);
    },
    now,
    ...(rateLimit ? { rateLimit } : {}),
  });
  return { handler, state, auth: authState.auth };
}

function parse(res) {
  return JSON.parse(res.body);
}

test('owner endpoint verifies the ID token with revocation checks and forwards parsed request to the action', async () => {
  const { handler, state } = makeOwnerHandler();
  const event = ownerEvent({
    headers: { origin: ORIGIN, host: 'gym.example', 'x-nf-client-connection-ip': '203.0.113.9' },
    body: { planId: 'p30', nested: { count: 2 }, flag: true },
  });
  const res = await handler(event);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(parse(res), { ok: true, received: { planId: 'p30', nested: { count: 2 }, flag: true } });
  assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(res.headers['Access-Control-Allow-Origin'], ORIGIN);
  assert.equal(res.headers.Vary, 'Origin');
  assert.equal(res.headers['Access-Control-Allow-Methods'], 'POST, OPTIONS');
  assert.equal(res.headers['Access-Control-Allow-Headers'], 'Content-Type, Authorization');

  // Token verification is server-side, uses the auth instance and checks revocation.
  assert.equal(state.authCalls.length, 1);
  assert.equal(state.authCalls[0].token, TOKEN);
  assert.equal(state.authCalls[0].checkRevoked, true);

  assert.equal(state.actionCalls.length, 1);
  const ctx = state.actionCalls[0];
  assert.deepEqual(ctx.db, { fake: 'db' });
  assert.deepEqual(ctx.body, { planId: 'p30', nested: { count: 2 }, flag: true });
  assert.deepEqual(ctx.claims, { owner: true, user_id: 'owner-uid', email: 'owner@example.com' });
  assert.equal(typeof ctx.now, 'function');
  assert.equal(ctx.now(), NOW);
  assert.equal(ctx.event, event);
  assert.equal(state.dbCalls, 1);
  assert.deepEqual(logs, { error: [], warn: [] });
});

test('injected verifyIdToken receives the token and its result claims are used for authorization', async () => {
  const calls = [];
  const handler = createOwnerHandler({
    getAuth: () => ({}),
    getDb: () => ({}),
    verifyIdToken: async (auth, token) => {
      calls.push({ auth, token });
      return { owner: true, user_id: 'u1' };
    },
    action: async () => ({ ok: true }),
  });
  const res = await handler(ownerEvent());
  assert.equal(res.statusCode, 200);
  assert.deepEqual(parse(res), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].token, TOKEN);
});

test('CORS and methods: OPTIONS preflight, same-origin, configured origins and disallowed origins', async () => {
  const { handler, state } = makeOwnerHandler();

  // Same-origin preflight
  let res = await handler(makeEvent({
    method: 'OPTIONS',
    headers: { origin: ORIGIN, host: 'gym.example' },
  }));
  assert.equal(res.statusCode, 204);
  assert.equal(res.body, '');
  assert.equal(res.headers['Access-Control-Allow-Origin'], ORIGIN);
  assert.equal(res.headers['Access-Control-Allow-Methods'], 'POST, OPTIONS');
  assert.equal(res.headers['Access-Control-Allow-Headers'], 'Content-Type, Authorization');
  assert.equal(state.authCalls.length, 0);

  // Disallowed preflight
  res = await handler(makeEvent({
    method: 'OPTIONS',
    headers: { origin: 'https://evil.example', host: 'gym.example' },
  }));
  assert.equal(res.statusCode, 403);
  assert.equal(res.body, '');
  assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');

  // Disallowed origin on POST: rejected before token verification
  res = await handler(ownerEvent({ headers: { origin: 'https://evil.example', host: 'gym.example' } }));
  assert.equal(res.statusCode, 403);
  assert.deepEqual(parse(res), { error: 'This request origin is not allowed.' });
  assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
  assert.equal(state.authCalls.length, 0);

  // Configured cross-origin (comma-separated, trailing slash normalized)
  process.env.ALLOWED_ORIGINS = 'https://owner.example/, https://other.example';
  res = await handler(ownerEvent({ headers: { origin: 'https://owner.example', host: 'gym.example' } }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Access-Control-Allow-Origin'], 'https://owner.example');
  res = await handler(ownerEvent({ headers: { origin: 'https://other.example', host: 'gym.example' } }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Access-Control-Allow-Origin'], 'https://other.example');
  res = await handler(ownerEvent({ headers: { origin: 'https://not-allowed.example', host: 'gym.example' } }));
  assert.equal(res.statusCode, 403);

  // Requests without an Origin header (curl/server) are allowed through to auth.
  res = await handler(ownerEvent());
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);

  // Unsupported methods
  const authCallsBeforeMethods = state.authCalls.length;
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
    res = await handler(makeEvent({ method, headers: { origin: ORIGIN, host: 'gym.example' } }));
    assert.equal(res.statusCode, 405, method);
    assert.equal(res.headers.Allow, 'POST, OPTIONS');
    assert.deepEqual(parse(res), { error: 'Method not allowed.' });
  }
  // Missing httpMethod defaults to GET -> 405
  res = await handler({ headers: { origin: ORIGIN, host: 'gym.example' }, body: '' });
  assert.equal(res.statusCode, 405);
  assert.equal(state.authCalls.length, authCallsBeforeMethods);
});

test('missing or malformed Authorization header returns 401 without calling token verification', async () => {
  const { handler, state } = makeOwnerHandler();
  const events = [
    makeEvent(),
    makeEvent({ headers: { authorization: '' } }),
    makeEvent({ headers: { authorization: 'Bearer' } }),
    makeEvent({ headers: { authorization: `Basic ${TOKEN}` } }),
    makeEvent({ headers: { authorization: 'Bearer short.token' } }),
    makeEvent({ headers: { authorization: `Bearer ${TOKEN} extra` } }),
    makeEvent({ headers: { authorization: `Bearer ${'a'.repeat(5000)}` } }),
  ];
  for (const event of events) {
    const res = await handler(event);
    assert.equal(res.statusCode, 401);
    assert.equal(res.headers['WWW-Authenticate'], 'Bearer');
    assert.deepEqual(parse(res), { error: 'Authentication required. Please sign in again.' });
    assert.equal(res.headers['Cache-Control'], 'no-store');
  }
  assert.equal(state.authCalls.length, 0);
  assert.equal(state.actionCalls.length, 0);
  assert.deepEqual(logs, { error: [], warn: [] });
});

test('invalid, expired and revoked tokens return 401 with safe messages and logs', async () => {
  const errors = [
    Object.assign(new Error(`token=${TOKEN} secret detail`), { code: 'auth/id-token-expired' }),
    Object.assign(new Error(`token=${TOKEN} bad signature with private key`), { code: 'auth/invalid-id-token' }),
    Object.assign(new Error('revoked'), { code: 'auth/id-token-revoked' }),
    Object.assign(new Error('argument'), { code: 'auth/argument-error' }),
    new Error(`no code but contains ${TOKEN} and secret`),
  ];
  for (const verifyError of errors) {
    logs = { error: [], warn: [] };
    const { handler, state } = makeOwnerHandler({ verifyError });
    const res = await handler(ownerEvent());
    assert.equal(res.statusCode, 401);
    assert.equal(res.headers['WWW-Authenticate'], 'Bearer');
    assert.deepEqual(parse(res), { error: 'Invalid or expired authentication token. Please sign in again.' });
    assert.equal(res.body.includes(TOKEN), false);
    assert.equal(res.body.includes('secret'), false);
    assert.equal(state.actionCalls.length, 0);
    assert.equal(state.dbCalls, 0);
    assert.equal(logs.error.length, 0);
    assert.equal(logs.warn.length, 1);
    assert.match(logs.warn[0], /^test-endpoint auth rejected code=/);
    assert.equal(logs.warn[0].includes(TOKEN), false);
    assert.equal(logs.warn[0].includes('secret'), false);
  }
});

test('non-owner accounts (including spoofed body/header claims) receive 403 and cannot reach the action', async () => {
  const nonOwnerClaims = [
    {},
    { owner: false, user_id: 'u1' },
    { owner: 'true', user_id: 'u1' },
    { owner: 1, user_id: 'u1' },
    { admin: true, role: 'owner', email: 'owner@example.com', user_id: 'u1' },
  ];
  for (const claims of nonOwnerClaims) {
    logs = { error: [], warn: [] };
    const { handler, state } = makeOwnerHandler({ claims });
    const res = await handler(ownerEvent({
      headers: {
        'x-owner': 'true',
        'x-user-role': 'owner',
        origin: ORIGIN,
        host: 'gym.example',
      },
      body: { owner: true, isOwner: true, claims: { owner: true }, uid: 'owner-uid', email: 'owner@example.com' },
    }));
    assert.equal(res.statusCode, 403);
    assert.deepEqual(parse(res), { error: 'Owner access required.' });
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers['Access-Control-Allow-Origin'], ORIGIN);
    assert.equal(state.actionCalls.length, 0);
    assert.equal(state.dbCalls, 0);
    assert.equal(state.authCalls.length, 1);
    assert.equal(state.authCalls[0].checkRevoked, true);
    assert.deepEqual(logs, { error: [], warn: [] });
  }
});

test('missing service configuration returns a sanitized 503 (auth and db) without leaking secrets', async () => {
  const secretMessage = 'FIREBASE_SERVICE_ACCOUNT missing PRIVATE KEY secret-value at C:/secret/path';
  const configErr = Object.assign(new Error(secretMessage), { code: 'IRONX_CONFIG' });

  // Auth config failure
  let { handler, state } = makeOwnerHandler({
    getAuth: () => { throw configErr; },
  });
  let res = await handler(ownerEvent());
  assert.equal(res.statusCode, 503);
  assert.deepEqual(parse(res), { error: 'The membership service is not configured yet. Please try again later.' });
  assert.equal(res.body.includes('secret'), false);
  assert.equal(res.body.includes('PRIVATE KEY'), false);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(state.actionCalls.length, 0);
  assert.deepEqual(logs.error, ['test-endpoint failed code=IRONX_CONFIG: Error']);
  assert.equal(logs.error[0].includes('secret'), false);
  assert.equal(logs.error[0].includes('PRIVATE KEY'), false);

  // Generic auth loader failure is also a sanitized 503
  logs = { error: [], warn: [] };
  ({ handler, state } = makeOwnerHandler({
    getAuth: () => { throw new Error('Cannot find module firebase-admin secret'); },
  }));
  res = await handler(ownerEvent());
  assert.equal(res.statusCode, 503);
  assert.deepEqual(parse(res), { error: 'The membership service is not configured yet. Please try again later.' });
  assert.equal(logs.error.length, 1);
  assert.equal(logs.error[0].includes('secret'), false);

  // DB config failure (after auth succeeds)
  logs = { error: [], warn: [] };
  ({ handler, state } = makeOwnerHandler({
    getDb: () => { throw configErr; },
  }));
  res = await handler(ownerEvent());
  assert.equal(res.statusCode, 503);
  assert.deepEqual(parse(res), { error: 'The membership service is not configured yet. Please try again later.' });
  assert.equal(state.actionCalls.length, 0);
  assert.equal(logs.error.length, 1);
  assert.equal(logs.error[0].includes('secret'), false);
});

test('rate limiting returns 429 with Retry-After and recovers after the window', async () => {
  let clock = 100000;
  const { handler, state } = makeOwnerHandler({
    action: async () => ({ ok: true }),
    now: () => clock,
    rateLimit: { windowMs: 1000, max: 2 },
  });
  const ip = { 'x-nf-client-connection-ip': '203.0.113.7' };

  for (let i = 0; i < 2; i += 1) {
    const res = await handler(ownerEvent({ headers: ip, body: { i } }));
    assert.equal(res.statusCode, 200);
  }
  assert.equal(state.actionCalls.length, 2);

  const limited = await handler(ownerEvent({ headers: ip, body: { i: 2 } }));
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['Retry-After'], '1');
  assert.equal(limited.headers['Cache-Control'], 'no-store');
  assert.deepEqual(parse(limited), { error: 'Too many requests. Please wait a moment and try again.' });
  assert.equal(state.actionCalls.length, 2);
  assert.equal(state.dbCalls, 2); // getDb is called before action; blocked request never reaches it

  // A different client IP has its own bucket.
  const otherIp = await handler(ownerEvent({ headers: { 'x-nf-client-connection-ip': '203.0.113.8' }, body: { i: 3 } }));
  assert.equal(otherIp.statusCode, 200);

  // After the window passes the original client is allowed again.
  clock += 1001;
  const recovered = await handler(ownerEvent({ headers: ip, body: { i: 4 } }));
  assert.equal(recovered.statusCode, 200);
  assert.equal(state.actionCalls.length, 4);
});

test('Content-Type, body size and JSON validation reject malformed requests before touching the database', async () => {
  const { handler, state } = makeOwnerHandler();

  // Content-Type checks
  for (const contentType of ['', 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
    const res = await handler(ownerEvent({ headers: { 'content-type': contentType }, body: { a: 1 } }));
    assert.equal(res.statusCode, 415, contentType);
    assert.deepEqual(parse(res), { error: 'Content-Type must be application/json.' });
  }
  let res = await handler(ownerEvent({ headers: { 'content-type': 'Application/JSON; charset=utf-8' }, body: { a: 1 } }));
  assert.equal(res.statusCode, 200);

  // Exactly 16 KB is accepted; 16 KB + 1 byte is rejected.
  const prefix = '{"pad":"';
  const suffix = '"}';
  const exactBody = prefix + 'x'.repeat(16 * 1024 - prefix.length - suffix.length) + suffix;
  assert.equal(Buffer.byteLength(exactBody, 'utf8'), 16 * 1024);
  res = await handler(ownerEvent({ body: exactBody }));
  assert.equal(res.statusCode, 200);

  const tooBig = prefix + 'x'.repeat(16 * 1024 - prefix.length - suffix.length + 1) + suffix;
  assert.equal(Buffer.byteLength(tooBig, 'utf8'), 16 * 1024 + 1);
  res = await handler(ownerEvent({ body: tooBig }));
  assert.equal(res.statusCode, 413);
  assert.deepEqual(parse(res), { error: 'Request body is too large.' });

  // Base64-encoded oversized body is also rejected.
  res = await handler(ownerEvent({ body: Buffer.from(tooBig, 'utf8').toString('base64'), isBase64Encoded: true }));
  assert.equal(res.statusCode, 413);

  // Invalid and non-object JSON
  res = await handler(ownerEvent({ body: '{bad json' }));
  assert.equal(res.statusCode, 400);
  assert.deepEqual(parse(res), { error: 'Invalid JSON body.' });

  for (const body of ['[]', 'null', '"text"', '42', 'true']) {
    res = await handler(ownerEvent({ body }));
    assert.equal(res.statusCode, 400, body);
    assert.deepEqual(parse(res), { error: 'Invalid request body.' }, body);
  }

  // Empty body is treated as an empty object and passed to the action (which validates it).
  res = await handler(ownerEvent({ body: '' }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(parse(res), { ok: true, received: {} });

  // Base64-encoded valid JSON is decoded correctly.
  res = await handler(ownerEvent({
    body: Buffer.from(JSON.stringify({ hello: 'world' }), 'utf8').toString('base64'),
    isBase64Encoded: true,
  }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(parse(res), { ok: true, received: { hello: 'world' } });

  // 415/413/400 responses never call getDb or the action.
  const actionCallsBefore = state.actionCalls.length;
  const dbCallsBefore = state.dbCalls;
  res = await handler(ownerEvent({ body: tooBig }));
  assert.equal(res.statusCode, 413);
  res = await handler(ownerEvent({ headers: { 'content-type': 'text/plain' }, body: '{}' }));
  assert.equal(res.statusCode, 415);
  res = await handler(ownerEvent({ body: '{oops' }));
  assert.equal(res.statusCode, 400);
  assert.equal(state.actionCalls.length, actionCallsBefore);
  assert.equal(state.dbCalls, dbCallsBefore);
});

test('service validation errors map to 400/404/409 responses with code, fields and details', async () => {
  const baseErr = Object.assign(new Error('Choose a renewal start date on or after 20-01-2027.'), {
    name: 'MembershipError',
    statusCode: 400,
    code: 'RENEWAL_START_BEFORE_EXPIRY',
    fields: { startDate: 'Choose 20-01-2027 or later.' },
    details: { minStartDate: '2027-01-20', currentExpiryDate: '2027-01-19' },
  });
  const { handler } = makeOwnerHandler({ action: async () => { throw baseErr; } });
  let res = await handler(ownerEvent({ body: { anything: true } }));
  assert.equal(res.statusCode, 400);
  assert.deepEqual(parse(res), {
    error: 'Choose a renewal start date on or after 20-01-2027.',
    code: 'RENEWAL_START_BEFORE_EXPIRY',
    fields: { startDate: 'Choose 20-01-2027 or later.' },
    minStartDate: '2027-01-20',
    currentExpiryDate: '2027-01-19',
  });
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.body.includes('stack'), false);
  assert.deepEqual(logs, { error: [], warn: [] });

  for (const [statusCode, code, message] of [[404, 'MEMBER_NOT_FOUND', 'Member not found.'], [409, 'ALREADY_CONVERTED', 'This lead has already been converted to a member.']]) {
    const h = makeOwnerHandler({
      action: async () => { throw Object.assign(new Error(message), { statusCode, code }); },
    }).handler;
    res = await h(ownerEvent());
    assert.equal(res.statusCode, statusCode);
    assert.deepEqual(parse(res), { error: message, code });
  }
});

test('unexpected action failures return a sanitized 500 and log only the error code', async () => {
  const { handler } = makeOwnerHandler({
    action: async () => {
      const err = new Error(`Firestore failure at members/abc secret=${TOKEN} PRIVATE KEY`);
      err.code = 'internal/db-secret-value';
      throw err;
    },
  });
  const res = await handler(ownerEvent());
  assert.equal(res.statusCode, 500);
  assert.deepEqual(parse(res), { error: 'Could not complete the request. Please try again.' });
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.body.includes('secret'), false);
  assert.equal(res.body.includes(TOKEN), false);
  assert.equal(logs.error.length, 1);
  assert.equal(logs.error[0], 'test-endpoint failed code=internal/db-secret-value: Error');
  assert.equal(logs.error[0].includes(TOKEN), false);
  assert.equal(logs.error[0].includes('PRIVATE KEY'), false);

  // Errors carrying a 5xx/status-less shape are also treated as internal.
  const h2 = makeOwnerHandler({ action: async () => { throw Object.assign(new Error('boom'), { statusCode: 503, code: 'X' }); } }).handler;
  const res2 = await h2(ownerEvent());
  assert.equal(res2.statusCode, 500);
  assert.deepEqual(parse(res2), { error: 'Could not complete the request. Please try again.' });
});

test('all four owner-only function wrappers are wired to the membership service end-to-end', async () => {
  const db = createFakeFirestore({
    seed: {
      plans: {
        p30: { name: 'Monthly', days: 30, price: 1000, durationLabel: '1 Month' },
        p90: { name: 'Quarterly', days: 90, price: 2700, durationLabel: '3 Months' },
      },
      leads: {
        lead1: { name: 'Lead Person', phone: '9876500000', source: 'Website', planInterest: 'Monthly', status: 'New' },
      },
    },
  });
  let claims = { owner: true, user_id: 'owner-uid' };
  const auth = { verifyIdToken: async (token) => {
    if (token === TOKEN) return claims;
    throw Object.assign(new Error('invalid'), { code: 'auth/invalid-id-token' });
  } };
  const opts = { getAuth: () => auth, getDb: () => db, now: () => NOW, rateLimit: { windowMs: 60000, max: 100 } };
  const createMember = createMemberFn.createHandler(opts);
  const renewMembership = renewMembershipFn.createHandler(opts);
  const recordPayment = recordPaymentFn.createHandler(opts);
  const convertLead = convertLeadFn.createHandler(opts);

  for (const mod of [createMemberFn, renewMembershipFn, recordPaymentFn, convertLeadFn]) {
    assert.equal(typeof mod.createHandler, 'function');
    assert.equal(typeof mod.handler, 'function');
  }

  // 1) create-member
  const createPayload = {
    memberId: 'M0500',
    name: 'Endpoint Member',
    phone: '9876543210',
    planId: 'p30',
    startDate: '2026-12-21',
    amountPaid: 400,
    paymentMethod: 'UPI',
    paymentDate: '2026-12-21',
    idempotencyKey: 'e2e_create_key_1',
  };
  let res = await createMember(ownerEvent({ body: createPayload }));
  assert.equal(res.statusCode, 200);
  let data = parse(res);
  assert.equal(data.ok, true);
  assert.equal(data.idempotentReplay, false);
  assert.equal(data.memberId, 'M0500');
  assert.equal(data.member.expiryDate, '2027-01-19');
  const memberDocId = data.memberDocId;

  // Replay with the same key is idempotent and returns the same documents.
  res = await createMember(ownerEvent({ body: createPayload }));
  assert.equal(res.statusCode, 200);
  const replay = parse(res);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.memberDocId, memberDocId);
  assert.equal(replay.receiptNo, data.receiptNo);
  assert.equal(db.count('members'), 1);
  assert.equal(db.count('membershipPeriods'), 1);
  assert.equal(db.count('payments'), 1);

  // Non-owner cannot use the endpoint.
  claims = { owner: false, user_id: 'other-uid' };
  res = await createMember(ownerEvent({ body: { ...createPayload, idempotencyKey: 'e2e_create_key_2' } }));
  assert.equal(res.statusCode, 403);
  assert.deepEqual(parse(res), { error: 'Owner access required.' });
  claims = { owner: true, user_id: 'owner-uid' };

  // Invalid payload surfaces service validation errors with top-level fields.
  res = await createMember(ownerEvent({ body: { ...createPayload, memberId: 'M0500', idempotencyKey: 'e2e_create_key_3' } }));
  assert.equal(res.statusCode, 409);
  data = parse(res);
  assert.equal(data.code, 'MEMBER_ID_EXISTS');
  assert.equal(typeof data.fields.memberId, 'string');

  // 2) renew-membership: start before expiry -> 400 with top-level minStartDate
  res = await renewMembership(ownerEvent({
    body: {
      memberDocId,
      planId: 'p30',
      startDate: '2027-01-19',
      amountPaid: 1000,
      idempotencyKey: 'e2e_renew_key_early',
    },
  }));
  assert.equal(res.statusCode, 400);
  data = parse(res);
  assert.equal(data.code, 'RENEWAL_START_BEFORE_EXPIRY');
  assert.equal(data.minStartDate, '2027-01-20');
  assert.equal(data.currentExpiryDate, '2027-01-19');
  assert.equal(typeof data.fields.startDate, 'string');

  const renewPayload = {
    memberDocId,
    planId: 'p30',
    startDate: '2027-01-20',
    amountPaid: 600,
    paymentMethod: 'Cash',
    paymentDate: '2027-01-20',
    amountPaid: 600,
    idempotencyKey: 'e2e_renew_key_ok',
  };
  res = await renewMembership(ownerEvent({ body: renewPayload }));
  assert.equal(res.statusCode, 200);
  data = parse(res);
  assert.equal(data.idempotentReplay, false);
  assert.equal(data.period.startDate, '2027-01-20');
  assert.equal(data.period.expiryDate, '2027-02-18');
  assert.equal(data.member.expiryDate, '2027-01-19');
  assert.equal(data.member.totalFee, 2000);
  assert.equal(data.member.amountPaid, 1000);
  assert.equal(data.member.pendingBalance, 1000);
  const renewalPeriodId = data.periodId;
  assert.equal(db.count('membershipPeriods'), 2);
  assert.equal(db.count('payments'), 2);

  res = await renewMembership(ownerEvent({ body: renewPayload }));
  assert.equal(res.statusCode, 200);
  assert.equal(parse(res).idempotentReplay, true);
  assert.equal(db.count('membershipPeriods'), 2);
  assert.equal(db.count('payments'), 2);

  // 3) record-payment
  const paymentPayload = {
    memberDocId,
    amount: 400,
    periodId: renewalPeriodId,
    method: 'Card',
    date: '2026-12-25',
    notes: 'Part payment',
    idempotencyKey: 'e2e_payment_key_1',
  };
  res = await recordPayment(ownerEvent({ body: paymentPayload }));
  assert.equal(res.statusCode, 200);
  data = parse(res);
  assert.equal(data.ok, true);
  assert.equal(data.payment.amount, 400);
  assert.equal(data.member.amountPaid, 1400);
  assert.equal(data.member.pendingBalance, 600);
  assert.equal(data.payment.periodId, renewalPeriodId);
  assert.equal(data.period.memberDocId, memberDocId);
  assert.equal(data.period.amountPaid, 1000);
  assert.equal(data.period.paymentStatus, 'Paid');
  const paymentSnapshot = structuredClone(db.dump());
  res = await recordPayment(ownerEvent({ body: paymentPayload }));
  assert.equal(res.statusCode, 200);
  assert.equal(parse(res).idempotentReplay, true);
  assert.deepEqual(db.dump(), paymentSnapshot);
  assert.equal(db.count('payments'), 3);

  // 4) convert-lead
  const leadPayload = {
    leadId: 'lead1',
    planId: 'p90',
    startDate: '2026-12-21',
    amountPaid: 2700,
    paymentMethod: 'UPI',
    paymentDate: '2026-12-21',
    idempotencyKey: 'e2e_convert_key_1',
  };
  res = await convertLead(ownerEvent({ body: leadPayload }));
  assert.equal(res.statusCode, 200);
  data = parse(res);
  assert.equal(data.ok, true);
  assert.equal(data.memberId, 'M0501');
  assert.equal(data.member.expiryDate, '2027-03-20'); // 2026-12-21 + 89 days
  assert.equal(data.period.expiryDate, '2027-03-20');
  assert.notEqual(data.member.expiryDate, '2026-12-21');
  assert.equal(data.lead.status, 'Joined');
  assert.equal(db.count('members'), 2);
  assert.equal(db.count('payments'), 4);
  assert.equal(db.count('membershipPeriods'), 3);

  res = await convertLead(ownerEvent({ body: leadPayload }));
  assert.equal(res.statusCode, 200);
  assert.equal(parse(res).idempotentReplay, true);
  res = await convertLead(ownerEvent({ body: { ...leadPayload, idempotencyKey: 'e2e_convert_key_2' } }));
  assert.equal(res.statusCode, 409);
  assert.equal(parse(res).code, 'ALREADY_CONVERTED');
  assert.equal(db.count('members'), 2);
  assert.equal(db.count('payments'), 4);
  assert.equal(db.count('membershipPeriods'), 3);

  // Unauthorized requests to every wrapper are rejected uniformly.
  for (const h of [createMember, renewMembership, recordPayment, convertLead]) {
    const missing = await h(makeEvent({ body: {} }));
    assert.equal(missing.statusCode, 401);
    const forged = await h(makeEvent({
      headers: { authorization: `Bearer ${OTHER_TOKEN}` },
      body: { owner: true, memberDocId, amount: 1 },
    }));
    assert.equal(forged.statusCode, 401);
  }
});

test('modules load and export handlers without Firebase env or credentials', () => {
  for (const mod of [createMemberFn, renewMembershipFn, recordPaymentFn, convertLeadFn]) {
    assert.equal(typeof mod.createHandler, 'function');
    assert.equal(typeof mod.handler, 'function');
  }
  const defaultHandler = createOwnerHandler({ getDb: () => ({}), getAuth: () => ({}), action: async () => ({ ok: true }) });
  assert.equal(typeof defaultHandler, 'function');
});
