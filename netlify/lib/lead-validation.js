'use strict';

const crypto = require('node:crypto');

const LIMITS = Object.freeze({
  name: 80,
  phone: 10,
  email: 254,
  planInterest: 80,
  message: 1000,
  bodyBytes: 16 * 1024,
  minFormMs: 800,
  ipWindowMs: 15 * 60 * 1000,
  ipMaxPerWindow: 5,
  duplicateWindowMs: 10 * 60 * 1000,
});

function cleanSingleLine(value, max) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value)
    .normalize('NFKC')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanMultiline(value, max) {
  if (typeof value !== 'string') return '';
  return String(value)
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

function normalizeIndianPhone(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  let digits = String(value).replace(/\D/g, '');

  if (digits.startsWith('0091')) digits = digits.slice(4);
  else if (digits.startsWith('091') && digits.length >= 13) digits = digits.slice(3);

  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);

  return digits;
}

function isValidIndianMobile(phone) {
  return /^[6-9]\d{9}$/.test(phone);
}

function isValidEmail(email) {
  if (!email || email.length > LIMITS.email) return false;
  if (/[\r\n<>]/.test(email)) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function normalizeEmail(value) {
  const email = cleanSingleLine(value, LIMITS.email).toLowerCase();
  return isValidEmail(email) ? email : '';
}

/**
 * Validate an enquiry payload before it reaches Firestore.
 * Returns { ok: true, value } or { ok: false, errors?, spam? }.
 */
function validateLeadPayload(body, now) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, errors: { form: 'Invalid enquiry submission.' } };
  }

  const currentMs = Number.isFinite(now) ? now : Date.now();

  // Honeypot: real visitors never fill this hidden field.
  if (typeof body.website === 'string' && body.website.trim() !== '') {
    return { ok: false, spam: true };
  }

  // Time trap: the browser stamps when the page loaded. Reject instant submits
  // and submissions with a missing, future or stale timestamp. This is treated
  // as a normal form error (not spam) so a real visitor can simply resubmit.
  const startedAt = Number(body.formStartedAt);
  if (
    !Number.isFinite(startedAt) ||
    startedAt <= 0 ||
    startedAt > currentMs + 60 * 1000 ||
    currentMs - startedAt < LIMITS.minFormMs ||
    currentMs - startedAt > 24 * 60 * 60 * 1000
  ) {
    return {
      ok: false,
      errors: { form: 'Please take a moment to review your details, then submit again.' },
    };
  }

  const errors = {};
  const name = cleanSingleLine(body.name, LIMITS.name);
  const nameLetters = (name.match(/\p{L}/gu) || []).length;
  if (name.length < 2 || nameLetters < 2) {
    errors.name = 'Please enter your full name.';
  } else if (!/^[\p{L}\p{M} .'\-]+$/u.test(name)) {
    errors.name = 'Name can contain letters, spaces, apostrophes and hyphens only.';
  }

  const phone = normalizeIndianPhone(body.phone);
  if (!isValidIndianMobile(phone)) {
    errors.phone = 'Enter a valid 10-digit Indian mobile number.';
  }

  const rawEmail = cleanSingleLine(body.email, LIMITS.email);
  const email = rawEmail ? rawEmail.toLowerCase() : '';
  if (email && !isValidEmail(email)) {
    errors.email = 'Enter a valid email address or leave this field blank.';
  }

  const planInterest = cleanSingleLine(body.planInterest, LIMITS.planInterest);
  const message = cleanMultiline(body.message, LIMITS.message);
  if (message.length < 5) {
    errors.message = 'Please tell us a little about what you are looking for.';
  }

  if (body.consent !== true) {
    errors.consent = 'Please agree to be contacted about your enquiry.';
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      name,
      phone,
      email,
      planInterest,
      message,
      consent: true,
    },
  };
}

function hashKey(value) {
  const salt = process.env.LEAD_HASH_SALT || 'ironx-public-lead-v1';
  return crypto.createHash('sha256').update(`${salt}|${value}`).digest('hex');
}

function getClientIp(event) {
  // Netlify sets x-nf-client-connection-ip and overwrites client-supplied values.
  const direct = String(
    (event && event.headers && (event.headers['x-nf-client-connection-ip'] || event.headers['X-Nf-Client-Connection-Ip'])) || ''
  ).trim();
  if (direct) return direct;

  const forwarded = String(
    (event && event.headers && (event.headers['x-forwarded-for'] || event.headers['X-Forwarded-For'])) || ''
  );
  return forwarded.split(',')[0].trim() || 'unknown';
}

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

module.exports = {
  LIMITS,
  cleanSingleLine,
  cleanMultiline,
  normalizeIndianPhone,
  isValidIndianMobile,
  isValidEmail,
  normalizeEmail,
  validateLeadPayload,
  hashKey,
  getClientIp,
  makeError,
};
