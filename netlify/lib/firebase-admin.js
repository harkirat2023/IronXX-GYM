'use strict';

/**
 * Lazy Firebase Admin loader.
 *
 * `firebase-admin` is required only when a helper is actually used, so unit
 * tests and missing-env deployments do not crash at module load time.
 * The raw service-account value is never logged or returned to a client.
 */

function getAdmin() {
  // eslint-disable-next-line global-require
  return require('firebase-admin');
}

/**
 * Parse and validate the Firebase service account JSON from the environment.
 * The raw value is never logged or returned to a client.
 */
function parseServiceAccount(raw) {
  if (!raw || typeof raw !== 'string' || !raw.trim()) {
    const err = new Error('Firebase Admin configuration is missing.');
    err.code = 'IRONX_CONFIG';
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    const err = new Error('Firebase Admin configuration is invalid.');
    err.code = 'IRONX_CONFIG';
    throw err;
  }

  if (parsed && typeof parsed.private_key === 'string') {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  }

  if (
    !parsed ||
    typeof parsed.project_id !== 'string' ||
    typeof parsed.client_email !== 'string' ||
    typeof parsed.private_key !== 'string' ||
    !parsed.private_key.includes('BEGIN PRIVATE KEY')
  ) {
    const err = new Error('Firebase Admin configuration is invalid.');
    err.code = 'IRONX_CONFIG';
    throw err;
  }

  return parsed;
}

/**
 * Initialize (once) and return the default Firebase Admin app.
 * Throws an IRONX_CONFIG error when the service account is missing/invalid.
 */
function getAdminApp() {
  const admin = getAdmin();
  if (admin.apps && admin.apps.length) return admin.app();
  const credential = admin.credential.cert(parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT));
  return admin.initializeApp({ credential });
}

function getDb() {
  const admin = getAdmin();
  return admin.firestore(getAdminApp());
}

function getAuth() {
  const admin = getAdmin();
  return admin.auth(getAdminApp());
}

function isConfigError(err) {
  return Boolean(err && err.code === 'IRONX_CONFIG');
}

module.exports = {
  getAdminApp,
  getDb,
  getAuth,
  isConfigError,
  parseServiceAccount,
};
