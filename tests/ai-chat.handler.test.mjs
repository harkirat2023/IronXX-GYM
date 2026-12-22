import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeFirestore } from './helpers/fake-firestore.mjs';

const require = createRequire(import.meta.url);
const aiChat = require('../netlify/functions/ai-chat.js');

const ORIGIN = 'https://gym.example';
const ENV_KEYS = [
  'ALLOWED_ORIGIN',
  'ALLOWED_ORIGINS',
  'SITE_URL',
  'URL',
  'DEPLOY_PRIME_URL',
  'OPENAI_API_KEY',
  'OPENAI_MODEL',
];
const originalEnv = {};
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;
let logs = { error: [], warn: [] };
let clock = Date.UTC(2026, 11, 21, 10, 0, 0);

test.beforeEach(() => {
  logs = { error: [], warn: [] };
  clock = Date.UTC(2026, 11, 21, 10, 0, 0);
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
  const merged = { 'content-type': 'application/json', origin: ORIGIN, host: 'gym.example' };
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) delete merged[k];
    else merged[k] = v;
  }
  let rawBody;
  if (body === undefined) rawBody = '{}';
  else if (typeof body === 'string') rawBody = body;
  else rawBody = JSON.stringify(body);
  return { httpMethod: method, headers: merged, body: rawBody, isBase64Encoded };
}

function fakeFieldValue() {
  return {
    serverTimestamp: () => 'SERVER_TS',
    arrayUnion: (...values) => ({ __op: 'arrayUnion', values }),
  };
}

function fakeOpenAI(reply = 'Hello from IRONX!', { onCall } = {}) {
  const calls = [];
  const client = {
    chat: {
      completions: {
        async create(payload) {
          calls.push(payload);
          if (onCall) onCall(payload);
          if (reply instanceof Error) throw reply;
          return {
            choices: [{ message: { content: reply } }],
            usage: { total_tokens: 42 },
          };
        },
      },
    },
  };
  return { client, calls };
}

function makeHandler({ db, openai, getDb, getOpenAI, getFieldValue, getAuth, rateLimit } = {}) {
  const fakeDb = db || createFakeFirestore();
  const fakeAi = openai || fakeOpenAI();
  const handler = aiChat.createHandler({
    getDb: getDb || (() => fakeDb),
    getOpenAI: getOpenAI || (() => fakeAi.client),
    ...(getAuth ? { getAuth } : {}),
    getFieldValue: getFieldValue || fakeFieldValue,
    now: () => clock,
    ...(rateLimit ? { rateLimit } : {}),
  });
  return { handler, db: fakeDb, openai: fakeAi };
}

function parse(res) {
  return JSON.parse(res.body);
}

test('module loads with no environment and exports a handler', () => {
  assert.equal(typeof aiChat.createHandler, 'function');
  assert.equal(typeof aiChat.handler, 'function');
});

test('CORS and HTTP methods: preflight, same-origin, configured origin and rejected origin', async () => {
  const { handler, openai } = makeHandler();

  let res = await handler(makeEvent({ method: 'OPTIONS' }));
  assert.equal(res.statusCode, 204);
  assert.equal(res.body, '');
  assert.equal(res.headers['Access-Control-Allow-Origin'], ORIGIN);
  assert.equal(res.headers['Access-Control-Allow-Methods'], 'POST, OPTIONS');
  assert.equal(res.headers['Access-Control-Allow-Headers'], 'Content-Type, Authorization');

  res = await handler(makeEvent({ method: 'OPTIONS', headers: { origin: 'https://evil.example' } }));
  assert.equal(res.statusCode, 403);
  assert.equal(res.body, '');
  assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');

  // Same-origin without an Origin header is handled as a non-browser request.
  res = await handler(makeEvent({ method: 'OPTIONS', headers: { origin: undefined } }));
  assert.equal(res.statusCode, 204);

  process.env.ALLOWED_ORIGIN = 'https://owner.example/';
  res = await handler(makeEvent({ method: 'OPTIONS', headers: { origin: 'https://owner.example', host: 'gym.example' } }));
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers['Access-Control-Allow-Origin'], 'https://owner.example');

  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
    res = await handler(makeEvent({ method, body: { message: 'hi' } }));
    assert.equal(res.statusCode, 405, method);
    assert.deepEqual(parse(res), { error: 'Method not allowed' });
    assert.equal(res.headers.Allow, 'POST, OPTIONS');
  }
  // Default method when httpMethod is missing is GET -> 405.
  res = await handler({ headers: { origin: ORIGIN, host: 'gym.example' }, body: '' });
  assert.equal(res.statusCode, 405);

  // Disallowed origin on POST is rejected before rate limiting, validation or DB access.
  res = await handler(makeEvent({ headers: { origin: 'https://evil.example' }, body: { message: 'hi' } }));
  assert.equal(res.statusCode, 403);
  assert.deepEqual(parse(res), { error: 'This request origin is not allowed.' });
  assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
  assert.equal(openai.calls.length, 0);
});

