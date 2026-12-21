import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lv = require('../netlify/lib/lead-validation.js');

const NOW = Date.UTC(2026, 11, 21, 10, 0, 0);

function validBody(overrides = {}) {
  return {
    name: 'Harpreet Singh',
    phone: '98765 43210',
    email: 'Harpreet@Example.com',
    planInterest: 'Monthly',
    message: 'I want to know about the monthly membership plan and timings.',
    consent: true,
    website: '',
    formStartedAt: NOW - 5000,
    ...overrides,
  };
}

test('normalizeIndianPhone handles common Indian formats', () => {
  assert.equal(lv.normalizeIndianPhone('98765 43210'), '9876543210');
  assert.equal(lv.normalizeIndianPhone('+91 98765-43210'), '9876543210');
  assert.equal(lv.normalizeIndianPhone('919876543210'), '9876543210');
  assert.equal(lv.normalizeIndianPhone('09876543210'), '9876543210');
  assert.equal(lv.normalizeIndianPhone('0091 98765 43210'), '9876543210');
  assert.equal(lv.normalizeIndianPhone('091 98765 43210'), '9876543210');
  assert.equal(lv.normalizeIndianPhone(9876543210), '9876543210');
  assert.equal(lv.normalizeIndianPhone('abc'), '');
  assert.equal(lv.normalizeIndianPhone(null), '');
});

test('isValidIndianMobile accepts 10-digit numbers starting 6-9 only', () => {
  assert.equal(lv.isValidIndianMobile('9876543210'), true);
  assert.equal(lv.isValidIndianMobile('6123456789'), true);
  assert.equal(lv.isValidIndianMobile('5123456789'), false);
  assert.equal(lv.isValidIndianMobile('987654321'), false);
  assert.equal(lv.isValidIndianMobile('98765432101'), false);
  assert.equal(lv.isValidIndianMobile('98765abcde'), false);
});

test('isValidEmail / normalizeEmail', () => {
  assert.equal(lv.isValidEmail('user@example.com'), true);
  assert.equal(lv.isValidEmail('USER@EXAMPLE.CO.IN'), true);
  assert.equal(lv.isValidEmail('bad@'), false);
  assert.equal(lv.isValidEmail('no-at.example.com'), false);
  assert.equal(lv.isValidEmail('a@b'), false);
  assert.equal(lv.isValidEmail('line\nbreak@example.com'), false);
  assert.equal(lv.normalizeEmail('  User@Example.COM '), 'user@example.com');
  assert.equal(lv.normalizeEmail('not-an-email'), '');
});

test('cleanSingleLine strips angle brackets, control chars and extra whitespace', () => {
  assert.equal(lv.cleanSingleLine('  <b>Harpreet</b>\n\t Singh  ', 80), 'bHarpreet/b Singh');
  assert.equal(lv.cleanSingleLine('A\u0000B\u001fC', 80), 'A B C');
  assert.equal(lv.cleanSingleLine('x'.repeat(200), 80).length, 80);
  assert.equal(lv.cleanSingleLine(null, 80), '');
  assert.equal(lv.cleanSingleLine(12345, 80), '12345');
});

test('cleanMultiline keeps line breaks but strips tabs-at-EOL, control chars and angle brackets', () => {
  assert.equal(lv.cleanMultiline('Line one  \n\n\n\nLine <two>', 1000), 'Line one\n\nLine two');
  assert.equal(lv.cleanMultiline('a\r\nb', 1000), 'a\nb');
  assert.equal(lv.cleanMultiline('x'.repeat(1200), 1000).length, 1000);
  assert.equal(lv.cleanMultiline(42, 100), '');
});

test('validateLeadPayload accepts and normalizes a valid payload', () => {
  const result = lv.validateLeadPayload(validBody(), NOW);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, {
    name: 'Harpreet Singh',
    phone: '9876543210',
    email: 'harpreet@example.com',
    planInterest: 'Monthly',
    message: 'I want to know about the monthly membership plan and timings.',
    consent: true,
  });
});

test('validateLeadPayload accepts a payload without optional email', () => {
  const result = lv.validateLeadPayload(validBody({ email: '' }), NOW);
  assert.equal(result.ok, true);
  assert.equal(result.value.email, '');
});

test('validateLeadPayload trims planInterest and message', () => {
  const result = lv.validateLeadPayload(
    validBody({ planInterest: '  3 Months  ', message: '  Hello there,   please call.  ' }),
    NOW
  );
  assert.equal(result.ok, true);
  assert.equal(result.value.planInterest, '3 Months');
  assert.equal(result.value.message, 'Hello there,   please call.');
});

test('validateLeadPayload rejects non-object bodies', () => {
  for (const body of [null, undefined, 'text', 42, [], true]) {
    const result = lv.validateLeadPayload(body, NOW);
    assert.equal(result.ok, false);
    assert.ok(result.errors.form);
  }
});

