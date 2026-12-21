'use strict';

const crypto = require('node:crypto');
const { getHeader, isAllowedOrigin, corsHeaders, jsonResponse, logError } = require('../lib/http');
const { normalizeIndianPhone, isValidIndianMobile, isValidEmail, cleanSingleLine, cleanMultiline } = require('../lib/lead-validation');

const hits = new Map();
function defaultGetDb() { return require('../lib/firebase-admin').getDb(); }
function createHandler({ getDb = defaultGetDb, now = () => Date.now() } = {}) {
  return async (event) => {
    const origin = getHeader(event, 'origin');
    const cors = corsHeaders(event, origin, 'POST, OPTIONS');
    const method = String(event?.httpMethod || 'GET').toUpperCase();
    if (method === 'OPTIONS') return { statusCode: origin && !isAllowedOrigin(event, origin) ? 403 : 204, headers: cors, body: '' };
    if (method !== 'POST') return jsonResponse(405, { error: 'Method not allowed.' }, { ...cors, Allow: 'POST, OPTIONS' });
    if (origin && !isAllowedOrigin(event, origin)) return jsonResponse(403, { error: 'Origin not allowed.' }, cors);
    if (!/^application\/json\b/i.test(String(getHeader(event, 'content-type')))) return jsonResponse(415, { error: 'Content-Type must be application/json.' }, cors);
    let body;
    try { body = JSON.parse(String(event.body || '')); } catch (_) { return jsonResponse(400, { error: 'Invalid request body.' }, cors); }
    if (!body || typeof body !== 'object' || Buffer.byteLength(JSON.stringify(body)) > 12000) return jsonResponse(413, { error: 'Request is invalid or too large.' }, cors);
    const ip = String(event.headers?.['x-nf-client-connection-ip'] || event.headers?.['x-forwarded-for'] || 'unknown').split(',')[0].trim();
    const nowMs = now(); const prev = hits.get(ip) || [];
    const recent = prev.filter((t) => nowMs - t < 60000);
    if (recent.length >= 5) return jsonResponse(429, { error: 'Too many applications. Please try again later.' }, { ...cors, 'Retry-After': '60' });
    recent.push(nowMs); hits.set(ip, recent);
    if (cleanSingleLine(body.website, 200)) return jsonResponse(200, { ok: true, applicationId: 'received' }, cors);
    const name = cleanSingleLine(body.name, 80);
    const phone = normalizeIndianPhone(body.phone);
    const whatsapp = normalizeIndianPhone(body.whatsapp || body.phone);
    const planId = cleanSingleLine(body.planId, 128);
    const joiningDate = cleanSingleLine(body.joiningDate, 10);
    const email = cleanSingleLine(body.email, 254).toLowerCase();
    if (name.length < 2 || !isValidIndianMobile(phone) || !isValidIndianMobile(whatsapp) || !planId || !/^\d{4}-\d{2}-\d{2}$/.test(joiningDate) || body.termsAccepted !== true || (email && !isValidEmail(email))) {
      return jsonResponse(422, { error: 'Check your name, phone, plan, joining date, email and terms acceptance.' }, cors);
    }
    try {
      const db = getDb();
      const planRef = db.collection('plans').doc(planId);
      const planSnap = await planRef.get();
      const plan = planSnap.exists ? (planSnap.data() || {}) : null;
      if (!plan || plan.active === false || plan.isActive === false || plan.public === false || plan.published === false || plan.visible === false) return jsonResponse(422, { error: 'That plan is unavailable. Refresh and choose a current plan.' }, cors);
      const planName = cleanSingleLine(plan.name || plan.planName || plan.title, 100);
      const planPrice = Number(plan.price ?? plan.amount);
      const planDays = Number(plan.days ?? plan.durationDays ?? plan.validityDays);
      if (!planName || !Number.isFinite(planPrice) || planPrice < 0 || !Number.isFinite(planDays) || planDays < 1) return jsonResponse(422, { error: 'That membership plan is missing valid price or duration details. Please contact the gym.' }, cors);
      const claimedAmount = Number(body.claimedAmount) || 0;
      if (claimedAmount < 0 || claimedAmount > planPrice || (claimedAmount > 0 && !cleanSingleLine(body.utr, 80))) return jsonResponse(422, { error: 'Enter a valid UPI amount and transaction reference.' }, cors);
      const phoneHash = crypto.createHash('sha256').update(phone).digest('hex');
      const dedupeRef = db.collection('applicationDedupe').doc(phoneHash);
      const result = await db.runTransaction(async (tx) => {
        const old = await tx.get(dedupeRef);
        if (old.exists && Number(old.data()?.expiresAt) > nowMs) return { duplicate: true };
        const ref = db.collection('membershipApplications').doc();
        const applicationId = `IA-${nowMs.toString(36).toUpperCase()}-${ref.id.slice(-5).toUpperCase()}`;
        const record = {
          applicationId, name, phone, whatsapp, email, gender: cleanSingleLine(body.gender, 30),
          address: cleanMultiline(body.address, 500), workoutTiming: cleanSingleLine(body.workoutTiming, 100),
          emergencyContact: normalizeIndianPhone(body.emergencyContact || ''), notes: cleanMultiline(body.notes, 500),
          planId, planName, planPrice, planDays, joiningDate, paymentPreference: body.paymentPreference === 'UPI' ? 'UPI' : 'At Gym',
          paymentReport: { status: body.paymentPreference === 'UPI' && claimedAmount > 0 ? 'Verification Pending' : 'Not Paid', claimedAmount, utr: cleanSingleLine(body.utr, 80), paymentDate: cleanSingleLine(body.paymentDate, 10) },
          whatsappConsent: body.whatsappConsent === true, whatsappMarketingConsent: body.whatsappMarketingConsent === true,
          whatsappConsentSource: body.whatsappConsent === true ? 'public_membership_application' : null,
          whatsappConsentAt: body.whatsappConsent === true ? new Date(nowMs).toISOString() : null,
          whatsappMarketingConsentSource: body.whatsappMarketingConsent === true ? 'public_membership_application' : null,
          whatsappMarketingConsentAt: body.whatsappMarketingConsent === true ? new Date(nowMs).toISOString() : null,
          status: 'Pending', createdAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString(),
        };
        tx.set(ref, record); tx.set(dedupeRef, { applicationDocId: ref.id, expiresAt: nowMs + 24 * 60 * 60 * 1000 });
        return { applicationId };
      });
      if (result.duplicate) return jsonResponse(409, { error: 'An application from this mobile number was recently received. Contact the gym to update it.' }, cors);
      return jsonResponse(200, { ok: true, applicationId: result.applicationId, planName, amount: planPrice, days: planDays }, cors);
    } catch (err) { logError('submit-membership-application', err); return jsonResponse(503, { error: 'Application could not be submitted right now. Please contact the gym.' }, cors); }
  };
}
exports.createHandler = createHandler;
exports.handler = createHandler();


