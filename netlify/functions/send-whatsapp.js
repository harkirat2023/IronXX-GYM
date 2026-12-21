'use strict';

const { createOwnerHandler } = require('../lib/owner-handler');
const { cleanSingleLine } = require('../lib/lead-validation');
const { renderMessage, manualWhatsAppUrl, resolveMode, MESSAGE_TYPES } = require('../lib/whatsapp');

function createHandler(options = {}) {
  return createOwnerHandler({ scope: 'send-whatsapp', ...options, action: async ({ db, body, now }) => {
    const memberDocId = cleanSingleLine(body.memberDocId, 128);
    const type = cleanSingleLine(body.type, 30);
    if (!memberDocId || !MESSAGE_TYPES.includes(type)) { const e = new Error('Select a member and supported message type.'); e.statusCode = 400; e.code = 'INVALID_INPUT'; throw e; }
    const memberSnap = await db.collection('members').doc(memberDocId).get();
    if (!memberSnap.exists) { const e = new Error('Member not found.'); e.statusCode = 404; e.code = 'MEMBER_NOT_FOUND'; throw e; }
    const member = memberSnap.data() || {};
    if (member.whatsappConsent !== true && member.whatsappMarketingConsent !== true) { const e = new Error('Member has not consented to WhatsApp communication.'); e.statusCode = 403; e.code = 'NO_WHATSAPP_CONSENT'; throw e; }
    const promotional = type === 'promotion';
    if (promotional && member.whatsappMarketingConsent !== true) { const e = new Error('This member has not consented to promotional WhatsApp messages.'); e.statusCode = 403; e.code = 'NO_MARKETING_CONSENT'; throw e; }
    const settingsSnap = await db.collection('communicationSettings').doc('main').get();
    const settings = settingsSnap.exists ? settingsSnap.data() || {} : { mode: process.env.NETLIFY_DEV === 'true' || process.env.NODE_ENV === 'development' ? 'mock' : 'manual', automationEnabled: false };
    const mode = resolveMode(settings);
    const message = renderMessage(type, { name: member.name, gymName: 'IRONX FITNESS CLUB', planName: member.plan, expiryDate: member.expiryDate, amount: member.pendingBalance, message: body.message, renewalLink: body.renewalLink });
    const logRef = db.collection('messageLogs').doc();
    const record = { memberDocId, memberId: member.memberId || '', type, mode, purpose: promotional ? 'marketing' : 'transactional', createdAt: new Date(now()).toISOString() };
    if (mode === 'manual') {
      const url = manualWhatsAppUrl(member.whatsapp || member.phone, message);
      await logRef.set({ ...record, status: 'manual_pending' });
      return { ok: true, mode, status: 'manual_pending', url, message };
    }
    if (mode === 'mock') {
      await logRef.set({ ...record, status: 'mock_sent', simulatedDeliveryStatus: 'mock_delivered', message });
      return { ok: true, mode, status: 'mock_sent' };
    }
    if (settings.automationEnabled !== true) { const e = new Error('WhatsApp automation is disabled in settings.'); e.statusCode = 403; e.code = 'AUTOMATION_DISABLED'; throw e; }
    const dailyLimit = Math.min(500, Math.max(1, Number(settings.maxDailyMessages) || 20));
    const nowDate = new Date(now());
    const dayStart = new Date(`${nowDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })}T00:00:00+05:30`).toISOString();
    const dailyLogs = await db.collection('messageLogs').where('createdAt', '>=', dayStart).get();
    if (dailyLogs.size >= dailyLimit) { const e = new Error('Configured daily WhatsApp message limit has been reached.'); e.statusCode = 429; e.code = 'DAILY_MESSAGE_LIMIT'; throw e; }
    const monthlyBudget = Math.max(0, Number(settings.monthlyBudget) || 0);
    const estimatedUnit = Number(process.env.WHATSAPP_EST_COST_PER_MESSAGE);
    if (monthlyBudget > 0 && (!Number.isFinite(estimatedUnit) || estimatedUnit <= 0)) { const e = new Error('Set a valid WHATSAPP_EST_COST_PER_MESSAGE before enabling a monthly budget cap.'); e.statusCode = 503; e.code = 'BUDGET_ESTIMATE_NOT_CONFIGURED'; throw e; }
    if (monthlyBudget > 0) {
      const monthStart = `${nowDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)}-01T00:00:00+05:30`;
      const monthLogs = await db.collection('messageLogs').where('createdAt', '>=', new Date(monthStart).toISOString()).get();
      const sentCount = monthLogs.docs.filter((d) => ['sent', 'delivered'].includes(d.data()?.status)).length;
      if ((sentCount + 1) * estimatedUnit > monthlyBudget) { const e = new Error('Monthly WhatsApp budget limit would be exceeded.'); e.statusCode = 429; e.code = 'MONTHLY_BUDGET_LIMIT'; throw e; }
    }
    const token = String(process.env.WHATSAPP_ACCESS_TOKEN || '');
    const phoneId = String(process.env.WHATSAPP_PHONE_NUMBER_ID || '');
    const version = String(process.env.WHATSAPP_API_VERSION || 'v21.0');
    const template = String(process.env.WHATSAPP_TEMPLATE_NAME || '');
    if (!token || !phoneId || !template) { const e = new Error('Cloud API is not fully configured. Manual mode remains available.'); e.statusCode = 503; e.code = 'WHATSAPP_NOT_CONFIGURED'; throw e; }
    const recipient = String(member.whatsapp || member.phone || '').replace(/\D/g, '');
    if (!recipient) { const e = new Error('Member has no valid WhatsApp number.'); e.statusCode = 400; e.code = 'INVALID_PHONE'; throw e; }
    try {
      const response = await fetch(`https://graph.facebook.com/${version}/${phoneId}/messages`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ messaging_product: 'whatsapp', to: recipient, type: 'template', template: { name: template, language: { code: process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en_US' }, components: [{ type: 'body', parameters: [{ type: 'text', text: String(member.name || '') }, { type: 'text', text: String(member.memberId || '') }, { type: 'text', text: String(member.plan || '') }, { type: 'text', text: String(member.expiryDate || '') }, { type: 'text', text: String(member.pendingBalance || 0) }] }] } }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error('WhatsApp provider rejected the message.'), { code: `HTTP_${response.status}` });
      await logRef.set({ ...record, status: 'sent', providerMessageId: data.messages?.[0]?.id || '', sentAt: new Date(now()).toISOString() });
      return { ok: true, mode, status: 'sent', providerMessageId: data.messages?.[0]?.id || '' };
    } catch (err) {
      await logRef.set({ ...record, status: 'failed', errorCode: err.code || 'PROVIDER_ERROR', failedAt: new Date(now()).toISOString() });
      throw err;
    }
  } });
}
exports.createHandler = createHandler;
exports.handler = createHandler();
