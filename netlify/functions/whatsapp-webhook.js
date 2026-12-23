'use strict';
const crypto = require('node:crypto');
const { getDb } = require('../lib/firebase-admin');
const { normalizePhone } = require('../lib/whatsapp');
const { createCommunicationsService } = require('../lib/communications-service');

function header(event, name) { const h = event.headers || {}; return h[name] || h[name.toLowerCase()] || h[name.toUpperCase()] || ''; }
function rawBody(event) { try { return event.isBase64Encoded ? Buffer.from(String(event.body || ''), 'base64') : Buffer.from(String(event.body || ''), 'utf8'); } catch (_) { return Buffer.alloc(0); } }
function verifySignature(body, supplied, secret) {
  if (!secret || typeof supplied !== 'string' || !/^sha256=[a-f0-9]{64}$/i.test(supplied)) return false;
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
  const a = Buffer.from(expected); const b = Buffer.from(supplied);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const rank = { Accepted: 1, Submitted: 1, Sent: 2, Delivered: 3, Read: 4, Failed: 2 };
async function handlePost(event, { db = getDb(), env = process.env } = {}) {
  const body = rawBody(event);
  if (!verifySignature(body, header(event, 'x-hub-signature-256'), env.WHATSAPP_APP_SECRET)) return { statusCode: 401, body: 'Unauthorized' };
  let payload; try { payload = JSON.parse(body.toString('utf8')); } catch (_) { return { statusCode: 400, body: 'Invalid JSON' }; }
  const changes = [];
  const inbound = [];
  for (const entry of payload.entry || []) for (const change of entry.changes || []) {
    for (const item of change.value?.statuses || []) changes.push(item);
    for (const item of change.value?.messages || []) inbound.push(item);
  }
  for (const status of changes) {
    const providerId = String(status.id || ''); if (!providerId) continue;
    const eventId = crypto.createHash('sha256').update(`${providerId}:${status.status}:${status.timestamp || ''}`).digest('hex');
    const eventRef = db.collection('communicationWebhookEvents').doc(eventId);
    const already = await eventRef.get(); if (already.exists) continue;
    const query = await db.collection('communicationJobs').where('providerMessageId', '==', providerId).get();
    const jobDoc = query.docs?.[0];
    if (jobDoc) {
      const ref = db.collection('communicationJobs').doc(jobDoc.id);
      const target = ({ sent: 'Sent', delivered: 'Delivered', read: 'Read', failed: 'Failed' })[String(status.status || '').toLowerCase()];
      if (target) await db.runTransaction(async (tx) => {
        const [freshEvent, freshJob] = await Promise.all([tx.get(eventRef), tx.get(ref)]);
        if (freshEvent.exists) return;
        if (freshJob.exists) {
          const current = String(freshJob.data()?.status || 'Accepted');
          const currentRank = rank[current] || 0; const targetRank = rank[target] || 0;
          if (targetRank >= currentRank) tx.update(ref, { status: target, deliveryConfirmed: ['Delivered', 'Read'].includes(target), [`${target.toLowerCase()}At`]: new Date(Number(status.timestamp || Date.now()) * 1000).toISOString(), updatedAt: new Date().toISOString() });
        }
        tx.set(eventRef, { providerId, status: target, receivedAt: new Date().toISOString() });
      });
      if (jobDoc && ['delivered','read','failed'].includes(String(status.status || '').toLowerCase())) {
        const job = jobDoc.data() || {};
        if (job.campaignId) await createCommunicationsService({ db }).refreshCampaignStatus(job.campaignId);
      }
    } else {
      await eventRef.set({ providerId, status: String(status.status || ''), receivedAt: new Date().toISOString(), unmatched: true });
    }
  }
  for (const message of inbound) {
    const text = String(message.text?.body || '').trim().toUpperCase();
    if (!['STOP', 'STOP ALL', 'UNSUBSCRIBE', 'CANCEL', 'OPT OUT'].includes(text)) continue;
    const normalized = normalizePhone(message.from || ''); if (!normalized) continue;
    const eventId = crypto.createHash('sha256').update(`optout:${message.id || `${normalized}:${message.timestamp || ''}`}`).digest('hex');
    const eventRef = db.collection('communicationWebhookEvents').doc(eventId); const existingEvent = await eventRef.get();
    if (existingEvent.exists) continue;
    const matches = await db.collection('members').where('whatsappNormalized', '==', normalized).get();
    const legacyMatches = matches.docs?.length ? matches : await db.collection('members').where('phone', '==', message.from).get();
    await db.runTransaction(async (tx) => {
      const eventSnap = await tx.get(eventRef); if (eventSnap.exists) return;
      for (const doc of legacyMatches.docs || []) {
        tx.update(db.collection('members').doc(doc.id), { whatsappConsent: false, whatsappMarketingConsent: false, whatsappConsentSource: 'customer_opt_out', whatsappConsentAt: new Date().toISOString(), whatsappMarketingConsentSource: 'customer_opt_out', whatsappMarketingConsentAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      }
      tx.set(eventRef, { type: 'customer_opt_out', receivedAt: new Date().toISOString(), memberCount: legacyMatches.docs?.length || 0 });
    });
  }
  return { statusCode: 200, body: 'EVENT_RECEIVED' };
}
async function handler(event) {
  const method = String(event.httpMethod || '').toUpperCase();
  if (method === 'GET') {
    const params = event.queryStringParameters || {};
    if (params['hub.mode'] === 'subscribe' && params['hub.verify_token'] && params['hub.verify_token'] === process.env.WHATSAPP_VERIFY_TOKEN) return { statusCode: 200, body: String(params['hub.challenge'] || '') };
    return { statusCode: 403, body: 'Forbidden' };
  }
  if (method !== 'POST') return { statusCode: 405, headers: { Allow: 'GET, POST' }, body: 'Method not allowed' };
  try { return await handlePost(event); } catch (err) { console.error(`WhatsApp webhook failed code=${String(err?.code || 'ERROR').slice(0, 60)}`); return { statusCode: 500, body: 'Webhook processing failed' }; }
}
exports.handler = handler;
exports._internal = { verifySignature, handlePost };
