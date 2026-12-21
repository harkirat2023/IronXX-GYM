import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { normalizePhone, renderMessage, manualWhatsAppUrl, resolveMode } = require('../netlify/lib/whatsapp.js');

test('WhatsApp Indian numbers normalize to international form and invalid numbers fail', () => {
  assert.equal(normalizePhone('98765 43210'), '919876543210');
  assert.equal(normalizePhone('+91 98765 43210'), '919876543210');
  assert.equal(normalizePhone('123'), '');
  assert.throws(() => manualWhatsAppUrl('123', 'Hello'));
});

test('manual WhatsApp URL encodes personalized content without marking delivery', () => {
  const text = renderMessage('expiry', { name: 'Simran', planName: 'Quarterly', expiryDate: '2027-01-01' });
  const url = manualWhatsAppUrl('9876543210', text);
  assert.match(url, /^https:\/\/wa\.me\/919876543210\?text=/);
  assert.match(decodeURIComponent(url), /Simran/);
  assert.match(text, /expires on 2027-01-01/);
});

test('Cloud mode falls back to manual unless server enable switch is explicitly true', () => {
  assert.equal(resolveMode({ mode: 'cloud' }, {}), 'manual');
  assert.equal(resolveMode({ mode: 'cloud' }, { WHATSAPP_ENABLED: 'true' }), 'cloud');
  assert.equal(resolveMode({ mode: 'mock' }, {}), 'mock');
  assert.equal(resolveMode({}, {}), 'manual');
});
