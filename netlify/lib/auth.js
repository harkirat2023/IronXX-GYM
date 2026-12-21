'use strict';

const { getHeader } = require('./http');

const OWNER_CLAIM = 'owner';
const MAX_TOKEN_LENGTH = 4096;

/**
 * Extract a Firebase ID token from `Authorization: Bearer <token>`.
 * Returns '' for missing, malformed or oversized headers.
 */
function extractBearerToken(event) {
  const header = String(getHeader(event, 'authorization') || '').trim();
  if (!header || header.length > MAX_TOKEN_LENGTH + 7) return '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return '';
  const token = match[1];
  if (token.length < 20 || token.length > MAX_TOKEN_LENGTH) return '';
  if (token.split('.').length !== 3) return '';
  return token;
}

/**
 * Owner authorization is a server-signed Firebase custom claim:
 * `owner === true` (strict boolean). Body/query/header-supplied values are
 * never consulted, and string values such as "true" are rejected.
 */
function isOwnerClaims(claims) {
  return Boolean(claims && typeof claims === 'object' && claims[OWNER_CLAIM] === true);
}

module.exports = {
  OWNER_CLAIM,
  MAX_TOKEN_LENGTH,
  extractBearerToken,
  isOwnerClaims,
};
