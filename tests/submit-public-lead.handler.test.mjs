import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fn = require('../netlify/functions/submit-public-lead.js');
const lv = require('../netlify/lib/lead-validation.js');

const NOW = Date.UTC(2026, 11, 21, 10, 0, 0);
const SITE_HOST = 'incredible-rabanadas-9f4e01.netlify.app';
const SITE_ORIGIN = `https://${SITE_HOST}`;
const SUCCESS_MESSAGE =
  'Thank you! Your enquiry has been received. Our team at IRONX FITNESS CLUB will contact you soon.';
const UNAVAILABLE_MESSAGE =
  'We could not submit your enquiry right now. Please try again shortly or contact the gym directly.';
const IP = '203.0.113.5';

const ENV_KEYS = ['ALLOWED_ORIGIN', 'ALLOWED_ORIGINS', 'SITE_URL', 'URL', 'DEPLOY_PRIME_URL'];
const originalEnv = {};
const originalConsoleError = console.error;

test.beforeEach(() => {
  console.error = () => {};
  for (const key of ENV_KEYS) {
    originalEnv[key] = process.env[key];
    delete process.env[key];
  }
});

test.afterEach(() => {
  console.error = originalConsoleError;
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * Minimal in-memory fake of the Firestore surface used by submit-public-lead:
 * collection(name).doc([id]), runTransaction(tx => ...) with tx.get/set/update.
 */
function makeFakeDb({ failTransactionOn = 0, errorMessage = 'internal backend detail' } = {}) {
  const store = new Map();
  let autoId = 0;
  let transactionCalls = 0;

  function ensureCollection(name) {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  }

  function docRef(name, id) {
    return { id, collectionName: name };
  }

  const db = {
    store,
    collection(name) {
      return {
        doc(id) {
          if (id === undefined) {
            autoId += 1;
            id = `lead_${autoId}`;
          }
          return docRef(name, id);
        },
      };
    },
    async runTransaction(fn) {
      transactionCalls += 1;
      if (failTransactionOn && transactionCalls === failTransactionOn) {
        throw new Error(errorMessage);
      }
      const tx = {
        async get(ref) {
          const data = ensureCollection(ref.collectionName).get(ref.id);
          if (data === undefined) return { exists: false, data: () => undefined };
          return { exists: true, data: () => clone(data) };
        },
        set(ref, data) {
          ensureCollection(ref.collectionName).set(ref.id, clone(data));
        },
        update(ref, data) {
          const col = ensureCollection(ref.collectionName);
          const existing = col.get(ref.id);
          if (existing === undefined) throw new Error('update on missing document');
          col.set(ref.id, { ...existing, ...clone(data) });
        },
      };
      return fn(tx);
    },
  };
  return db;
}

function validBody(overrides = {}) {
  return {
    name: 'Harpreet Singh',
    phone: '98765 43210',
    email: 'Harpreet@Example.com',
    planInterest: 'Monthly',
    message: 'I want to know about the monthly membership plan and timings.',
    consent: true,
    website: '',
    formStartedAt: NOW - 5000,
    ...overrides,
  };
}

function postEvent(payload, { headers = {}, ip = IP, base64 = false, rawBody } = {}) {
  const body = rawBody !== undefined ? rawBody : JSON.stringify(payload);
  return {
    httpMethod: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-nf-client-connection-ip': ip,
      ...headers,
    },
    body: base64 ? Buffer.from(body, 'utf8').toString('base64') : body,
    isBase64Encoded: base64,
  };
}

function makeHandler(db, { now = () => NOW, getDb } = {}) {
  return fn.createHandler({
    getDb: getDb || (() => db),
    now,
  });
}

function allDocs(db, name) {
  return Array.from((db.store.get(name) || new Map()).entries());
}

test('OPTIONS preflight: same-origin allowed, no origin allowed, evil origin rejected', async () => {
  const db = makeFakeDb();
  const handler = makeHandler(db);

  const sameOrigin = await handler({
    httpMethod: 'OPTIONS',
    headers: { origin: SITE_ORIGIN, host: SITE_HOST },
  });
  assert.equal(sameOrigin.statusCode, 204);
  assert.equal(sameOrigin.body, '');
  assert.equal(sameOrigin.headers['Access-Control-Allow-Origin'], SITE_ORIGIN);
  assert.equal(sameOrigin.headers['Access-Control-Allow-Methods'], 'POST, OPTIONS');
  assert.equal(sameOrigin.headers['Access-Control-Allow-Headers'], 'Content-Type');
  assert.equal(sameOrigin.headers.Vary, 'Origin');

  const noOrigin = await handler({ httpMethod: 'OPTIONS', headers: {} });
  assert.equal(noOrigin.statusCode, 204);
  assert.equal(noOrigin.headers['Access-Control-Allow-Origin'], undefined);
  assert.equal(noOrigin.headers['Access-Control-Allow-Methods'], 'POST, OPTIONS');

  const evil = await handler({
    httpMethod: 'OPTIONS',
    headers: { origin: 'https://evil.example', host: SITE_HOST },
  });
  assert.equal(evil.statusCode, 403);
  assert.equal(evil.body, '');
  assert.equal(evil.headers['Access-Control-Allow-Origin'], undefined);

  assert.equal(db.store.size, 0);
});

test('OPTIONS allows an explicitly configured cross-origin site', async () => {
  process.env.ALLOWED_ORIGIN = 'https://www.ironxgym.example/';
  const handler = makeHandler(makeFakeDb());
  const res = await handler({
    httpMethod: 'OPTIONS',
    headers: { origin: 'https://www.ironxgym.example', host: SITE_HOST },
  });
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers['Access-Control-Allow-Origin'], 'https://www.ironxgym.example');
});

