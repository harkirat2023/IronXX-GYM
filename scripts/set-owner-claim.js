#!/usr/bin/env node
'use strict';

/**
 * Assign or remove the IRONX owner custom claim using the Firebase Admin SDK.
 * This is the ONLY supported way to grant dashboard owner access. Claims are
 * never assigned from the browser or from a public endpoint.
 *
 * Usage:
 *   node scripts/set-owner-claim.js <OWNER_FIREBASE_UID>
 *   node scripts/set-owner-claim.js <OWNER_FIREBASE_UID> --remove
 *
 * Credentials (never committed):
 *   FIREBASE_SERVICE_ACCOUNT       service-account JSON as one line, or
 *   GOOGLE_APPLICATION_CREDENTIALS path to a service-account JSON file.
 *
 * The script also revokes the user's refresh tokens so old sessions must
 * obtain a fresh ID token containing the updated claim.
 */

const path = require('node:path');
const { parseServiceAccount } = require('../netlify/lib/firebase-admin');

function loadAdmin() {
  try {
    // Resolves when firebase-admin is installed at the repository root.
    return require('firebase-admin');
  } catch (_) {
    try {
      // Supports `npm install --prefix netlify/functions` without a root package.json.
      const nested = path.join(__dirname, '..', 'netlify', 'functions', 'node_modules', 'firebase-admin');
      return require(nested);
    } catch (_err) {
      const err = new Error('firebase-admin is not installed. Run: npm install --prefix netlify/functions');
      err.code = 'IRONX_ADMIN_MISSING';
      throw err;
    }
  }
}

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  let remove = false;
  let help = false;
  let uid = '';
  for (const arg of args) {
    if (arg === '--remove' || arg === '--revoke-owner') remove = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (!uid) uid = String(arg).trim();
    else return { error: 'Unexpected extra argument.' };
  }
  if (!help && !uid && process.env.OWNER_UID) uid = String(process.env.OWNER_UID).trim();
  if (!help) {
    if (!uid) return { error: 'Owner Firebase UID is required.' };
    if (uid.length > 128 || /\s/.test(uid)) return { error: 'Owner Firebase UID is invalid.' };
  }
  return { uid, remove, help };
}

/**
 * Set or remove `owner: true` while preserving any unrelated custom claims.
 * Revokes refresh tokens afterwards so old sessions must refresh their ID token.
 */
async function applyOwnerClaim(auth, uid, { remove = false } = {}) {
  if (!auth || typeof auth.getUser !== 'function' || typeof auth.setCustomUserClaims !== 'function') {
    throw new Error('A Firebase Admin Auth instance is required.');
  }
  const trimmed = typeof uid === 'string' ? uid.trim() : '';
  if (!trimmed || /\s/.test(trimmed)) {
    throw new Error('Owner Firebase UID is required.');
  }
  const user = await auth.getUser(trimmed);
  const existing = user && user.customClaims && typeof user.customClaims === 'object' ? { ...user.customClaims } : {};
  const next = { ...existing };
  if (remove) delete next.owner;
  else next.owner = true;
  await auth.setCustomUserClaims(trimmed, Object.keys(next).length ? next : null);
  if (typeof auth.revokeRefreshTokens === 'function') {
    await auth.revokeRefreshTokens(trimmed);
  }
  return {
    uid: trimmed,
    email: user && user.email ? user.email : '',
    customClaims: next,
    removed: Boolean(remove),
    refreshTokensRevoked: true,
  };
}

function usage() {
  return [
    'IRONX owner claim setup',
    '',
    'Usage:',
    '  node scripts/set-owner-claim.js <OWNER_FIREBASE_UID>',
    '  node scripts/set-owner-claim.js <OWNER_FIREBASE_UID> --remove',
    '',
    'Set FIREBASE_SERVICE_ACCOUNT (one-line JSON) or GOOGLE_APPLICATION_CREDENTIALS',
    '(path to the service-account JSON) in your local shell before running.',
    'Never commit service-account files or paste them into chat or source code.',
  ].join('\n');
}

async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    console.log(usage());
    return 0;
  }
  if (parsed.error) {
    console.error(`Error: ${parsed.error}\n`);
    console.error(usage());
    return 1;
  }
  let admin;
  try {
    admin = loadAdmin();
  } catch (err) {
    console.error(err && err.message ? err.message : 'firebase-admin could not be loaded.');
    return 1;
  }
  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
      const credential = admin.credential.cert(parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT));
      admin.initializeApp({ credential });
    } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      admin.initializeApp({ credential: admin.credential.applicationDefault() });
    } else {
      console.error('Error: no credentials configured.\n');
      console.error(usage());
      return 1;
    }
    const result = await applyOwnerClaim(admin.auth(), parsed.uid, { remove: parsed.remove });
    console.log(result.removed
      ? `Owner claim removed for UID ${result.uid}${result.email ? ` (${result.email})` : ''}. Refresh tokens revoked.`
      : `Owner claim granted for UID ${result.uid}${result.email ? ` (${result.email})` : ''}. Refresh tokens revoked.`);
    console.log('Next: sign out and sign in again at /owner-login so the browser receives a fresh ID token.');
    return 0;
  } catch (err) {
    // Avoid printing error details that could contain credential material.
    const code = err && err.code ? ` (${err.code})` : '';
    console.error(`Could not update the owner claim${code}. Check the UID, service account and Firebase project.`);
    return 1;
  }
}

module.exports = { loadAdmin, parseArgs, applyOwnerClaim, usage, main };

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}
