'use strict';
const { createOwnerHandler } = require('../lib/owner-handler');
const { createCommunicationsService } = require('../lib/communications-service');
const { normalizePhone, renderMessage, resolveMode } = require('../lib/whatsapp');

function createHandler(options = {}) {
  const { env, fetchImpl, ...handlerOptions } = options;
  return createOwnerHandler({ scope: 'send-whatsapp', ...handlerOptions, action: async ({ db, body, now }) => {
    const memberDocId = String(body.memberDocId || '').trim(); const type = String(body.type || '').trim();
    if (!memberDocId || !['welcome','expiry','expiry_7d','renewal','renewal_3d','renewal_confirmation','payment','payment_confirmation','pending_payment','expired_membership','promotion'].includes(type)) { const e = new Error('Select a member and supported message type.'); e.statusCode = 400; e.code = 'INVALID_INPUT'; throw e; }
    const memberSnap = await db.collection('members').doc(memberDocId).get();
    if (!memberSnap.exists) { const e = new Error('Member not found.'); e.statusCode = 404; e.code = 'MEMBER_NOT_FOUND'; throw e; }
    const member = memberSnap.data() || {}; const promo = type === 'promotion';
    if (promo ? member.whatsappMarketingConsent !== true : member.whatsappConsent !== true) { const e = new Error(promo ? 'Marketing consent is required.' : 'Service communication consent is required.'); e.statusCode = 403; e.code = promo ? 'NO_MARKETING_CONSENT' : 'NO_WHATSAPP_CONSENT'; throw e; }
    const recipient = normalizePhone(member.whatsapp || member.phone);
    if (!recipient) { const e = new Error('Member has no valid WhatsApp number.'); e.statusCode = 400; e.code = 'INVALID_PHONE'; throw e; }
    const service = createCommunicationsService({ db, now, ...(env ? { env } : {}), ...(fetchImpl ? { fetchImpl } : {}) });
    const settings = await service.getSettings();
    const idempotencyKey = String(body.idempotencyKey || '');
    if (!/^[A-Za-z0-9_-]{8,120}$/.test(idempotencyKey)) { const e = new Error('A valid message request key is required.'); e.statusCode = 400; e.code = 'INVALID_IDEMPOTENCY_KEY'; throw e; }
    const periodSnap = member.currentPeriodId ? await db.collection('membershipPeriods').doc(member.currentPeriodId).get() : null;
    const period = periodSnap?.exists ? { id: periodSnap.id, ...periodSnap.data() } : null;
    const message = String(body.message || renderMessage(type, { name: member.name, memberId: member.memberId, planName: period?.planName || member.plan, expiryDate: period?.expiryDate || member.expiryDate, pendingBalance: member.pendingBalance, fee: period?.amount || member.totalFee, amountPaid: period?.amountPaid || member.amountPaid, gymPhone: body.gymPhone || '', message: body.message })).trim().slice(0, 3000);
    if (['pending_payment','payment'].includes(type) && Number(member.pendingBalance) <= 0) { const e = new Error('Member has no pending balance.'); e.statusCode = 409; e.code = 'NO_PENDING_BALANCE'; throw e; }
    const result = await service.enqueue({ memberDocId, member, periodId: period?.id || null, type: promo ? 'promotion' : type, purpose: promo ? 'marketing' : 'utility', recipient, message, idempotencyKey, settings });
    const processed = await service.processDue({ limit: 1, jobId: result.jobId });
    const fresh = await db.collection('communicationJobs').doc(result.jobId).get();
    const job = fresh.exists ? fresh.data() || {} : {};
    return { ok: true, jobId: result.jobId, mode: job.providerMode || resolveMode(settings, env || process.env), status: job.status || 'Queued', url: job.manualUrl || '', simulated: job.status === 'Simulated', deliveryConfirmed: ['Delivered', 'Read'].includes(job.status), providerMessageId: job.providerMessageId || null, queued: job.status === 'Queued', processResult: processed.results?.[0]?.status || null };
  } });
}
exports.createHandler = createHandler;
exports.handler = createHandler();