test('POST from a disallowed origin is rejected with 403 before touching the database', async () => {
  let dbCalls = 0;
  const handler = fn.createHandler({
    getDb: () => {
      dbCalls += 1;
      return makeFakeDb();
    },
    now: () => NOW,
  });

  const res = await handler(
    postEvent(validBody(), { headers: { origin: 'https://evil.example', host: SITE_HOST } })
  );
  assert.equal(res.statusCode, 403);
  assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.deepEqual(JSON.parse(res.body), { error: 'This request origin is not allowed.' });
  assert.equal(dbCalls, 0);
});

test('non-POST methods return 405 with Allow and CORS headers', async () => {
  const db = makeFakeDb();
  const handler = makeHandler(db);

  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH', 'get']) {
    const res = await handler({
      httpMethod: method,
      headers: { origin: SITE_ORIGIN, host: SITE_HOST },
    });
    assert.equal(res.statusCode, 405, `${method} should be 405`);
    assert.equal(res.headers.Allow, 'POST, OPTIONS');
    assert.equal(res.headers['Access-Control-Allow-Origin'], SITE_ORIGIN);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.deepEqual(JSON.parse(res.body), { error: 'Method not allowed.' });
  }
  assert.equal(db.store.size, 0);
});

test('POST requires application/json content type', async () => {
  const db = makeFakeDb();
  const handler = makeHandler(db);

  for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', '']) {
    const event = postEvent(validBody());
    if (contentType) event.headers['content-type'] = contentType;
    else delete event.headers['content-type'];
    const res = await handler(event);
    assert.equal(res.statusCode, 415, `content-type "${contentType}" should be rejected`);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.deepEqual(JSON.parse(res.body), { error: 'Content-Type must be application/json.' });
  }
  assert.equal(db.store.size, 0);
});

test('POST rejects invalid JSON and oversized bodies', async () => {
  const db = makeFakeDb();
  const handler = makeHandler(db);

  const badJson = await handler(postEvent(null, { rawBody: '{"name": "broken"' }));
  assert.equal(badJson.statusCode, 400);
  assert.deepEqual(JSON.parse(badJson.body), { error: 'Invalid JSON body.' });

  const oversized = JSON.stringify(validBody()) + ' '.repeat(lv.LIMITS.bodyBytes + 10);
  const tooBig = await handler(postEvent(null, { rawBody: oversized }));
  assert.equal(tooBig.statusCode, 413);
  assert.deepEqual(JSON.parse(tooBig.body), { error: 'Request body is too large.' });

  // Even an oversized honeypot-looking body is rejected before validation.
  const bigSpam = await handler(
    postEvent(null, { rawBody: JSON.stringify(validBody({ website: 'spam' })) + ' '.repeat(lv.LIMITS.bodyBytes) })
  );
  assert.equal(bigSpam.statusCode, 413);

  assert.equal(db.store.size, 0);
});

