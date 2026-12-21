'use strict';

const { loadPublicSiteData } = require('../lib/public-data');
const { jsonResponse, logError } = require('../lib/http');

const CORS_HEADERS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'X-Content-Type-Options': 'nosniff',
});

const CACHE_CONTROL = 'public, max-age=60, s-maxage=300, stale-while-revalidate=600';
const UNAVAILABLE_MESSAGE = 'Site information is temporarily unavailable. Please try again shortly.';

function defaultGetDb() {
  // Required lazily so this module can be imported by tests/tools without the
  // Firebase Admin dependency, and so a missing env var yields a clean 503.
  return require('../lib/firebase-admin').getDb();
}

function createHandler({ getDb: getDbImpl = defaultGetDb, load = loadPublicSiteData } = {}) {
  return async function handler(event) {
    const method = String((event && event.httpMethod) || 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      return { statusCode: 204, headers: CORS_HEADERS, body: '' };
    }

    if (method !== 'GET') {
      return jsonResponse(
        405,
        { error: 'Method not allowed.' },
        { ...CORS_HEADERS, Allow: 'GET, OPTIONS' }
      );
    }

    try {
      const db = getDbImpl();
      const data = await load(db);
      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': CACHE_CONTROL,
          ...CORS_HEADERS,
        },
        body: JSON.stringify(data),
      };
    } catch (err) {
      logError('public-site-data', err);
      return jsonResponse(
        503,
        { error: UNAVAILABLE_MESSAGE },
        { ...CORS_HEADERS, 'Cache-Control': 'no-store' }
      );
    }
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();
