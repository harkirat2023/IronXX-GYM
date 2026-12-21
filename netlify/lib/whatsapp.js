'use strict';

const MODES = Object.freeze(['mock', 'manual', 'cloud']);
const MESSAGE_TYPES = Object.freeze(['welcome', 'expiry', 'renewal', 'payment', 'promotion']);

function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 10 && /^[6-9]/.test(digits)) digits = `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) digits = `91${digits.slice(1)}`;
  return /^91[6-9]\d{9}$/.test(digits) ? digits : '';
}

function renderMessage(type, values = {}) {
  const name = String(values.name || 'there').trim();
  const gym = String(values.gymName || 'IRONX FITNESS CLUB').trim();
  const plan = String(values.planName || 'your membership').trim();
  const expiry = String(values.expiryDate || '').trim();
  const amount = String(values.amount || '').trim();
  const renewal = String(values.renewalLink || '').trim();
  const templates = {
    welcome: `Hello ${name}, welcome to ${gym}! Your ${plan} membership is confirmed. We look forward to seeing you at the gym.`,
    expiry: `Hello ${name}, your ${plan} membership at ${gym} expires on ${expiry}. Please contact us to plan your renewal.`,
    renewal: `Hello ${name}, it is time to renew your ${plan} membership at ${gym}. ${renewal}`.trim(),
    payment: `Hello ${name}, a payment of ₹${amount} is pending with ${gym}. Please contact the gym if you have already paid.`,
    promotion: String(values.message || '').trim(),
  };
  if (!MESSAGE_TYPES.includes(type) || !templates[type]) throw new Error('Unsupported WhatsApp message type.');
  return templates[type];
}

function manualWhatsAppUrl(phone, message) {
  const normalized = normalizePhone(phone);
  if (!normalized) throw new Error('Enter a valid Indian mobile number.');
  return `https://wa.me/${normalized}?text=${encodeURIComponent(String(message || ''))}`;
}

function resolveMode(settings = {}, env = process.env) {
  const mode = MODES.includes(settings.mode) ? settings.mode : 'manual';
  if (mode === 'cloud' && String(env.WHATSAPP_ENABLED || '').toLowerCase() !== 'true') return 'manual';
  return mode;
}

module.exports = { MODES, MESSAGE_TYPES, normalizePhone, renderMessage, manualWhatsAppUrl, resolveMode };