test('POST returns 422 with field errors for invalid input', async () => {
  const db = makeFakeDb();
  const handler = makeHandler(db);

  const res = await handler(
    postEvent(
      validBody({
        name: 'A1',
        phone: '12345',
        email: 'not-an-email',
        message: 'hi',
        consent: false,
      }),
      { headers: { origin: SITE_ORIGIN, host: SITE_HOST } }
    )
  );
  assert.equal(res.statusCode, 422);
  assert.equal(res.headers['Access-Control-Allow-Origin'], SITE_ORIGIN);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  const body = JSON.parse(res.body);
  assert.equal(body.error, 'Please check the highlighted fields and try again.');
  assert.ok(body.fields.name);
  assert.ok(body.fields.phone);
  assert.ok(body.fields.email);
  assert.ok(body.fields.message);
  assert.ok(body.fields.consent);
  assert.equal(db.store.size, 0);
});

test('POST with a timing failure returns 422 with fields.form and no writes', async () => {
  const db = makeFakeDb();
  const handler = makeHandler(db);

  const tooFast = await handler(postEvent(validBody({ formStartedAt: NOW - 100 })));
  assert.equal(tooFast.statusCode, 422);
  const body = JSON.parse(tooFast.body);
  assert.ok(body.fields.form);
  assert.equal(body.fields.name, undefined);

  const missing = validBody();
  delete missing.formStartedAt;
  const missingRes = await handler(postEvent(missing));
  assert.equal(missingRes.statusCode, 422);
  assert.ok(JSON.parse(missingRes.body).fields.form);
  assert.equal(db.store.size, 0);
});

test('honeypot submissions get a quiet fake success and write nothing', async () => {
  let dbCalls = 0;
  const handler = fn.createHandler({
    getDb: () => {
      dbCalls += 1;
      return makeFakeDb();
    },
    now: () => NOW,
  });

  const res = await handler(
    postEvent(validBody({ website: 'https://spam.example', name: '', phone: 'x', formStartedAt: 0 }))
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(JSON.parse(res.body), { ok: true, message: SUCCESS_MESSAGE });
  assert.equal(dbCalls, 0);
});

test('valid POST creates the lead, rate-limit and dedupe documents', async () => {
  const errors = [];
  console.error = (msg) => errors.push(String(msg));
  const db = makeFakeDb();
  const handler = makeHandler(db);

  const res = await handler(
    postEvent(validBody(), { headers: { origin: SITE_ORIGIN, host: SITE_HOST } })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['Access-Control-Allow-Origin'], SITE_ORIGIN);
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.message, SUCCESS_MESSAGE);
  assert.equal(body.leadId, 'lead_1');
  assert.deepEqual(errors, []);

  const timestamp = new Date(NOW).toISOString();
  const leads = allDocs(db, 'leads');
  assert.equal(leads.length, 1);
  assert.equal(leads[0][0], 'lead_1');
  assert.deepEqual(leads[0][1], {
    name: 'Harpreet Singh',
    phone: '9876543210',
    email: 'harpreet@example.com',
    planInterest: 'Monthly',
    status: 'New',
    followUpDate: '',
    source: 'Website',
    enquiry: 'I want to know about the monthly membership plan and timings.',
    notes: '',
    history: [],
    consent: {
      contact: true,
      source: 'Website enquiry form',
      textVersion: '2026-12',
      timestamp,
    },
    createdAt: timestamp,
    updatedAt: timestamp,
  });

  const rateDocs = allDocs(db, 'leadRateLimits');
  assert.equal(rateDocs.length, 1);
  assert.equal(rateDocs[0][0], lv.hashKey(`ip:${IP}`));
  assert.deepEqual(rateDocs[0][1], { windowStart: NOW, count: 1, updatedAt: NOW });

  const dedupeDocs = allDocs(db, 'leadDedupe');
  assert.equal(dedupeDocs.length, 1);
  assert.equal(dedupeDocs[0][0], lv.hashKey('phone:9876543210'));
  assert.deepEqual(dedupeDocs[0][1], {
    leadId: 'lead_1',
    createdAt: NOW,
    expiresAt: NOW + lv.LIMITS.duplicateWindowMs,
  });
});