test('rate limit allows 20 requests per minute per IP and returns 429 with Retry-After', async () => {
  const { handler } = makeHandler();
  const ipHeader = { 'x-nf-client-connection-ip': '203.0.113.10' };
  for (let i = 0; i < 20; i += 1) {
    // Handover requests do not require the AI provider.
    const res = await handler(makeEvent({ headers: ipHeader, body: { handover: true } }));
    assert.equal(res.statusCode, 200, `request ${i}`);
  }
  const limited = await handler(makeEvent({ headers: ipHeader, body: { handover: true } }));
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['Retry-After'], '60');
  assert.deepEqual(parse(limited), { error: 'Too many requests. Please wait a moment and try again.' });

  // Another client has its own bucket.
  const other = await handler(makeEvent({
    headers: { 'x-nf-client-connection-ip': '203.0.113.11' },
    body: { handover: true },
  }));
  assert.equal(other.statusCode, 200);

  // After the window elapses, the first client is allowed again.
  clock += 60 * 1000;
  const recovered = await handler(makeEvent({ headers: ipHeader, body: { handover: true } }));
  assert.equal(recovered.statusCode, 200);
});

test('request validation: content type, 16 KB body limit, JSON shape and required message', async () => {
  const { handler, openai } = makeHandler();

  let res = await handler(makeEvent({ headers: { 'content-type': 'text/plain' }, body: { message: 'hi' } }));
  assert.equal(res.statusCode, 415);
  assert.deepEqual(parse(res), { error: 'Content-Type must be application/json.' });

  res = await handler(makeEvent({ headers: { 'content-type': 'Application/JSON; charset=utf-8' }, body: { handover: true } }));
  assert.equal(res.statusCode, 200);

  // Exactly 16 KB is accepted.
  const prefix = '{"message":"hi","pad":"';
  const suffix = '"}';
  const exact = prefix + 'x'.repeat(16 * 1024 - prefix.length - suffix.length) + suffix;
  assert.equal(Buffer.byteLength(exact, 'utf8'), 16 * 1024);
  res = await handler(makeEvent({ body: exact }));
  assert.equal(res.statusCode, 200);

  // 16 KB + 1 byte is rejected, including base64-encoded bodies.
  const tooBig = prefix + 'x'.repeat(16 * 1024 - prefix.length - suffix.length + 1) + suffix;
  assert.equal(Buffer.byteLength(tooBig, 'utf8'), 16 * 1024 + 1);
  res = await handler(makeEvent({ body: tooBig }));
  assert.equal(res.statusCode, 413);
  assert.deepEqual(parse(res), { error: 'Request body is too large.' });
  res = await handler(makeEvent({ body: Buffer.from(tooBig).toString('base64'), isBase64Encoded: true }));
  assert.equal(res.statusCode, 413);

  res = await handler(makeEvent({ body: '{bad json' }));
  assert.equal(res.statusCode, 400);
  assert.deepEqual(parse(res), { error: 'Invalid JSON' });
  for (const body of ['[]', 'null', '"text"', '42', 'true']) {
    res = await handler(makeEvent({ body }));
    assert.equal(res.statusCode, 400, body);
    assert.deepEqual(parse(res), { error: 'Invalid JSON' });
  }

  res = await handler(makeEvent({ body: {} }));
  assert.equal(res.statusCode, 400);
  assert.deepEqual(parse(res), { error: 'Message required' });
  res = await handler(makeEvent({ body: { message: '   ' } }));
  assert.equal(res.statusCode, 400);
  res = await handler(makeEvent({ body: { message: 123, handover: false } }));
  assert.equal(res.statusCode, 400);

  // Base64 valid JSON body is decoded.
  res = await handler(makeEvent({
    body: Buffer.from(JSON.stringify({ handover: true })).toString('base64'),
    isBase64Encoded: true,
  }));
  assert.equal(res.statusCode, 200);

  // Only the exactly-16-KB chat request above reached the AI provider; every
  // invalid request was rejected before calling OpenAI.
  assert.equal(openai.calls.length, 1);
});

