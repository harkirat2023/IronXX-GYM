'use strict';

const MODES = Object.freeze(['mock', 'manual', 'cloud']);
const MESSAGE_TYPES = Object.freeze([
  'welcome',
  'expiry',
  'expiry_7d',
  'renewal',
  'renewal_3d',
  'renewal_confirmation',
  'payment',
  'payment_confirmation',
  'pending_payment',
  'expired_membership',
  'promotion',
  'test',
]);

const DEFAULT_GRAPH_API_VERSION = 'v27.0';
const ZERO_PARAM_TEMPLATES = new Set(['hello_world']);

function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 10 && /^[6-9]/.test(digits)) digits = `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) digits = `91${digits.slice(1)}`;
  return /^91[6-9]\d{9}$/.test(digits) ? digits : '';
}

function maskPhone(phone) {
  const normalized = normalizePhone(phone);
  if (!normalized) return '';
  return `+${normalized.slice(0, 2)}••••••${normalized.slice(-4)}`;
}

function getGraphApiVersion(env = process.env) {
  const raw = String(env.WHATSAPP_GRAPH_API_VERSION || env.WHATSAPP_API_VERSION || '').trim();
  return /^v\d+\.\d+$/.test(raw) ? raw : DEFAULT_GRAPH_API_VERSION;
}

function isTestMode(env = process.env) {
  return String(env.WHATSAPP_TEST_MODE || '').trim().toLowerCase() === 'true';
}

function getTestAllowlist(env = process.env) {
  return [...new Set(
    String(env.WHATSAPP_TEST_RECIPIENTS || '')
      .split(',')
      .map((entry) => normalizePhone(entry.trim()))
      .filter(Boolean),
  )];
}

function isRecipientAllowedInTestMode(recipient, env = process.env) {
  if (!isTestMode(env)) return true;
  const normalized = normalizePhone(recipient);
  if (!normalized) return false;
  return getTestAllowlist(env).includes(normalized);
}

function isZeroParamTemplate(templateName) {
  const name = String(templateName || '').trim().toLowerCase();
  return ZERO_PARAM_TEMPLATES.has(name);
}

function formatPaymentStatusLabel(rawStatus, pendingBalance) {
  const raw = String(rawStatus || '').trim().toLowerCase();
  if (raw === 'paid' || raw === 'fully paid') return 'Fully Paid';
  if (raw === 'partial' || raw === 'partially paid') return 'Partially Paid';
  if (raw === 'pending') return 'Pending';
  const bal = Number(pendingBalance);
  if (Number.isFinite(bal) && bal <= 0) return 'Fully Paid';
  return 'Partially Paid';
}

function validateCloudConfig(env = process.env) {
  const configuredProvider = String(env.WHATSAPP_PROVIDER || '').trim().toLowerCase();
  const enabled = String(env.WHATSAPP_ENABLED || '').trim().toLowerCase() === 'true';
  const testMode = isTestMode(env);
  const allowlist = getTestAllowlist(env);
  const accessTokenConfigured = Boolean(String(env.WHATSAPP_ACCESS_TOKEN || '').trim());
  const phoneNumberIdConfigured = Boolean(String(env.WHATSAPP_PHONE_NUMBER_ID || '').trim());
  const businessAccountIdConfigured = Boolean(String(env.WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim());
  const appSecretConfigured = Boolean(String(env.WHATSAPP_APP_SECRET || '').trim());
  const verifyTokenConfigured = Boolean(String(env.WHATSAPP_VERIFY_TOKEN || '').trim());
  const defaultTemplateName = String(env.WHATSAPP_TEMPLATE_NAME || '').trim();
  const templateLanguage = String(env.WHATSAPP_TEMPLATE_LANGUAGE || 'en_US').trim() || 'en_US';
  const templatesConfigured = Boolean(defaultTemplateName || String(env.WHATSAPP_TEMPLATE_WELCOME || '').trim());
  const graphApiVersion = getGraphApiVersion(env);

  const missingOutbound = [];
  if (!enabled) missingOutbound.push('WHATSAPP_ENABLED');
  if (!accessTokenConfigured) missingOutbound.push('WHATSAPP_ACCESS_TOKEN');
  if (!phoneNumberIdConfigured) missingOutbound.push('WHATSAPP_PHONE_NUMBER_ID');
  if (!templatesConfigured) missingOutbound.push('WHATSAPP_TEMPLATE_NAME');

  const missingConnection = [];
  if (!accessTokenConfigured) missingConnection.push('WHATSAPP_ACCESS_TOKEN');
  if (!phoneNumberIdConfigured) missingConnection.push('WHATSAPP_PHONE_NUMBER_ID');

  const missingWebhook = [];
  if (!appSecretConfigured) missingWebhook.push('WHATSAPP_APP_SECRET');
  if (!verifyTokenConfigured) missingWebhook.push('WHATSAPP_VERIFY_TOKEN');

  return {
    providerEnabled: enabled,
    providerMode: MODES.includes(configuredProvider) ? configuredProvider : null,
    testMode,
    testRecipientCount: allowlist.length,
    testRecipientsMasked: allowlist.map(maskPhone),
    graphApiVersion,
    defaultTemplateName: defaultTemplateName || null,
    templateLanguage,
    accessTokenConfigured,
    phoneNumberIdConfigured,
    businessAccountIdConfigured,
    appSecretConfigured,
    verifyTokenConfigured,
    templatesConfigured,
    connectionReady: missingConnection.length === 0,
    outboundReady: missingOutbound.length === 0,
    webhookReady: missingWebhook.length === 0,
    missingConnection,
    missingOutbound,
    missingWebhook,
  };
}

function sanitizeErrorDetail(value, max = 180) {
  return String(value == null ? '' : value)
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/EA[A-Za-z0-9_-]{12,}/g, '[redacted]')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function parseGraphApiError(data, status) {
  const errObj = data && typeof data === 'object' ? data.error : null;
  const metaCode = errObj && (Number.isInteger(errObj.code) || typeof errObj.code === 'string') ? String(errObj.code) : null;
  const metaSubcode = errObj && Number.isInteger(errObj.error_subcode) ? String(errObj.error_subcode) : null;
  const rawMessage = errObj && typeof errObj.message === 'string' ? errObj.message : '';
  const message = sanitizeErrorDetail(rawMessage) || (status === 429 ? 'Meta rate limit was reached.' : 'Meta API request failed.');
  return {
    code: `META_${status}`,
    metaErrorCode: metaCode,
    metaErrorSubcode: metaSubcode,
    detail: metaCode ? `Meta error ${metaCode}${metaSubcode ? `/${metaSubcode}` : ''}: ${message}` : message,
  };
}

function renderMessage(type, values = {}) {
  const name = String(values.name || 'there').trim();
  const gym = String(values.gymName || 'IRONX FITNESS CLUB').trim();
  const plan = String(values.planName || 'your membership').trim();
  const currentPlan = String(values.currentPlanName || values.previousPlanName || plan).trim();
  const currentExpiry = String(values.currentExpiryDate || values.previousExpiryDate || '').trim();
  const expiry = String(values.expiryDate || '').trim();
  const amount = String(values.amount ?? '').trim();
  const renewal = String(values.renewalLink || '').trim();
  const balance = String(values.pendingBalance ?? values.balance ?? '').trim();
  const fee = String(values.fee ?? '').trim();
  const paid = String(values.amountPaid ?? '').trim();
  const startDate = String(values.startDate || '').trim();
  const joiningDate = String(values.joiningDate || startDate).trim();
  const duration = String(values.duration || '').trim();
  const memberId = String(values.memberId || '').trim();
  const receiptNo = String(values.receiptNo || '').trim();
  const paymentMethod = String(values.paymentMethod || '').trim();
  const paymentDate = String(values.paymentDate || '').trim();
  const paymentStatus = values.paymentStatus ? formatPaymentStatusLabel(values.paymentStatus, balance) : '';
  const periodLabel = startDate && expiry ? `${startDate} to ${expiry}` : (plan || 'membership');
  const gymPhone = String(values.gymPhone || '').trim();
  const scheduled = values.scheduled === true;
  const daysRemaining = Number.isInteger(Number(values.daysRemaining)) ? Number(values.daysRemaining) : null;
  const templates = {
    welcome: `Hello ${name}${memberId ? ` (ID: ${memberId})` : ''}, welcome to ${gym}! Your ${plan} membership${duration ? ` (${duration} days)` : ''} starts/joined on ${joiningDate}${scheduled && startDate && startDate !== joiningDate ? ` (scheduled start ${startDate})` : ''} and expires on ${expiry}. Total fee: ₹${fee}; paid: ₹${paid}; pending balance: ₹${balance}.${gymPhone ? ` Contact: ${gymPhone}.` : ''}`,
    expiry: `Hello ${name}, your ${plan} membership at ${gym} expires on ${expiry}. Please contact us to plan your renewal.${gymPhone ? ` Contact: ${gymPhone}.` : ''}`,
    expiry_7d: `Hello ${name}${memberId ? ` (${memberId})` : ''}, your ${plan} membership at ${gym} expires on ${expiry} (${daysRemaining ?? 7} days remaining). Please contact us to plan your renewal.${gymPhone ? ` Contact: ${gymPhone}.` : ''}`,
    renewal_3d: `Hello ${name}${memberId ? ` (${memberId})` : ''}, your ${plan} membership at ${gym} expires on ${expiry} (${daysRemaining ?? 3} days remaining). Contact us to renew your membership.${gymPhone ? ` Contact: ${gymPhone}.` : ''}`,
    renewal: `Hello ${name}, it is time to renew your ${plan} membership at ${gym}. ${renewal}`.trim(),
    renewal_confirmation: `Hello ${name}${memberId ? ` (${memberId})` : ''}, your renewal at ${gym} is confirmed.${currentPlan && currentExpiry ? ` Current plan: ${currentPlan} (expires ${currentExpiry}).` : ''} Renewed plan: ${plan} (${startDate} to ${expiry}). Renewal fee: ₹${fee}; paid: ₹${paid}; pending balance: ₹${balance}.${gymPhone ? ` Contact: ${gymPhone}.` : ''}`,
    payment: `Hello ${name}, payment of ₹${amount} is recorded by ${gym}.`,
    payment_confirmation: `Hello ${name}${memberId ? ` (${memberId})` : ''}, payment received by ${gym}. Receipt: ${receiptNo}. Period: ${periodLabel}. Amount received: ₹${amount} via ${paymentMethod} on ${paymentDate}. Pending balance: ₹${balance}.${paymentStatus ? ` Status: ${paymentStatus}.` : ''}${gymPhone ? ` Contact: ${gymPhone}.` : ''}`,
    pending_payment: `Hello ${name}${memberId ? ` (${memberId})` : ''}, your membership payment balance with ${gym} is ₹${balance}. Please contact us to arrange payment.${gymPhone ? ` Contact: ${gymPhone}.` : ''}`,
    expired_membership: `Hello ${name}${memberId ? ` (${memberId})` : ''}, your ${plan} membership at ${gym} expired on ${expiry}. Contact us if you would like to reactivate it.${gymPhone ? ` Contact: ${gymPhone}.` : ''}`,
    promotion: String(values.message || '').trim(),
    test: String(values.message || `Test message from ${gym}.`).trim(),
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
  const configuredMode = String(env.WHATSAPP_PROVIDER || '').trim().toLowerCase();
  const mode = MODES.includes(configuredMode) ? configuredMode : (MODES.includes(settings.mode) ? settings.mode : 'manual');
  if (mode === 'cloud' && String(env.WHATSAPP_ENABLED || '').toLowerCase() !== 'true') return 'manual';
  return mode;
}

module.exports = {
  MODES,
  MESSAGE_TYPES,
  DEFAULT_GRAPH_API_VERSION,
  ZERO_PARAM_TEMPLATES,
  normalizePhone,
  maskPhone,
  getGraphApiVersion,
  isTestMode,
  getTestAllowlist,
  isRecipientAllowedInTestMode,
  isZeroParamTemplate,
  formatPaymentStatusLabel,
  validateCloudConfig,
  sanitizeErrorDetail,
  parseGraphApiError,
  renderMessage,
  manualWhatsAppUrl,
  resolveMode,
};