test('base64-encoded request bodies are decoded and accepted', async () => {
  const db = makeFakeDb();
  const handler = makeHandler(db);

  const res = await handler(
    postEvent(validBody({ email: '', formStartedAt: NOW - 5000 }), { ip: '198.51.100.7', base64: true })
  );
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.leadId, 'lead_1');
  const leads = allDocs(db, 'leads');
  assert.equal(leads.length, 1);
  assert.equal(leads[0][1].email, '');
});

test('duplicate phone within the window returns 409 and does not create another lead', async () => {
  const db = makeFakeDb();
  const handler = makeHandler(db);

  const first = await handler(postEvent(validBody()));
  assert.equal(first.statusCode, 200);

  const duplicate = await handler(
    postEvent(
      validBody({ phone: '+91 98765-43210', name: 'Another Name', message: 'Second enquiry from the same number.' }),
      { ip: '198.51.100.9' }
    )
  );
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.headers['Cache-Control'], 'no-store');
  const body = JSON.parse(duplicate.body);
  assert.match(body.error, /already received a recent enquiry/i);
  assert.equal(body.ok, undefined);
  assert.equal(allDocs(db, 'leads').length, 1);
});

test('duplicate phone is accepted again once the dedupe window expires', async () => {
  const db = makeFakeDb();
  let now = NOW;
  const handler = makeHandler(db, { now: () => now });

  const first = await handler(postEvent(validBody()));
  assert.equal(first.statusCode, 200);

  now = NOW + lv.LIMITS.duplicateWindowMs;
  const second = await handler(postEvent(validBody({ message: 'Following up about membership.' })));
  assert.equal(second.statusCode, 200);
  assert.equal(JSON.parse(second.body).leadId, 'lead_2');
  assert.equal(allDocs(db, 'leads').length, 2);
});

test('per-IP throttle returns 429 with Retry-After after the configured limit', async () => {
  const db = makeFakeDb();
  let now = NOW;
  const handler = makeHandler(db, { now: () => now });

  for (let i = 0; i < lv.LIMITS.ipMaxPerWindow; i += 1) {
    const res = await handler(postEvent(validBody({ phone: `98765432${String(i).padStart(2, '0')}` })));
    assert.equal(res.statusCode, 200, `submission ${i + 1} should succeed`);
  }
  assert.equal(allDocs(db, 'leads').length, lv.LIMITS.ipMaxPerWindow);

  // Partway through the window: Retry-After reflects the remaining time.
  now = NOW + 5 * 60 * 1000;
  const limited = await handler(
    postEvent(validBody({ phone: '9876543299' }), { headers: { origin: SITE_ORIGIN, host: SITE_HOST } })
  );
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['Retry-After'], '600');
  assert.equal(limited.headers['Cache-Control'], 'no-store');
  assert.equal(limited.headers['Access-Control-Allow-Origin'], SITE_ORIGIN);
  const body = JSON.parse(limited.body);
  assert.match(body.error, /too many enquiries/i);
  assert.equal(allDocs(db, 'leads').length, lv.LIMITS.ipMaxPerWindow);

  const rateDoc = allDocs(db, 'leadRateLimits')[0][1];
  assert.equal(rateDoc.count, lv.LIMITS.ipMaxPerWindow);
});

