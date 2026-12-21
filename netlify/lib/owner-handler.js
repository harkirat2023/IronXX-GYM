'use strict';

const {
  getHeader,
  isAllowedOrigin,
  corsHeaders,
  jsonResponse,
  logError,
} = require('./http');
const { extractBearerToken, isOwnerClaims } = require('./auth');
const { getClientIp } = require('./lead-validation');
const { createRateLimiter } = require('./rate-limit');

const MAX_BODY_BYTES = 16 * 1024;

function defaultGetAuth() {
  // Required lazily so tests can inject fakes and missing env yields a clean 503.
  return require('./firebase-admin').getAuth();
}

function defaultGetDb() {
  return require('./firebase-admin').getDb();
}

function defaultVerifyIdToken(auth, token) {
  return auth.verifyIdToken(token, true);
}

function defaultAction() {
  throw new Error('Owner handler is missing an action.');
}

/**
 * Wrap an owner-only POST endpoint with:
 * - method + origin/CORS checks
 * - Firebase ID token verification (server-side, rejects revoked tokens)
 * - strict `owner === true` custom-claim check
 * - per-instance rate limiting keyed by uid + IP
 * - JSON content-type / 16 KB body limit
 * - safe error responses (never echoes stack traces, secrets or tokens)
 */
function createOwnerHandler({
  scope = 'owner-api',
  action = defaultAction,
  getDb = defaultGetDb,
  getAuth = defaultGetAuth,
  verifyIdToken = defaultVerifyIdToken,
  now = () => Date.now(),
  rateLimit = { windowMs: 60 * 1000, max: 30 },
} = {}) {
  const limiter = createRateLimiter({ windowMs: rateLimit.windowMs, max: rateLimit.max, now });
  const ALLOWED_HEADERS = 'Content-Type, Authorization';
  const UNAUTHENTICATED_MESSAGE = 'Authentication required. Please sign in again.';
  const INVALID_TOKEN_MESSAGE = 'Invalid or expired authentication token. Please sign in again.';
  const FORBIDDEN_MESSAGE = 'Owner access required.';
  const CONFIG_MESSAGE = 'The membership service is not configured yet. Please try again later.';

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
      return jsonResponse(405, { error: 'Method not allowed.' }, { ...cors, Allow: 'POST, OPTIONS' });
    }

    if (origin && !isAllowedOrigin(event, origin)) {
      return jsonResponse(403, { error: 'This request origin is not allowed.' }, { 'X-Content-Type-Options': 'nosniff' });
    }

    // Authentication: missing/malformed Authorization header.
    const token = extractBearerToken(event);
    if (!token) {
      return jsonResponse(401, { error: UNAUTHENTICATED_MESSAGE }, { ...cors, 'WWW-Authenticate': 'Bearer' });
    }

    // Verify the Firebase ID token on the server. Never trust uid/email/claims
    // sent in the request body or query string.
    let auth;
    try {
      auth = getAuth();
    } catch (err) {
      // Missing/invalid service-account config or Admin SDK load problem.
      logError(scope, err);
      return jsonResponse(503, { error: CONFIG_MESSAGE }, cors);
    }
    let claims;
    try {
      claims = await verifyIdToken(auth, token);
    } catch (err) {
      // Log only the Firebase error code, never the token or full error object.
      const code = err && err.code ? String(err.code).slice(0, 80) : 'unknown';
      console.warn(`${scope} auth rejected code=${code}`);
      return jsonResponse(401, { error: INVALID_TOKEN_MESSAGE }, { ...cors, 'WWW-Authenticate': 'Bearer' });
    }

    if (!claims || typeof claims !== 'object' || !isOwnerClaims(claims)) {
      return jsonResponse(403, { error: FORBIDDEN_MESSAGE }, cors);
    }

    const uid = String(claims.user_id || claims.uid || claims.sub || 'owner');
    const rate = limiter.check(`${uid}:${getClientIp(event)}`);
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
      return jsonResponse(400, { error: 'Invalid request body.' }, cors);
    }
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
      return jsonResponse(413, { error: 'Request body is too large.' }, cors);
    }

    let body;
    try {
      body = JSON.parse(rawBody || '{}');
    } catch (_) {
      return jsonResponse(400, { error: 'Invalid JSON body.' }, cors);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse(400, { error: 'Invalid request body.' }, cors);
    }

    let db;
    try {
      db = getDb();
    } catch (err) {
      logError(scope, err);
      return jsonResponse(503, { error: CONFIG_MESSAGE }, cors);
    }

    try {
      const result = await action({ db, body, claims, now, event });
      return jsonResponse(200, result, cors);
    } catch (err) {
      if (err && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 500) {
        const payload = { error: err.message, code: err.code || 'REQUEST_FAILED' };
        if (err.fields && typeof err.fields === 'object') payload.fields = err.fields;
        if (err.details && typeof err.details === 'object') Object.assign(payload, err.details);
        return jsonResponse(err.statusCode, payload, cors);
      }
      logError(scope, err);
      return jsonResponse(500, { error: 'Could not complete the request. Please try again.' }, cors);
    }
  };
}

module.exports = {
  MAX_BODY_BYTES,
  createOwnerHandler,
};
