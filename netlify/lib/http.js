'use strict';

function getHeader(event, name) {
  const headers = (event && event.headers) || {};
  const wanted = String(name || '').toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) return headers[key];
  }
  return '';
}

function normalizeOrigin(origin) {
  return String(origin || '').trim().replace(/\/+$/, '');
}

function configuredOrigins() {
  const values = [];
  for (const key of ['ALLOWED_ORIGIN', 'ALLOWED_ORIGINS', 'SITE_URL', 'URL', 'DEPLOY_PRIME_URL']) {
    const raw = process.env[key];
    if (!raw) continue;
    for (const item of String(raw).split(',')) {
      const normalized = normalizeOrigin(item);
      if (normalized) values.push(normalized);
    }
  }
  return values;
}

/**
 * Same-origin browser requests are always allowed. Cross-origin browser
 * requests are allowed only when the origin is explicitly configured.
 * Requests without an Origin header (server-to-server/curl) are not rejected
 * here; they are still subject to validation, rate limiting and deduplication.
 */
function isAllowedOrigin(event, origin) {
  if (!origin) return true;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;

  if (configuredOrigins().includes(normalized)) return true;

  try {
    const parsed = new URL(normalized);
    const host = getHeader(event, 'host');
    if (host && parsed.host === host) return true;
  } catch (_) {
    return false;
  }

  return false;
}

function corsHeaders(event, origin, methods, allowedHeaders) {
  const headers = {
    Vary: 'Origin',
    'Access-Control-Allow-Methods': methods || 'GET, OPTIONS',
    'Access-Control-Allow-Headers': allowedHeaders || 'Content-Type',
    'Access-Control-Max-Age': '600',
  };
  if (origin && isAllowedOrigin(event, origin)) {
    headers['Access-Control-Allow-Origin'] = normalizeOrigin(origin);
  }
  return headers;
}

function jsonResponse(statusCode, payload, extraHeaders) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders || {}),
    },
    body: JSON.stringify(payload),
  };
}

function logError(scope, err) {
  // Log only the error code and constructor name. Request bodies, tokens,
  // passwords, service-account material and arbitrary error messages (which
  // may embed document data) are deliberately never logged.
  const rawCode = err && err.code ? String(err.code) : '';
  const code = rawCode ? ` code=${rawCode.slice(0, 80)}` : '';
  const kind = err && err.name ? String(err.name).slice(0, 60) : 'Error';
  console.error(`${scope} failed${code}: ${kind}`);
}

module.exports = {
  getHeader,
  normalizeOrigin,
  configuredOrigins,
  isAllowedOrigin,
  corsHeaders,
  jsonResponse,
  logError,
};