test('handover sets the conversation to handover without overwriting fields and logs the request', async () => {
  const db = createFakeFirestore({
    seed: {
      conversations: {
        conv_handover_1: { channel: 'web', messages: [{ role: 'user', text: 'hi' }], status: 'active' },
      },
    },
  });
  const { handler, openai } = makeHandler({ db });
  // Even with no OpenAI provider available, handover must succeed.
  const noAi = aiChat.createHandler({
    getDb: () => db,
    getOpenAI: () => { throw new Error('should not be called'); },
    getFieldValue: fakeFieldValue,
    now: () => clock,
  });

  const res = await noAi(makeEvent({
    body: { handover: true, conversationId: 'conv_handover_1', message: 'call me please' },
  }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(parse(res), {
    reply: 'Our team will contact you shortly. Thank you! / Hamari team jald hi aapko contact karegi.',
    conversationId: 'conv_handover_1',
    handover: true,
  });
  const store = db.dump();
  assert.deepEqual(store.conversations.conv_handover_1, {
    channel: 'web',
    messages: [{ role: 'user', text: 'hi' }],
    status: 'handover',
    handoverRequested: true,
    updatedAt: 'SERVER_TS',
  });
  const logDocs = Object.values(store.aiLogs);
  assert.equal(logDocs.length, 1);
  assert.equal(logDocs[0].action, 'handover');
  assert.equal(logDocs[0].input, 'call me please');
  assert.equal(logDocs[0].output, 'human handover requested');
  assert.equal(logDocs[0].model, 'gpt-4o-mini');
  assert.equal(logDocs[0].success, true);
  assert.equal(logDocs[0].latencyMs, 0);
  assert.equal(logDocs[0].createdAt, 'SERVER_TS');
  assert.equal(openai.calls.length, 0);

  // Without a conversation ID nothing is written to conversations.
  const before = db.count('conversations');
  const res2 = await handler(makeEvent({ body: { handover: true, conversationId: 'bad id!' } }));
  assert.equal(res2.statusCode, 200);
  assert.deepEqual(parse(res2), {
    reply: 'Our team will contact you shortly. Thank you! / Hamari team jald hi aapko contact karegi.',
    conversationId: null,
    handover: true,
  });
  assert.equal(db.count('conversations'), before);

  // A failed log write must not break the handover response.
  const res3 = await handler(makeEvent({
    body: { handover: true, conversationId: 'conv_new_handover' },
  }));
  assert.equal(res3.statusCode, 200);
  assert.equal(db.dump().conversations.conv_new_handover.status, 'handover');

  const failingLogs = createFakeFirestore();
  failingLogs.collection = ((original) => (name) => {
    if (name === 'aiLogs') {
      return { add: async () => { throw new Error('log write failed'); } };
    }
    return original(name);
  })(failingLogs.collection.bind(failingLogs));
  const noLog = aiChat.createHandler({
    getDb: () => failingLogs,
    getOpenAI: () => { throw new Error('should not be called'); },
    getFieldValue: fakeFieldValue,
    now: () => clock,
  });
  const res4 = await noLog(makeEvent({ body: { handover: true } }));
  assert.equal(res4.statusCode, 200);
});

test('successful chat creates a conversation, calls OpenAI with verified gym info and logs usage', async () => {
  process.env.OPENAI_MODEL = 'gpt-test-model';
  const db = createFakeFirestore({
    seed: { gymInfo: { main: { name: 'IRONX FITNESS CLUB', phone: '9779767776', timings: '5 AM - 10 PM' } } },
  });
  const ai = fakeOpenAI('  Namaste! Timings are 5 AM to 10 PM.  ', {
    onCall: () => { clock += 250; },
  });
  const { handler } = makeHandler({ db, openai: ai });

  const res = await handler(makeEvent({ body: { message: 'What are the timings?' } }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(parse(res), {
    reply: 'Namaste! Timings are 5 AM to 10 PM.',
    conversationId: 'auto_conversations_1',
  });
  assert.equal(res.headers['Access-Control-Allow-Origin'], ORIGIN);

  assert.equal(ai.calls.length, 1);
  const call = ai.calls[0];
  assert.equal(call.model, 'gpt-test-model');
  assert.equal(call.temperature, 0.4);
  assert.equal(call.max_tokens, 400);
  assert.equal(call.messages[0].role, 'system');
  assert.match(call.messages[0].content, /IRONX FITNESS CLUB/);
  assert.match(call.messages[0].content, /5 AM - 10 PM/);
  assert.match(call.messages[0].content, /9779767776/);
  assert.doesNotMatch(call.messages[0].content, /OPENAI|PRIVATE KEY|secret/i);
  assert.deepEqual(call.messages[1], { role: 'user', content: 'What are the timings?' });

  const store = db.dump();
  const stamp = new Date(clock).toISOString();
  assert.deepEqual(store.conversations.auto_conversations_1, {
    channel: 'web',
    customerName: null,
    customerPhone: null,
    messages: [
      { role: 'user', text: 'What are the timings?', timestamp: stamp },
      { role: 'assistant', text: 'Namaste! Timings are 5 AM to 10 PM.', timestamp: stamp },
    ],
    status: 'active',
    handoverRequested: false,
    createdAt: 'SERVER_TS',
    updatedAt: 'SERVER_TS',
  });
  const logDocs = Object.values(store.aiLogs);
  assert.equal(logDocs.length, 1);
  assert.equal(logDocs[0].action, 'chat_reply');
  assert.equal(logDocs[0].input, 'What are the timings?');
  assert.equal(logDocs[0].output, 'Namaste! Timings are 5 AM to 10 PM.');
  assert.equal(logDocs[0].model, 'gpt-test-model');
  assert.equal(logDocs[0].tokensUsed, 42);
  assert.equal(logDocs[0].latencyMs, 250);
  assert.equal(logDocs[0].success, true);
  assert.deepEqual(logs, { error: [], warn: [] });
});

test('successful chat updates an existing conversation with arrayUnion and creates a missing one with the provided ID', async () => {
  const db = createFakeFirestore({
    seed: {
      conversations: {
        conv_existing_1: {
          channel: 'web',
          messages: [{ role: 'user', text: 'older', timestamp: '2026-12-20T10:00:00.000Z' }],
          status: 'handover',
          handoverRequested: true,
        },
      },
    },
  });
  const { handler } = makeHandler({ db });

  let res = await handler(makeEvent({
    body: { message: 'Hello again', conversationId: 'conv_existing_1' },
  }));
  assert.equal(res.statusCode, 200);
  assert.equal(parse(res).conversationId, 'conv_existing_1');
  let conv = db.dump().conversations.conv_existing_1;
  assert.equal(conv.messages.length, 3);
  assert.equal(conv.messages[0].text, 'older');
  assert.equal(conv.messages[1].role, 'user');
  assert.equal(conv.messages[1].text, 'Hello again');
  assert.equal(conv.messages[2].role, 'assistant');
  assert.equal(conv.status, 'handover'); // unrelated fields preserved by update
  assert.equal(conv.handoverRequested, true);
  assert.equal(conv.updatedAt, 'SERVER_TS');
  assert.equal(db.count('conversations'), 1);

  res = await handler(makeEvent({
    body: { message: 'Start fresh', conversationId: 'conv_brand_new_1' },
  }));
  assert.equal(res.statusCode, 200);
  assert.equal(parse(res).conversationId, 'conv_brand_new_1');
  conv = db.dump().conversations.conv_brand_new_1;
  assert.equal(conv.channel, 'web');
  assert.equal(conv.messages.length, 2);
  assert.equal(conv.messages[0].text, 'Start fresh');
  assert.equal(conv.status, 'active');
  assert.equal(conv.createdAt, 'SERVER_TS');
  assert.equal(conv.updatedAt, 'SERVER_TS');
});

test('chat trims the user message to 1000 chars and the reply to 4000 chars; default model is gpt-4o-mini', async () => {
  const longReply = 'R'.repeat(4500);
  const db = createFakeFirestore();
  const ai = fakeOpenAI(longReply);
  const { handler } = makeHandler({ db, openai: ai });
  const longMessage = `  ${'Q'.repeat(1200)}  `;
  const res = await handler(makeEvent({ body: { message: longMessage } }));
  assert.equal(res.statusCode, 200);
  const data = parse(res);
  assert.equal(data.reply.length, 4000);
  assert.equal(ai.calls[0].model, 'gpt-4o-mini');
  assert.equal(ai.calls[0].messages[1].content.length, 1000);
  assert.equal(ai.calls[0].messages[1].content, 'Q'.repeat(1000));
  const logDoc = Object.values(db.dump().aiLogs)[0];
  assert.equal(logDoc.input.length, 300);
  assert.equal(logDoc.output.length, 500);
});

test('AI log write failures never break a successful chat reply', async () => {
  const base = createFakeFirestore();
  const db = {
    collection(name) {
      if (name === 'aiLogs') return { add: async () => { throw new Error('log failure'); } };
      return base.collection(name);
    },
  };
  const { handler } = makeHandler({ db });
  const res = await handler(makeEvent({ body: { message: 'Hello' } }));
  assert.equal(res.statusCode, 200);
  assert.equal(parse(res).reply, 'Hello from IRONX!');
});

test('missing database configuration returns sanitized 503 and logs only a safe error line', async () => {
  const secretMessage = 'FIREBASE_SERVICE_ACCOUNT missing PRIVATE KEY at C:/secret/path';
  const handler = aiChat.createHandler({
    getDb: () => {
      const err = new Error(secretMessage);
      err.code = 'IRONX_CONFIG';
      throw err;
    },
    getOpenAI: () => { throw new Error('should not be called'); },
    getFieldValue: fakeFieldValue,
    now: () => clock,
  });
  const res = await handler(makeEvent({ body: { message: 'hi' } }));
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(parse(res), {
    error: 'AI assistant is temporarily unavailable. Please try again shortly or call 9779767776.',
  });
  assert.equal(res.body.includes('secret'), false);
  assert.equal(res.body.includes('PRIVATE KEY'), false);
  assert.deepEqual(logs.error, ['ai-chat failed code=IRONX_CONFIG: Error']);
});

test('no OpenAI API key or missing OpenAI client returns sanitized 503', async () => {
  // Uses the real default OpenAI loader without OPENAI_API_KEY.
  const db = createFakeFirestore();
  const handler = aiChat.createHandler({
    getDb: () => db,
    getFieldValue: fakeFieldValue,
    now: () => clock,
  });
  const res = await handler(makeEvent({ body: { message: 'hi' } }));
  assert.equal(res.statusCode, 503);
  assert.deepEqual(parse(res), {
    error: 'AI assistant is temporarily unavailable. Please try again shortly or call 9779767776.',
  });
  assert.equal(db.count('conversations'), 0);
  assert.deepEqual(logs.error, ['ai-chat failed code=IRONX_CONFIG: Error']);

  // Provider configuration errors thrown by an injected factory are also 503.
  logs = { error: [], warn: [] };
  const { handler: h2 } = makeHandler({
    getOpenAI: () => {
      const err = new Error('OPENAI_API_KEY=sk-secret-value');
      err.code = 'IRONX_CONFIG';
      throw err;
    },
  });
  const res2 = await h2(makeEvent({ body: { message: 'hi' } }));
  assert.equal(res2.statusCode, 503);
  assert.equal(res2.body.includes('sk-secret-value'), false);
  assert.deepEqual(logs.error, ['ai-chat failed code=IRONX_CONFIG: Error']);
});

test('OpenAI provider failures return a sanitized 500, log only error codes and record a failed aiLog', async () => {
  const providerError = new Error('Incorrect API key provided: sk-live-secret-key-123');
  providerError.code = 'invalid_api_key';
  const ai = fakeOpenAI(providerError);
  const { handler, db } = makeHandler({ openai: ai });

  const res = await handler(makeEvent({ body: { message: 'Hello there' } }));
  assert.equal(res.statusCode, 500);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(parse(res), {
    error: 'AI assistant is temporarily unavailable. Please try again or contact us at 9779767776.',
  });
  assert.equal(res.body.includes('sk-live-secret-key-123'), false);
  assert.deepEqual(logs.error, ['ai-chat failed code=invalid_api_key: Error']);
  assert.equal(db.count('conversations'), 0);

  const logDocs = Object.values(db.dump().aiLogs);
  assert.equal(logDocs.length, 1);
  assert.equal(logDocs[0].action, 'chat_reply');
  assert.equal(logDocs[0].success, false);
  assert.equal(logDocs[0].error, 'invalid_api_key');
  assert.equal(logDocs[0].output, '');
  assert.equal(logDocs[0].input, 'Hello there');
});

test('empty AI replies and conversation write failures return a sanitized 500', async () => {
  const { handler: emptyHandler, db: emptyDb } = makeHandler({ openai: fakeOpenAI('   ') });
  let res = await emptyHandler(makeEvent({ body: { message: 'Hello' } }));
  assert.equal(res.statusCode, 500);
  assert.equal(parse(res).error, 'AI assistant is temporarily unavailable. Please try again or contact us at 9779767776.');
  assert.equal(emptyDb.count('conversations'), 0);
  assert.deepEqual(logs.error, ['ai-chat failed: Error']);
  assert.equal(Object.values(emptyDb.dump().aiLogs)[0].error, 'AI_ERROR');

  // Conversation persistence failures are also sanitized.
  logs = { error: [], warn: [] };
  const base = createFakeFirestore();
  const failingDb = {
    collection(name) {
      if (name === 'conversations') return { add: async () => { throw new Error('Firestore secret detail'); } };
      return base.collection(name);
    },
  };
  const handler = aiChat.createHandler({
    getDb: () => failingDb,
    getOpenAI: () => fakeOpenAI().client,
    getFieldValue: fakeFieldValue,
    now: () => clock,
  });
  res = await handler(makeEvent({ body: { message: 'Hello' } }));
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.includes('secret'), false);
  assert.deepEqual(logs.error, ['ai-chat failed: Error']);
});

test('owner assistant verifies a Firebase owner claim and retrieves only question-specific private facts', async () => {
  const db = createFakeFirestore({ seed: {
    members: { m1: { name: 'Asha Singh', memberId: 'M0001', phone: '9876543210' } },
    membershipPeriods: { p1: { memberDocId: 'm1', memberId: 'M0001', planName: 'Monthly', amount: 1500, amountPaid: 500, paymentStatus: 'Partial', lifecycleStatus: 'Current', expiryDate: '2027-01-20' } },
  } });
  const ai = fakeOpenAI('Asha Singh owes ₹1,000.');
  const token = 'owner-token-long-enough.signature.payload';
  const { handler } = makeHandler({ db, openai: ai, getAuth: () => ({ verifyIdToken: async (actual, checkRevoked) => { assert.equal(actual, token); assert.equal(checkRevoked, true); return { uid: 'owner-1', owner: true }; } }) });
  const res = await handler(makeEvent({ headers: { authorization: `Bearer ${token}` }, body: { mode: 'owner', message: 'Who has pending payments?' } }));
  assert.equal(res.statusCode, 200);
  assert.equal(parse(res).mode, 'owner');
  const prompt = ai.calls[0].messages[0].content;
  assert.match(prompt, /Asha Singh/);
  assert.match(prompt, /getPendingPayments/);
  assert.doesNotMatch(prompt, /9876543210/);
});

test('owner assistant rejects missing owner claims before calling OpenAI', async () => {
  const ai = fakeOpenAI('This must not be used.');
  const token = 'owner-token-long-enough.signature.payload';
  const { handler } = makeHandler({ openai: ai, getAuth: () => ({ verifyIdToken: async () => ({ uid: 'ordinary-user', owner: 'true' }) }) });
  const res = await handler(makeEvent({ headers: { authorization: `Bearer ${token}` }, body: { mode: 'owner', message: 'What is net income?' } }));
  assert.equal(res.statusCode, 403);
  assert.equal(ai.calls.length, 0);
});
