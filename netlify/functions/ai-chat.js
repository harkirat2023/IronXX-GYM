'use strict';

const {
  getHeader,
  isAllowedOrigin,
  corsHeaders,
  jsonResponse,
  logError,
} = require('../lib/http');
const { getClientIp } = require('../lib/lead-validation');
const { createRateLimiter } = require('../lib/rate-limit');

const MAX_BODY_BYTES = 16 * 1024;
const CONFIG_ERROR_MESSAGE = 'AI assistant is temporarily unavailable. Please try again shortly or call 9779767776.';
const GENERIC_ERROR_MESSAGE = 'AI assistant is temporarily unavailable. Please try again or contact us at 9779767776.';

function configError(message) {
  const err = new Error(message || 'AI configuration is missing.');
  err.code = 'IRONX_CONFIG';
  return err;
}

function defaultGetDb() {
  // Lazy: a missing FIREBASE_SERVICE_ACCOUNT produces a controlled 503, not a module-load crash.
  return require('../lib/firebase-admin').getDb();
}

function defaultGetOpenAI() {
  const apiKey = String(process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey) throw configError('OPENAI_API_KEY is missing.');
  let OpenAI;
  try {
    // eslint-disable-next-line global-require
    OpenAI = require('openai');
  } catch (_) {
    throw configError('openai dependency is unavailable.');
  }
  return new OpenAI({ apiKey });
}

function defaultFieldValue() {
  // eslint-disable-next-line global-require
  return require('firebase-admin').firestore.FieldValue;
}