test('validateLeadPayload reports per-field errors', () => {
  const result = lv.validateLeadPayload(
    validBody({
      name: 'A1',
      phone: '12345',
      email: 'not-an-email',
      message: 'hi',
      consent: false,
    }),
    NOW
  );
  assert.equal(result.ok, false);
  assert.ok(result.errors.name);
  assert.ok(result.errors.phone);
  assert.ok(result.errors.email);
  assert.ok(result.errors.message);
  assert.ok(result.errors.consent);
});

test('validateLeadPayload name rules reject digits/punctuation and accept unicode letters', () => {
  const digitName = lv.validateLeadPayload(validBody({ name: 'Harpreet 123' }), NOW);
  assert.equal(digitName.ok, false);
  assert.ok(digitName.errors.name);

  const xssName = lv.validateLeadPayload(validBody({ name: '<script>alert(1)</script>' }), NOW);
  assert.equal(xssName.ok, false);
  assert.ok(xssName.errors.name);

  const unicodeName = lv.validateLeadPayload(validBody({ name: 'ਹਰਪ੍ਰੀਤ ਸਿੰਘ' }), NOW);
  assert.equal(unicodeName.ok, true);
  assert.equal(unicodeName.value.name, 'ਹਰਪ੍ਰੀਤ ਸਿੰਘ');

  const shortName = lv.validateLeadPayload(validBody({ name: 'A' }), NOW);
  assert.equal(shortName.ok, false);
  assert.ok(shortName.errors.name);
});

test('validateLeadPayload email is optional but validated when present', () => {
  const bad = lv.validateLeadPayload(validBody({ email: 'bad@@example.com' }), NOW);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.email);

  const badSpaces = lv.validateLeadPayload(validBody({ email: 'bad email@example.com' }), NOW);
  assert.equal(badSpaces.ok, false);
  assert.ok(badSpaces.errors.email);
});

test('honeypot submissions are flagged as spam', () => {
  const result = lv.validateLeadPayload(validBody({ website: 'https://spam.example' }), NOW);
  assert.deepEqual(result, { ok: false, spam: true });

  // Honeypot is checked before timing and field validation.
  const withBadTiming = lv.validateLeadPayload(validBody({ website: 'x', formStartedAt: 0, name: '' }), NOW);
  assert.deepEqual(withBadTiming, { ok: false, spam: true });
});

test('timing failures are normal form errors, not silent spam', () => {
  const cases = [
    { label: 'missing', startedAt: undefined },
    { label: 'zero', startedAt: 0 },
    { label: 'too fast', startedAt: NOW - 799 },
    { label: 'future', startedAt: NOW + 61 * 1000 },
    { label: 'stale', startedAt: NOW - 24 * 60 * 60 * 1000 - 1 },
  ];

  for (const { label, startedAt } of cases) {
    const body = validBody({ formStartedAt: startedAt });
    if (startedAt === undefined) delete body.formStartedAt;
    const result = lv.validateLeadPayload(body, NOW);
    assert.equal(result.ok, false, label);
    assert.equal(result.spam, undefined, `${label} must not be silent spam`);
    assert.ok(result.errors.form, `${label} should set errors.form`);
    assert.equal(result.errors.name, undefined, `${label} should not report field errors`);
  }
});

test('timing boundary values are accepted', () => {
  for (const delta of [800, 5000, 23 * 60 * 60 * 1000]) {
    const result = lv.validateLeadPayload(validBody({ formStartedAt: NOW - delta }), NOW);
    assert.equal(result.ok, true, `delta ${delta}ms should be accepted`);
  }
});

test('hashKey is deterministic and keyed by value', () => {
  const a = lv.hashKey('ip:1.2.3.4');
  const b = lv.hashKey('ip:1.2.3.4');
  const c = lv.hashKey('ip:1.2.3.5');
  assert.match(a, /^[a-f0-9]{64}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('getClientIp prefers the Netlify client IP header, then forwarded-for', () => {
  assert.equal(
    lv.getClientIp({ headers: { 'x-nf-client-connection-ip': '203.0.113.9', 'x-forwarded-for': '1.1.1.1' } }),
    '203.0.113.9'
  );
  assert.equal(
    lv.getClientIp({ headers: { 'X-Nf-Client-Connection-Ip': '203.0.113.10' } }),
    '203.0.113.10'
  );
  assert.equal(lv.getClientIp({ headers: { 'x-forwarded-for': '198.51.100.4, 10.0.0.1' } }), '198.51.100.4');
  assert.equal(lv.getClientIp({ headers: {} }), 'unknown');
  assert.equal(lv.getClientIp(null), 'unknown');
});
