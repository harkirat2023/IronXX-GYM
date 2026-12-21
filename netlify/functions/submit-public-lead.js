'use strict';

const {
  getHeader,
  isAllowedOrigin,
  corsHeaders,
  jsonResponse,
  logError,
} = require('../lib/http');
const {
  LIMITS,
  validateLeadPayload,
  hashKey,
  getClientIp,
  makeError,
} = require('../lib/lead-validation');

const SUCCESS_MESSAGE =
  'Thank you! Your enquiry has been received. Our team at IRONX FITNESS CLUB will contact you soon.';

function defaultGetDb() {
  // Required lazily so tests can inject a fake database and a missing
  // service-account env var produces a controlled 503 instead of a crash.
  return require('../lib/firebase-admin').getDb();
}

function createHandler({ getDb: getDbImpl = defaultGetDb, now = () => Date.now() } = {}) {
  return async function handler(event) {
    const origin = getHeader(event, 'origin');
    const method = String((event && event.httpMethod) || 'GET').toUpperCase();
    const cors = corsHeaders(event, origin, 'POST, OPTIONS');

    if (method === 'OPTIONS') {
      if (origin && !isAllowedOrigin(event, origin)) {
        return { statusCode: 403, headers: { 'X-Content-Type-Options': 'nosniff' }, body: '' };
      }
      return { statusCode: 204, headers: cors, body: '' };
    }

    if (method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed.' }, { ...cors, Allow: 'POST, OPTIONS' });
    }

    if (origin && !isAllowedOrigin(event, origin)) {
      return jsonResponse(
        403,
        { error: 'This request origin is not allowed.' },
        { 'X-Content-Type-Options': 'nosniff' }
      );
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
      return jsonResponse(400, { error: 'Invalid request body.' }, cors);
    }

    if (Buffer.byteLength(rawBody, 'utf8') > LIMITS.bodyBytes) {
      return jsonResponse(413, { error: 'Request body is too large.' }, cors);
    }

    let body;
    try {
      body = JSON.parse(rawBody || '{}');
    } catch (_) {
      return jsonResponse(400, { error: 'Invalid JSON body.' }, cors);
    }

    const currentMs = now();
    const validation = validateLeadPayload(body, currentMs);

    if (!validation.ok) {
      if (validation.spam) {
        // Quietly accept honeypot / instant-bot submissions without writing to Firestore.
        return jsonResponse(200, { ok: true, message: SUCCESS_MESSAGE }, cors);
      }
      return jsonResponse(
        422,
        {
          error: 'Please check the highlighted fields and try again.',
          fields: validation.errors,
        },
        cors
      );
    }

    let db;
    try {
      db = getDbImpl();
    } catch (err) {
      logError('submit-public-lead', err);
      return jsonResponse(
        503,
        { error: 'Enquiries are temporarily unavailable. Please try again shortly or contact the gym directly.' },
        cors
      );
    }

    // 1) Atomic per-IP throttle (works across concurrent function instances).
    const ip = getClientIp(event);
    const rateRef = db.collection('leadRateLimits').doc(hashKey(`ip:${ip}`));
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(rateRef);
        const data = snap && snap.exists ? snap.data() || {} : null;
        const windowExpired =
          !data ||
          typeof data.windowStart !== 'number' ||
          currentMs < data.windowStart ||
          currentMs - data.windowStart >= LIMITS.ipWindowMs;

        if (windowExpired) {
          tx.set(rateRef, { windowStart: currentMs, count: 1, updatedAt: currentMs });
          return;
        }

        const count = Number(data.count) || 0;
        if (count >= LIMITS.ipMaxPerWindow) {
          const err = makeError('RATE_LIMITED', 'Too many enquiries from this connection.');
          err.retryAfterSec = Math.max(1, Math.ceil((LIMITS.ipWindowMs - (currentMs - data.windowStart)) / 1000));
          throw err;
        }

        tx.update(rateRef, { count: count + 1, updatedAt: currentMs });
      });
    } catch (err) {
      if (err && err.code === 'RATE_LIMITED') {
        const headers = { ...cors };
        if (err.retryAfterSec) headers['Retry-After'] = String(err.retryAfterSec);
        return jsonResponse(
          429,
          { error: 'Too many enquiries from this connection. Please try again in a little while.' },
          headers
        );
      }
      logError('submit-public-lead', err);
      return jsonResponse(
        503,
        { error: 'We could not submit your enquiry right now. Please try again shortly or contact the gym directly.' },
        cors
      );
    }

    // 2) Atomic per-phone duplicate prevention + lead creation.
    const value = validation.value;
    const timestamp = new Date(currentMs).toISOString();
    const dedupeRef = db.collection('leadDedupe').doc(hashKey(`phone:${value.phone}`));
    let leadId = '';

    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(dedupeRef);
        const existing = snap && snap.exists ? snap.data() || {} : null;
        if (existing && typeof existing.expiresAt === 'number' && existing.expiresAt > currentMs) {
          throw makeError('DUPLICATE_LEAD', 'A recent enquiry from this phone number already exists.');
        }

        const leadRef = db.collection('leads').doc();
        const lead = {
          name: value.name,
          phone: value.phone,
          email: value.email,
          planInterest: value.planInterest,
          status: 'New',
          followUpDate: '',
          source: 'Website',
          enquiry: value.message,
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
        };

        tx.set(leadRef, lead);
        tx.set(dedupeRef, {
          leadId: leadRef.id,
          createdAt: currentMs,
          expiresAt: currentMs + LIMITS.duplicateWindowMs,
        });
        leadId = leadRef.id;
      });
    } catch (err) {
      if (err && err.code === 'DUPLICATE_LEAD') {
        return jsonResponse(
          409,
          {
            error:
              "We've already received a recent enquiry from this phone number. Please call or WhatsApp us if you need to update it.",
          },
          cors
        );
      }
      logError('submit-public-lead', err);
      return jsonResponse(
        503,
        { error: 'We could not submit your enquiry right now. Please try again shortly or contact the gym directly.' },
        cors
      );
    }

    return jsonResponse(200, { ok: true, message: SUCCESS_MESSAGE, leadId }, cors);
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();
