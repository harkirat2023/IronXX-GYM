'use strict';

const MODES = Object.freeze(['mock', 'manual', 'cloud']);
const MESSAGE_TYPES = Object.freeze(['welcome', 'expiry', 'renewal', 'payment', 'promotion', 'renewal_confirmation', 'payment_confirmation', 'pending_payment', 'expired_membership', 'expiry_7d', 'renewal_3d']);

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
  const balance = String(values.pendingBalance ?? values.balance ?? '').trim();
  const fee = String(values.fee ?? '').trim();
  const paid = String(values.amountPaid ?? '').trim();
  const startDate = String(values.startDate || '').trim();
  const duration = String(values.duration || '').trim();
  const memberId = String(values.memberId || '').trim();
  const receiptNo = String(values.receiptNo || '').trim();
  const paymentMethod = String(values.paymentMethod || '').trim();
  const paymentDate = String(values.paymentDate || '').trim();
  const gymPhone = String(values.gymPhone || '').trim();
  const scheduled = values.scheduled === true;
  const daysRemaining = Number.isInteger(Number(values.daysRemaining)) ? Number(values.daysRemaining) : null;
  const templates = {
    welcome: `Hello ${name}, welcome to ${gym}! Your ${plan} membership (${duration}) is ${scheduled ? `scheduled to start on ${startDate}` : `active from ${startDate}`} and is valid through ${expiry}. Fee: ₹${fee}; received: ₹${paid}; pending: ₹${balance}.${gymPhone ? ` Contact: ${gymPhone}.` : ''}`,
    expiry: `Hello ${name}, your ${plan} membership at ${gym} expires on ${expiry}. Please contact us to plan your renewal.${gymPhone ? ` Contact: ${gymPhone}.` : ''}`,
    expiry_7d: `Hello ${name}, your ${plan} membership expires on ${expiry} (${daysRemaining ?? 7} days remaining). Please contact ${gym} to plan your renewal.${gymPhone ? ` ${gymPhone}` : ''}`,
    renewal_3d: `Hello ${name}, your ${plan} membership expires on ${expiry} (${daysRemaining ?? 3} days remaining). Renew or upgrade with ${gym}.${gymPhone ? ` Contact: ${gymPhone}.` : ''}`,
    renewal: `Hello ${name}, it is time to renew your ${plan} membership at ${gym}. ${renewal}`.trim(),
    renewal_confirmation: `Hello ${name}, your ${plan} renewal is confirmed. It starts ${startDate} and expires ${expiry}. Renewal fee ₹${fee}; received ₹${paid}; balance ₹${balance}.${gymPhone ? ` Contact: ${gymPhone}.` : ''}`,
    payment: `Hello ${name}, payment of ₹${amount} is recorded by ${gym}.`,
    payment_confirmation: `Hello ${name} (${memberId}), receipt ${receiptNo}: ₹${amount} received on ${paymentDate} by ${paymentMethod} for ${plan}. Remaining balance: ₹${balance}.${gymPhone ? ` Contact: ${gymPhone}.` : ''}`,
    pending_payment: `Hello ${name}, your membership payment balance with ${gym} is ₹${balance}. Please contact us to arrange payment.${gymPhone ? ` ${gymPhone}` : ''}`,
    expired_membership: `Hello ${name}, your ${plan} membership at ${gym} expired on ${expiry}. Contact us if you would like to reactivate it.${gymPhone ? ` ${gymPhone}` : ''}`,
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