test('expired IP throttle window resets and accepts new submissions', async () => {
  const db = makeFakeDb();
  let now = NOW;
  const handler = makeHandler(db, { now: () => now });

  for (let i = 0; i < lv.LIMITS.ipMaxPerWindow; i += 1) {
    const res = await handler(postEvent(validBody({ phone: `98765432${String(i).padStart(2, '0')}` })));
    assert.equal(res.statusCode, 200);
  }
  const blocked = await handler(postEvent(validBody({ phone: '9876543299' })));
  assert.equal(blocked.statusCode, 429);

  now = NOW + lv.LIMITS.ipWindowMs + 1000;
  const afterWindow = await handler(postEvent(validBody({ phone: '9876543299' })));
  assert.equal(afterWindow.statusCode, 200);
  assert.equal(JSON.parse(afterWindow.body).leadId, 'lead_6');
  assert.equal(allDocs(db, 'leads').length, 6);
  const rateDoc = allDocs(db, 'leadRateLimits')[0][1];
  assert.deepEqual(rateDoc, { windowStart: now, count: 1, updatedAt: now });
});

test('a database configuration error returns a sanitized 503 and writes nothing', async () => {
  const messages = [];
  console.error = (msg) => messages.push(String(msg));
  const handler = fn.createHandler({
    getDb: () => {
      const err = new Error('FIREBASE_SERVICE_ACCOUNT missing at /secret/path');
      err.code = 'IRONX_CONFIG';
      throw err;
    },
    now: () => NOW,
  });

  const res = await handler(postEvent(validBody(), { headers: { origin: SITE_ORIGIN, host: SITE_HOST } }));
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['Access-Control-Allow-Origin'], SITE_ORIGIN);
  assert.deepEqual(JSON.parse(res.body), {
    error: 'Enquiries are temporarily unavailable. Please try again shortly or contact the gym directly.',
  });
  assert.equal(res.body.includes('secret'), false);
  assert.equal(res.body.includes('FIREBASE_SERVICE_ACCOUNT'), false);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^submit-public-lead failed code=IRONX_CONFIG/);
});

test('a transaction failure returns a sanitized 503 without leaking internals', async () => {
  const messages = [];
  console.error = (msg) => messages.push(String(msg));

  // Failure during the rate-limit transaction.
  const db1 = makeFakeDb({ failTransactionOn: 1, errorMessage: 'secret rate backend stack detail' });
  const res1 = await makeHandler(db1)(postEvent(validBody()));
  assert.equal(res1.statusCode, 503);
  assert.deepEqual(JSON.parse(res1.body), { error: UNAVAILABLE_MESSAGE });
  assert.equal(res1.headers['Cache-Control'], 'no-store');
  assert.equal(res1.body.includes('secret'), false);
  assert.equal(db1.store.size, 0);

  // Failure during the lead-creation transaction (after the throttle write).
  messages.length = 0;
  const db2 = makeFakeDb({ failTransactionOn: 2, errorMessage: 'secret lead backend stack detail' });
  const res2 = await makeHandler(db2)(postEvent(validBody()));
  assert.equal(res2.statusCode, 503);
  assert.deepEqual(JSON.parse(res2.body), { error: UNAVAILABLE_MESSAGE });
  assert.equal(res2.body.includes('secret'), false);
  assert.equal(allDocs(db2, 'leads').length, 0);
  assert.equal(allDocs(db2, 'leadRateLimits').length, 1);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].startsWith('submit-public-lead failed:'), true);
});

test('default exported handler fails closed with 503 when Firebase Admin is unavailable', async () => {
  const previous = process.env.FIREBASE_SERVICE_ACCOUNT;
  delete process.env.FIREBASE_SERVICE_ACCOUNT;
  try {
    const res = await fn.handler(
      postEvent(validBody({ formStartedAt: Date.now() - 5000 }), {
        headers: { origin: SITE_ORIGIN, host: SITE_HOST },
      })
    );
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers['Access-Control-Allow-Origin'], SITE_ORIGIN);
    assert.deepEqual(JSON.parse(res.body), {
      error: 'Enquiries are temporarily unavailable. Please try again shortly or contact the gym directly.',
    });
    assert.equal(res.body.includes('firebase-admin'), false);
    assert.equal(res.body.includes('FIREBASE_SERVICE_ACCOUNT'), false);
  } finally {
    if (previous !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT = previous;
  }
});
