import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fn = require('../netlify/functions/public-site-data.js');

const CACHE_CONTROL = 'public, max-age=60, s-maxage=300, stale-while-revalidate=600';
const UNAVAILABLE_MESSAGE = 'Site information is temporarily unavailable. Please try again shortly.';

const originalConsoleError = console.error;

test.beforeEach(() => {
  console.error = () => {};
});

test.afterEach(() => {
  console.error = originalConsoleError;
});

function samplePayload() {
  return {
    gym: { clubName: 'IRONX FITNESS CLUB', phone: '9779767776' },
    site: { facilities: [], trainers: [], gallery: [], testimonials: [] },
    plans: [],
    meta: { currency: 'INR', timezone: 'Asia/Kolkata', generatedAt: '2026-12-21T10:00:00.000Z' },
  };
}

test('OPTIONS preflight returns 204 with CORS headers and does not touch the database', async () => {
  let dbCalls = 0;
  const handler = fn.createHandler({
    getDb: () => {
      dbCalls += 1;
      return {};
    },
    load: async () => samplePayload(),
  });

  const res = await handler({ httpMethod: 'OPTIONS', headers: {} });
  assert.equal(res.statusCode, 204);
  assert.equal(res.body, '');
  assert.equal(res.headers['Access-Control-Allow-Origin'], '*');
  assert.equal(res.headers['Access-Control-Allow-Methods'], 'GET, OPTIONS');
  assert.equal(res.headers['Access-Control-Allow-Headers'], 'Content-Type');
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(dbCalls, 0);
});

test('GET returns 200 with JSON body, cache headers and CORS headers', async () => {
  const payload = samplePayload();
  const fakeDb = { marker: true };
  let receivedDb = null;
  const handler = fn.createHandler({
    getDb: () => fakeDb,
    load: async (db) => {
      receivedDb = db;
      return payload;
    },
  });

  const res = await handler({ httpMethod: 'GET', headers: {} });
  assert.equal(res.statusCode, 200);
  assert.equal(receivedDb, fakeDb);
  assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['Cache-Control'], CACHE_CONTROL);
  assert.equal(res.headers['Access-Control-Allow-Origin'], '*');
  assert.equal(res.headers['Access-Control-Allow-Methods'], 'GET, OPTIONS');
  assert.equal(res.headers['Access-Control-Allow-Headers'], 'Content-Type');
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.deepEqual(JSON.parse(res.body), payload);
});

test('non-GET methods return 405 with Allow and CORS headers without calling the loader', async () => {
  let loadCalls = 0;
  let dbCalls = 0;
  const handler = fn.createHandler({
    getDb: () => {
      dbCalls += 1;
      return {};
    },
    load: async () => {
      loadCalls += 1;
      return samplePayload();
    },
  });

  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'post']) {
    const res = await handler({ httpMethod: method, headers: {} });
    assert.equal(res.statusCode, 405, `${method} should be rejected`);
    assert.equal(res.headers.Allow, 'GET, OPTIONS');
    assert.equal(res.headers['Access-Control-Allow-Origin'], '*');
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
    assert.deepEqual(JSON.parse(res.body), { error: 'Method not allowed.' });
  }
  assert.equal(dbCalls, 0);
  assert.equal(loadCalls, 0);
});

test('a missing/misconfigured database returns a sanitized 503 with no-store and CORS', async () => {
  const internal = 'Firebase Admin configuration is missing: /secret/path/service-account.json';
  const messages = [];
  console.error = (msg) => messages.push(String(msg));

  const handler = fn.createHandler({
    getDb: () => {
      const err = new Error(internal);
      err.code = 'IRONX_CONFIG';
      throw err;
    },
    load: async () => samplePayload(),
  });

  const res = await handler({ httpMethod: 'GET', headers: {} });
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['Access-Control-Allow-Origin'], '*');
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.deepEqual(JSON.parse(res.body), { error: UNAVAILABLE_MESSAGE });
  assert.equal(res.body.includes('secret'), false);
  assert.equal(res.body.includes('IRONX_CONFIG'), false);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^public-site-data failed code=IRONX_CONFIG/);
});

test('a loader failure returns the same sanitized 503', async () => {
  const handler = fn.createHandler({
    getDb: () => ({}),
    load: async () => {
      throw Object.assign(new Error('permission denied on internal collection'), { code: 'permission-denied' });
    },
  });

  const res = await handler({ httpMethod: 'GET', headers: {} });
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['Access-Control-Allow-Origin'], '*');
  assert.deepEqual(JSON.parse(res.body), { error: UNAVAILABLE_MESSAGE });
  assert.equal(res.body.includes('permission'), false);
  assert.equal(res.body.includes('collection'), false);
});

test('default exported handler fails closed with 503 when Firebase Admin is unavailable', async () => {
  const previous = process.env.FIREBASE_SERVICE_ACCOUNT;
  delete process.env.FIREBASE_SERVICE_ACCOUNT;
  try {
    const res = await fn.handler({ httpMethod: 'GET', headers: {} });
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers['Access-Control-Allow-Origin'], '*');
    assert.deepEqual(JSON.parse(res.body), { error: UNAVAILABLE_MESSAGE });
    assert.equal(res.body.includes('firebase-admin'), false);
    assert.equal(res.body.includes('FIREBASE_SERVICE_ACCOUNT'), false);
  } finally {
    if (previous !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT = previous;
  }
});