function createHandler({
  getDb = defaultGetDb,
  getOpenAI = defaultGetOpenAI,
  getFieldValue = defaultFieldValue,
  now = () => Date.now(),
  rateLimit = { windowMs: 60 * 1000, max: 20 },
} = {}) {
  const limiter = createRateLimiter({ windowMs: rateLimit.windowMs, max: rateLimit.max, now });
  const ALLOWED_HEADERS = 'Content-Type';

  return async function handler(event) {
    const origin = getHeader(event, 'origin');
    const method = String((event && event.httpMethod) || 'GET').toUpperCase();
    const cors = corsHeaders(event, origin, 'POST, OPTIONS', ALLOWED_HEADERS);

    if (method === 'OPTIONS') {
      if (origin && !isAllowedOrigin(event, origin)) {
        return { statusCode: 403, headers: { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }, body: '' };
      }
      return { statusCode: 204, headers: cors, body: '' };
    }
    if (method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' }, { ...cors, Allow: 'POST, OPTIONS' });
    }
    if (origin && !isAllowedOrigin(event, origin)) {
      return jsonResponse(403, { error: 'This request origin is not allowed.' }, { 'X-Content-Type-Options': 'nosniff' });
    }

    const ip = getClientIp(event);
    const rate = limiter.check(ip);
    if (!rate.allowed) {
      const headers = { ...cors };
      if (rate.retryAfterSec) headers['Retry-After'] = String(rate.retryAfterSec);
      return jsonResponse(429, { error: 'Too many requests. Please wait a moment and try again.' }, headers);
    }

    const contentType = getHeader(event, 'content-type');
    if (!/^application\/json\b/i.test(String(contentType))) {
      return jsonResponse(415, { error: 'Content-Type must be application/json.' }, cors);
    }

    let rawBody;
    try {
      rawBody = event.isBase64Encoded
        ? Buffer.from(String(event.body || ''), 'base64').toString('utf8')
        : String(event.body || '');
    } catch (_) {
      return jsonResponse(400, { error: 'Invalid JSON' }, cors);
    }
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
      return jsonResponse(413, { error: 'Request body is too large.' }, cors);
    }

    let body;
    try {
      body = JSON.parse(rawBody || '{}');
    } catch (_) {
      return jsonResponse(400, { error: 'Invalid JSON' }, cors);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse(400, { error: 'Invalid JSON' }, cors);
    }

    const message = (typeof body.message === 'string' ? body.message : '').trim().slice(0, 1000);
    const conversationId = typeof body.conversationId === 'string' && /^[A-Za-z0-9_-]{6,128}$/.test(body.conversationId)
      ? body.conversationId
      : null;
    const handover = body.handover === true;

    if (!message && !handover) {
      return jsonResponse(400, { error: 'Message required' }, cors);
    }

    const start = now();
    let db;
    try {
      db = getDb();
    } catch (err) {
      logError('ai-chat', err);
      return jsonResponse(503, { error: CONFIG_ERROR_MESSAGE }, cors);
    }

    const model = String(process.env.OPENAI_MODEL || 'gpt-4o-mini').trim().slice(0, 80) || 'gpt-4o-mini';

    try {
      const fieldValue = getFieldValue();

      // ---- handover path ----
      if (handover) {
        if (conversationId) {
          await db.collection('conversations').doc(conversationId).set({
            status: 'handover',
            handoverRequested: true,
            updatedAt: fieldValue.serverTimestamp(),
          }, { merge: true });
        }
        try {
          await db.collection('aiLogs').add({
            action: 'handover',
            input: message.slice(0, 200),
            output: 'human handover requested',
            model,
            success: true,
            latencyMs: Math.max(0, now() - start),
            createdAt: fieldValue.serverTimestamp(),
          });
        } catch (_) { /* logging must not break the reply */ }
        return jsonResponse(200, {
          reply: 'Our team will contact you shortly. Thank you! / Hamari team jald hi aapko contact karegi.',
          conversationId,
          handover: true,
        }, cors);
      }

      // ---- verified gym info ----
      const gymDoc = await db.collection('gymInfo').doc('main').get();
      const gymInfo = gymDoc && gymDoc.exists && typeof gymDoc.data === 'function' ? (gymDoc.data() || {}) : {};

      const systemPrompt = `You are the official AI assistant of IRONX FITNESS CLUB – UNISEX, Batala, Punjab, India.
You must answer ONLY using the verified information provided below. Never invent prices, offers, timings or policies.
If the answer is not in the verified info, say you don't know and offer to connect to a human.
Reply in the same language the user uses (Hindi, English, or Hinglish). Keep replies short, friendly and professional.
Always mention contact number 9779767776 when helpful.

VERIFIED GYM INFO (JSON):
${JSON.stringify(gymInfo)}`;

      // ---- OpenAI (configuration errors are 503, provider errors are 500) ----
      let openai;
      try {
        openai = getOpenAI();
      } catch (err) {
        logError('ai-chat', err);
        return jsonResponse(503, { error: CONFIG_ERROR_MESSAGE }, cors);
      }
      const completion = await openai.chat.completions.create({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: message },
        ],
        temperature: 0.4,
        max_tokens: 300,
      });
      const rawReply = completion && completion.choices && completion.choices[0]
        && completion.choices[0].message && completion.choices[0].message.content;
      const reply = String(rawReply == null ? '' : rawReply).trim().slice(0, 4000);
      if (!reply) throw new Error('Empty AI reply');
      const tokens = completion.usage ? Number(completion.usage.total_tokens) || 0 : 0;

      // ---- save conversation ----
      const stamp = new Date(now()).toISOString();
      const userMessage = { role: 'user', text: message, timestamp: stamp };
      const assistantMessage = { role: 'assistant', text: reply, timestamp: stamp };
      let savedConversationId = conversationId;
      if (conversationId) {
        const convRef = db.collection('conversations').doc(conversationId);
        const convSnap = await convRef.get();
        if (convSnap && convSnap.exists) {
          await convRef.update({
            messages: fieldValue.arrayUnion(userMessage, assistantMessage),
            updatedAt: fieldValue.serverTimestamp(),
          });
        } else {
          await convRef.set({
            channel: 'web',
            customerName: null,
            customerPhone: null,
            messages: [userMessage, assistantMessage],
            status: 'active',
            handoverRequested: false,
            createdAt: fieldValue.serverTimestamp(),
            updatedAt: fieldValue.serverTimestamp(),
          });
        }
        savedConversationId = conversationId;
      } else {
        const convRef = await db.collection('conversations').add({
          channel: 'web',
          customerName: null,
          customerPhone: null,
          messages: [userMessage, assistantMessage],
          status: 'active',
          handoverRequested: false,
          createdAt: fieldValue.serverTimestamp(),
          updatedAt: fieldValue.serverTimestamp(),
        });
        savedConversationId = convRef.id;
      }

      try {
        await db.collection('aiLogs').add({
          action: 'chat_reply',
          input: message.slice(0, 300),
          output: reply.slice(0, 500),
          model,
          tokensUsed: tokens,
          latencyMs: Math.max(0, now() - start),
          success: true,
          createdAt: fieldValue.serverTimestamp(),
        });
      } catch (_) { /* logging must not break the reply */ }

      return jsonResponse(200, { reply, conversationId: savedConversationId }, cors);
    } catch (err) {
      logError('ai-chat', err);
      try {
        const fieldValue = getFieldValue();
        await db.collection('aiLogs').add({
          action: 'chat_reply',
          input: message.slice(0, 300),
          output: '',
          model,
          tokensUsed: 0,
          latencyMs: Math.max(0, now() - start),
          success: false,
          error: String((err && err.code) || 'AI_ERROR').slice(0, 80),
          createdAt: fieldValue.serverTimestamp(),
        });
      } catch (_) { /* ignore logging failures */ }
      return jsonResponse(500, { error: GENERIC_ERROR_MESSAGE }, cors);
    }
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();
