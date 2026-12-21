'use strict';

const crypto = require('node:crypto');
const { normalizePhone, renderMessage, resolveMode } = require('./whatsapp');

const TYPES = ['welcome', 'expiry', 'expiry_7d', 'renewal', 'renewal_3d', 'renewal_confirmation', 'payment', 'payment_confirmation', 'pending_payment', 'expired_membership', 'promotion'];
const DEFAULT_SETTINGS = Object.freeze({
  mode: 'manual', automationEnabled: false,
  automations: { welcome: true, expiry_7d: true, renewal_3d: true, renewal_confirmation: true, payment_confirmation: true, pending_payment: false, expired_membership: false },
  reminderDays: [7, 3], sendingTime: '10:00', dailyLimit: 20, monthlyBudget: 0,
  estimatedCosts: { utility: null, marketing: null },
  updatedAt: null,
});

function error(statusCode, code, message) { return Object.assign(new Error(message), { statusCode, code }); }
function hash(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function snapshotDocs(snap) { return Array.isArray(snap?.docs) ? snap.docs : []; }
function makeJobId(key) { return hash(key); }
function istDate(ms) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms)); }
function normalSettings(data = {}) {
  return {
    ...DEFAULT_SETTINGS, ...data,
    automations: { ...DEFAULT_SETTINGS.automations, ...(data.automations || {}) },
    estimatedCosts: { ...DEFAULT_SETTINGS.estimatedCosts, ...(data.estimatedCosts || {}) },
    reminderDays: Array.isArray(data.reminderDays) ? data.reminderDays.filter((x) => Number.isInteger(x) && x >= 1 && x <= 30).slice(0, 5) : [...DEFAULT_SETTINGS.reminderDays],
  };
}

async function reserveUsage(db, settings, job, nowMs, env = process.env) {
  const day = istDate(nowMs); const month = day.slice(0, 7);
  const dailyRef = db.collection('communicationUsage').doc(`day_${day}`);
  const monthlyRef = db.collection('communicationUsage').doc(`month_${month}`);
  const category = job.purpose === 'marketing' ? 'marketing' : 'utility';
  const envName = category === 'marketing' ? 'WHATSAPP_EST_MARKETING_COST_PER_MESSAGE' : 'WHATSAPP_EST_UTILITY_COST_PER_MESSAGE';
  const costRaw = settings.estimatedCosts?.[category] ?? env[envName] ?? env.WHATSAPP_EST_COST_PER_MESSAGE;
  const cost = Number(costRaw);
  if (settings.monthlyBudget > 0 && (!Number.isFinite(cost) || cost <= 0)) throw error(503, 'COST_ESTIMATE_MISSING', `Configure a non-zero ${category} cost estimate before enabling a monthly budget.`);
  await db.runTransaction(async (tx) => {
    const [dailySnap, monthlySnap] = await Promise.all([tx.get(dailyRef), tx.get(monthlyRef)]);
    const daily = dailySnap.exists ? dailySnap.data() || {} : {};
    const monthly = monthlySnap.exists ? monthlySnap.data() || {} : {};
    const count = Number(daily.count) || 0;
    const estimate = Number(monthly.estimatedSpend) || 0;
    if (count >= settings.dailyLimit) throw error(429, 'DAILY_MESSAGE_LIMIT', 'Configured daily WhatsApp limit has been reached.');
    if (settings.monthlyBudget > 0 && estimate + cost > settings.monthlyBudget) throw error(429, 'MONTHLY_BUDGET_LIMIT', 'Configured monthly messaging budget has been reached.');
    tx.set(dailyRef, { date: day, count: count + 1, updatedAt: new Date(nowMs).toISOString() });
    tx.set(monthlyRef, { month, estimatedSpend: estimate + (Number.isFinite(cost) ? cost : 0), utilitySpend: (Number(monthly.utilitySpend) || 0) + (category === 'utility' ? cost : 0), marketingSpend: (Number(monthly.marketingSpend) || 0) + (category === 'marketing' ? cost : 0), updatedAt: new Date(nowMs).toISOString() });
  });
}

function createCommunicationsService({ db, now = () => Date.now(), fetchImpl = globalThis.fetch, env = process.env } = {}) {
  if (!db) throw new TypeError('Firestore database is required.');
  const settingsRef = db.collection('communicationSettings').doc('main');

  async function getSettings() {
    const snap = await settingsRef.get();
    if (snap.exists) return normalSettings(snap.data() || {});
    const settings = normalSettings({ mode: env.NETLIFY_DEV === 'true' || env.NODE_ENV === 'development' ? 'mock' : 'manual' });
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(settingsRef);
      if (!fresh.exists) tx.set(settingsRef, settings);
    });
    const fresh = await settingsRef.get();
    return normalSettings(fresh.data() || settings);
  }

  async function saveSettings(input) {
    if (!input || !['mock', 'manual', 'cloud'].includes(input.mode)) throw error(400, 'INVALID_MODE', 'Choose Mock, Manual or Cloud mode.');
    const current = await getSettings();
    const requestedAutomation = input.automationEnabled === true;
    if (input.mode === 'cloud' && requestedAutomation && String(env.WHATSAPP_ENABLED).toLowerCase() !== 'true') {
      throw error(409, 'CLOUD_DISABLED_BY_SERVER', 'Cloud API sends are disabled by the server configuration.');
    }
    if (input.mode === 'cloud' && requestedAutomation && !cloudConfigured(env)) throw error(409, 'CLOUD_NOT_CONFIGURED', 'Required Cloud API credentials and approved template mapping are not configured.');
    const automations = {};
    for (const type of Object.keys(DEFAULT_SETTINGS.automations)) automations[type] = typeof input.automations?.[type] === 'boolean' ? input.automations[type] : current.automations[type];
    const reminderDays = Array.isArray(input.reminderDays) ? [...new Set(input.reminderDays.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 30))].slice(0, 5) : current.reminderDays;
    const sendingTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(input.sendingTime || '')) ? input.sendingTime : current.sendingTime;
    const next = normalSettings({
      mode: input.mode,
      automationEnabled: requestedAutomation,
      automations,
      reminderDays,
      sendingTime,
      dailyLimit: Math.max(1, Math.min(500, Math.floor(Number(input.dailyLimit ?? input.maxDailyMessages) || current.dailyLimit))),
      monthlyBudget: Math.max(0, Number(input.monthlyBudget) || 0),
      estimatedCosts: {
        utility: input.estimatedCosts?.utility == null ? current.estimatedCosts.utility : Math.max(0, Number(input.estimatedCosts.utility) || 0),
        marketing: input.estimatedCosts?.marketing == null ? current.estimatedCosts.marketing : Math.max(0, Number(input.estimatedCosts.marketing) || 0),
      },
      updatedAt: new Date(now()).toISOString(),
    });
    await settingsRef.set(next, { merge: false });
    return { ok: true, settings: next, diagnostics: diagnostics(env) };
  }

  function diagnostics(source = env) {
    return {
      providerEnabled: String(source.WHATSAPP_ENABLED || '').toLowerCase() === 'true',
      accessTokenConfigured: Boolean(source.WHATSAPP_ACCESS_TOKEN),
      phoneNumberIdConfigured: Boolean(source.WHATSAPP_PHONE_NUMBER_ID),
      businessAccountIdConfigured: Boolean(source.WHATSAPP_BUSINESS_ACCOUNT_ID),
      appSecretConfigured: Boolean(source.WHATSAPP_APP_SECRET),
      verifyTokenConfigured: Boolean(source.WHATSAPP_VERIFY_TOKEN),
      templatesConfigured: Boolean(source.WHATSAPP_TEMPLATE_NAME || source.WHATSAPP_TEMPLATE_WELCOME),
    };
  }

  async function enqueue(input) {
    const type = String(input.type || '');
    if (!TYPES.includes(type)) throw error(400, 'INVALID_MESSAGE_TYPE', 'Unsupported message type.');
    const recipient = normalizePhone(input.recipient || input.member?.whatsapp || input.member?.phone);
    if (!recipient) return { ok: false, skipped: true, reason: 'INVALID_RECIPIENT' };
    const idempotencyKey = String(input.idempotencyKey || '');
    if (idempotencyKey.length < 8 || idempotencyKey.length > 200) throw error(400, 'INVALID_IDEMPOTENCY_KEY', 'A valid message idempotency key is required.');
    const id = makeJobId(idempotencyKey);
    const ref = db.collection('communicationJobs').doc(id);
    const timestamp = new Date(now()).toISOString();
    const settings = input.settings || await getSettings();
    const mode = resolveMode(settings, env);
    const job = {
      jobId: id, memberDocId: input.memberDocId || null, memberId: input.member?.memberId || '',
      membershipPeriodId: input.periodId || null, paymentId: input.paymentId || null, campaignId: input.campaignId || null,
      type, purpose: type === 'promotion' ? 'marketing' : 'utility', recipient,
      template: input.template || type, parameters: input.parameters || {}, message: input.message || '',
      scheduledAt: input.scheduledAt || timestamp, providerMode: mode, status: 'Queued',
      idempotencyKey, attemptCount: 0, nextRetryAt: null, providerMessageId: null,
      createdAt: timestamp, updatedAt: timestamp,
    };
    await db.runTransaction(async (tx) => {
      const prior = await tx.get(ref);
      if (prior?.exists) return;
      tx.set(ref, job);
    });
    return { ok: true, jobId: id, status: 'Queued', providerMode: mode };
  }

  async function processDue({ dryRun = false, limit = 25, jobId = '' } = {}) {
    const cap = Math.max(1, Math.min(2, Number(limit) || 2));
    const nowMs = now(); const nowIso = new Date(nowMs).toISOString();
    const discovered = await discoverDueReminders({ dryRun, nowMs });
    const snap = await db.collection('communicationJobs').where('status', '==', 'Queued').get();
    const due = snapshotDocs(snap).map((d) => ({ ref: d.ref || db.collection('communicationJobs').doc(d.id), id: d.id, ...(d.data() || {}) }))
      .filter((j) => !j.scheduledAt || j.scheduledAt <= nowIso)
      .filter((j) => !jobId || j.id === jobId)
      .sort((a, b) => String(a.scheduledAt || '').localeCompare(String(b.scheduledAt || ''))).slice(0, cap);
    const results = [];
    for (const job of due) {
      if (dryRun) { results.push({ jobId: job.id, status: 'Would process', providerMode: job.providerMode }); continue; }
      const leaseToken = crypto.randomUUID();
      const claimed = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(job.ref);
        if (!fresh?.exists || fresh.data()?.status !== 'Queued') return false;
        tx.update(job.ref, { status: 'Processing', leaseToken, leaseUntil: new Date(nowMs + 60_000).toISOString(), attemptCount: (Number(fresh.data()?.attemptCount) || 0) + 1, updatedAt: nowIso });
        return true;
      });
      if (!claimed) { results.push({ jobId: job.id, status: 'Skipped' }); continue; }
      try {
        const settings = await getSettings();
        if (resolveMode(settings, env) !== job.providerMode || (job.providerMode === 'cloud' && settings.automationEnabled !== true)) {
          await job.ref.update({ status: 'Skipped', sanitizedError: 'AUTOMATION_DISABLED_OR_MODE_CHANGED', leaseToken: null, updatedAt: new Date(now()).toISOString() });
          results.push({ jobId: job.id, status: 'Skipped' }); continue;
        }
        if (job.memberDocId) {
          const memberSnap = await db.collection('members').doc(job.memberDocId).get();
          const member = memberSnap.exists ? memberSnap.data() || {} : null;
          const marketing = job.purpose === 'marketing' || job.type === 'promotion';
          if (!member || member.inactive === true || member.archivedAt || (marketing ? member.whatsappMarketingConsent !== true : member.whatsappConsent !== true)) {
            await job.ref.update({ status: 'Skipped', sanitizedError: !member ? 'MEMBER_NOT_FOUND' : marketing ? 'MARKETING_CONSENT_MISSING' : 'SERVICE_CONSENT_MISSING', leaseToken: null, updatedAt: new Date(now()).toISOString() });
            results.push({ jobId: job.id, status: 'Skipped' }); continue;
          }
          if (normalizePhone(member.whatsapp || member.phone) !== job.recipient) {
            await job.ref.update({ status: 'Skipped', sanitizedError: 'RECIPIENT_CHANGED', leaseToken: null, updatedAt: new Date(now()).toISOString() });
            results.push({ jobId: job.id, status: 'Skipped' }); continue;
          }
          if (job.membershipPeriodId && ['expiry_7d', 'renewal_3d', 'expired_membership'].includes(job.type)) {
            const periodSnap = await db.collection('membershipPeriods').doc(job.membershipPeriodId).get();
            const period = periodSnap.exists ? periodSnap.data() || {} : null;
            const today = istDate(now());
            const continuation = member.latestScheduledExpiry && member.latestScheduledExpiry > (period?.expiryDate || '');
            const mustBeActive = ['expiry_7d', 'renewal_3d'].includes(job.type);
            if (!period || period.lifecycleStatus === 'Cancelled' || (mustBeActive && !(period.startDate <= today && period.expiryDate >= today)) || continuation || (job.type === 'expired_membership' && period.expiryDate >= today)) {
              await job.ref.update({ status: 'Skipped', sanitizedError: 'MEMBERSHIP_STATE_CHANGED', leaseToken: null, updatedAt: new Date(now()).toISOString() });
              results.push({ jobId: job.id, status: 'Skipped' }); continue;
            }
          }
        }
        if (job.campaignId) {
          const campaignSnap = await db.collection('communicationCampaigns').doc(job.campaignId).get();
          const campaign = campaignSnap.exists ? campaignSnap.data() || {} : null;
          const today = istDate(now());
          if (!campaign || !['Queued', 'Processing'].includes(campaign.state) || today < campaign.startDate || today > campaign.expiryDate) {
            await job.ref.update({ status: 'Skipped', sanitizedError: 'CAMPAIGN_NOT_ACTIVE', leaseToken: null, updatedAt: new Date(now()).toISOString() });
            results.push({ jobId: job.id, status: 'Skipped' }); continue;
          }
        }
        if (job.providerMode === 'cloud') await reserveUsage(db, settings, job, nowMs, env);
        const sent = await deliver(job, env, fetchImpl);
        await job.ref.update({ status: job.providerMode === 'mock' ? 'Simulated' : job.providerMode === 'manual' ? 'Manual Pending' : 'Submitted', providerMessageId: sent.providerMessageId || null, manualUrl: sent.url || null, submittedAt: nowIso, leaseToken: null, updatedAt: new Date(now()).toISOString() });
        if (job.campaignId) await refreshCampaignStatus(job.campaignId);
        results.push({ jobId: job.id, status: job.providerMode === 'mock' ? 'Simulated' : job.providerMode === 'manual' ? 'Manual Pending' : 'Submitted' });
      } catch (err) {
        // Unknown provider timeouts are not retried automatically: acceptance may have happened.
        const ambiguous = Boolean(err?.ambiguous);
        const retryable = err?.code === 'META_429' && Number(job.attemptCount || 0) < 2;
        const retryAt = retryable ? new Date(now() + 15 * 60_000).toISOString() : null;
        await job.ref.update({ status: ambiguous ? 'Delivery Unknown' : retryable ? 'Queued' : 'Failed', sanitizedError: safeProviderError(err), leaseToken: null, nextRetryAt: retryAt, ...(retryAt ? { scheduledAt: retryAt } : {}), updatedAt: new Date(now()).toISOString() });
        if (job.campaignId) await refreshCampaignStatus(job.campaignId);
        results.push({ jobId: job.id, status: ambiguous ? 'Delivery Unknown' : retryable ? 'Queued' : 'Failed' });
      }
    }
    return { ok: true, dryRun, discovered, processed: results.length, results };
  }

  async function refreshCampaignStatus(campaignId) {
    const ref = db.collection('communicationCampaigns').doc(campaignId); const snap = await ref.get();
    if (!snap.exists) return;
    const jobs = await db.collection('communicationJobs').where('campaignId', '==', campaignId).get();
    const statuses = snapshotDocs(jobs).map((d) => d.data()?.status || '');
    if (!statuses.length) return;
    const active = statuses.some((s) => ['Queued', 'Processing', 'Manual Pending'].includes(s));
    const finalSuccess = statuses.every((s) => ['Submitted', 'Sent', 'Delivered', 'Read', 'Simulated', 'Manually Sent'].includes(s));
    const state = active ? (statuses.includes('Processing') ? 'Processing' : 'Queued') : finalSuccess ? 'Completed' : 'Partially Failed';
    await ref.update({ state, completedAt: active ? null : new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString() });
  }

  async function discoverDueReminders({ dryRun = false, nowMs = now() } = {}) {
    const settings = await getSettings();
    const today = istDate(nowMs);
    const localTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(nowMs));
    if (localTime < settings.sendingTime) return 0;
    const days = settings.reminderDays.length ? settings.reminderDays : [7, 3];
    let created = 0;
    const maxDays = Math.max(...days, 0);
    for (let offset = 1; offset <= maxDays; offset += 1) {
      const target = new Date(new Date(`${today}T12:00:00+05:30`).getTime() + offset * 86400000);
      const expiry = istDate(target.getTime());
      const duePeriods = await db.collection('membershipPeriods').where('expiryDate', '==', expiry).get();
      for (const periodDoc of snapshotDocs(duePeriods)) {
        const period = periodDoc.data() || {}; const memberDocId = String(period.memberDocId || '');
        if (!memberDocId || period.lifecycleStatus === 'Cancelled' || period.startDate > today || period.expiryDate < today) continue;
        const memberSnap = await db.collection('members').doc(memberDocId).get();
        if (!memberSnap.exists) continue;
        const member = memberSnap.data() || {};
        if (member.inactive === true || member.archivedAt || member.whatsappConsent !== true) continue;
        if (member.latestScheduledExpiry && member.latestScheduledExpiry > period.expiryDate) continue;
        const followOn = await db.collection('membershipPeriods').where('memberDocId', '==', memberDocId).get();
        const hasContinuation = snapshotDocs(followOn).some((d) => {
          const p = d.data() || {};
          return p.lifecycleStatus !== 'Cancelled' && p.startDate > period.expiryDate && p.startDate <= new Date(new Date(`${period.expiryDate}T12:00:00+05:30`).getTime() + 86400000).toISOString().slice(0, 10);
        });
        if (hasContinuation) continue;
        const daysRemaining = offset;
        const bandThreshold = [...days].sort((a,b) => a-b).find((day) => daysRemaining <= day) || Math.max(...days);
        const type = bandThreshold === 3 ? 'renewal_3d' : 'expiry_7d';
        const idempotencyKey = `${periodDoc.id}:${type}`;
        const jobId = makeJobId(idempotencyKey); const jobRef = db.collection('communicationJobs').doc(jobId);
        if (dryRun) { created += 1; continue; }
        const existing = await jobRef.get(); if (existing.exists) continue;
        const job = {
          jobId, memberDocId, memberId: member.memberId || '', membershipPeriodId: periodDoc.id,
          type, purpose: 'utility', recipient: normalizePhone(member.whatsapp || member.phone),
          template: type, parameters: [member.name || '', member.memberId || '', period.planName || member.plan || '', period.expiryDate, String(daysRemaining), member.gymPhone || ''],
          message: renderMessage(type, { name: member.name, memberId: member.memberId, planName: period.planName || member.plan, expiryDate: period.expiryDate, gymPhone: member.gymPhone || '', daysRemaining }),
          providerMode: resolveMode(settings, env), status: 'Queued', idempotencyKey,
          scheduledAt: `${today}T${settings.sendingTime}:00+05:30`, attemptCount: 0, nextRetryAt: null,
          providerMessageId: null, createdAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString(),
        };
        await db.runTransaction(async (tx) => { const fresh = await tx.get(jobRef); if (!fresh.exists) tx.set(jobRef, job); });
        created += 1;
      }
    }
    if (settings.automations?.expired_membership === true) {
      const yesterday = istDate(new Date(`${today}T12:00:00+05:30`).getTime() - 86400000);
      const expired = await db.collection('membershipPeriods').where('expiryDate', '==', yesterday).get();
      for (const periodDoc of snapshotDocs(expired)) {
        const period = periodDoc.data() || {}; const memberDocId = String(period.memberDocId || '');
        if (!memberDocId || period.lifecycleStatus === 'Cancelled') continue;
        const memberSnap = await db.collection('members').doc(memberDocId).get(); if (!memberSnap.exists) continue;
        const member = memberSnap.data() || {};
        if (member.inactive === true || member.archivedAt || member.whatsappConsent !== true || (member.latestScheduledExpiry && member.latestScheduledExpiry > yesterday)) continue;
        const idempotencyKey = `${periodDoc.id}:expired_membership`; const jobId = makeJobId(idempotencyKey); const jobRef = db.collection('communicationJobs').doc(jobId);
        const prior = await jobRef.get(); if (prior.exists || dryRun) { if (!prior.exists) created += 1; continue; }
        const job = { jobId, memberDocId, memberId: member.memberId || '', membershipPeriodId: periodDoc.id, type: 'expired_membership', purpose: 'utility', recipient: normalizePhone(member.whatsapp || member.phone), template: 'expired_membership', parameters: [member.name || '', member.memberId || '', period.planName || member.plan || '', yesterday], message: renderMessage('expired_membership', { name: member.name, planName: period.planName || member.plan, expiryDate: yesterday }), providerMode: resolveMode(settings, env), status: 'Queued', idempotencyKey, scheduledAt: `${today}T${settings.sendingTime}:00+05:30`, attemptCount: 0, nextRetryAt: null, providerMessageId: null, createdAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString() };
        await db.runTransaction(async (tx) => { const fresh = await tx.get(jobRef); if (!fresh.exists) tx.set(jobRef, job); }); created += 1;
      }
    }
    return created;
  }

  async function deliver(job, source = env, fetcher = fetchImpl) {
    if (job.providerMode === 'mock') return { providerMessageId: `mock_${job.jobId}` };
    if (job.providerMode === 'manual') return { url: `https://wa.me/${job.recipient}?text=${encodeURIComponent(job.message || '')}` };
    if (String(source.WHATSAPP_ENABLED).toLowerCase() !== 'true') throw error(409, 'CLOUD_DISABLED', 'Cloud API is disabled by the server.');
    if (!cloudConfigured(source)) throw error(503, 'CLOUD_NOT_CONFIGURED', 'Cloud API configuration is incomplete.');
    const template = source[`WHATSAPP_TEMPLATE_${String(job.type).replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`] || source.WHATSAPP_TEMPLATE_NAME;
    const lang = source[`WHATSAPP_TEMPLATE_LANGUAGE_${String(job.type).replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`] || source.WHATSAPP_TEMPLATE_LANGUAGE || 'en_US';
    const version = /^v\d+\.\d+$/.test(String(source.WHATSAPP_GRAPH_API_VERSION || source.WHATSAPP_API_VERSION || '')) ? (source.WHATSAPP_GRAPH_API_VERSION || source.WHATSAPP_API_VERSION) : 'v27.0';
    const params = Array.isArray(job.parameters) ? job.parameters.map((value) => ({ type: 'text', text: String(value ?? '') })) : [];
    let response;
    try {
      response = await fetcher(`https://graph.facebook.com/${version}/${source.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
        headers: { Authorization: `Bearer ${source.WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: job.recipient, type: 'template', template: { name: template, language: { code: lang }, ...(params.length ? { components: [{ type: 'body', parameters: params }] } : {}) } }),
      });
    } catch (err) { throw Object.assign(new Error('WhatsApp provider response was not confirmed.'), { ambiguous: true, code: err?.name === 'TimeoutError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK' }); }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const status = response.status;
      const failure = error(status === 429 ? 429 : 502, `META_${status}`, status === 429 ? 'Meta rate limit was reached.' : 'Meta rejected the template message.');
      failure.ambiguous = status >= 500;
      throw failure;
    }
    const providerMessageId = data.messages?.[0]?.id;
    if (typeof providerMessageId !== 'string' || !providerMessageId) throw Object.assign(new Error('Provider acceptance could not be confirmed.'), { ambiguous: true, code: 'MISSING_PROVIDER_ID' });
    return { providerMessageId };
  }

  async function admin(input) {
    const action = String(input.action || '');
    if (action === 'load') {
      const usageMonth = istDate(now()).slice(0, 7);
      const [settings, logsSnap, jobsSnap, campaignsSnap, templatesSnap] = await Promise.all([
        getSettings(), db.collection('messageLogs').orderBy('createdAt', 'desc').limit(100).get(), db.collection('communicationJobs').orderBy('createdAt', 'desc').limit(100).get(),
        db.collection('communicationCampaigns').orderBy('createdAt', 'desc').limit(100).get(), db.collection('communicationTemplates').orderBy('updatedAt', 'desc').limit(30).get(),
      ]);
      const usageSnap = await db.collection('communicationUsage').doc(`month_${usageMonth}`).get();
      const logs = snapshotDocs(logsSnap).map((d) => ({ id: d.id, ...d.data() })).sort((a,b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).slice(0, 100);
      const jobs = snapshotDocs(jobsSnap).map((d) => ({ id: d.id, ...d.data() })).sort((a,b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).slice(0, 100);
      return { ok: true, settings, diagnostics: diagnostics(), usage: usageSnap.exists ? usageSnap.data() || {} : { month: usageMonth, estimatedSpend: 0, utilitySpend: 0, marketingSpend: 0 }, logs, jobs, campaigns: snapshotDocs(campaignsSnap).map((d) => ({ id: d.id, ...d.data() })), templates: snapshotDocs(templatesSnap).map((d) => ({ id: d.id, ...d.data() })) };
    }
    if (action === 'save-settings') return saveSettings(input.settings || {});
    if (action === 'process-due') return processDue({ dryRun: input.dryRun === true, limit: input.limit });
    if (action === 'manual-status') {
      const jobId = String(input.jobId || ''); const status = input.status === 'Manually Sent' ? 'Manually Sent' : '';
      if (!/^[a-f0-9]{64}$/.test(jobId) || !status) throw error(400, 'INVALID_STATUS', 'Select a valid manual message.');
      const ref = db.collection('communicationJobs').doc(jobId); const snap = await ref.get();
      if (!snap.exists || snap.data()?.status !== 'Manual Pending') throw error(409, 'MESSAGE_NOT_PENDING', 'Only manual pending messages can be marked sent.');
      await ref.update({ status, manuallyMarkedAt: new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString() });
      if (snap.data()?.campaignId) await refreshCampaignStatus(snap.data().campaignId);
      return { ok: true, status };
    }
    if (action === 'cancel') {
      const jobId = String(input.jobId || ''); const ref = db.collection('communicationJobs').doc(jobId); const snap = await ref.get();
      if (!snap.exists || !['Queued', 'Failed'].includes(snap.data()?.status)) throw error(409, 'MESSAGE_NOT_CANCELLABLE', 'This message cannot be cancelled.');
      await ref.update({ status: 'Cancelled', updatedAt: new Date(now()).toISOString() });
      if (snap.data()?.campaignId) await refreshCampaignStatus(snap.data().campaignId);
      return { ok: true, status: 'Cancelled' };
    }
    if (action === 'retry') {
      const jobId = String(input.jobId || ''); const ref = db.collection('communicationJobs').doc(jobId); const snap = await ref.get();
      if (!snap.exists || !['Failed', 'Skipped'].includes(snap.data()?.status)) throw error(409, 'MESSAGE_NOT_RETRYABLE', 'Only failed or skipped messages can be retried.');
      const old = snap.data();
      if ((Number(old.attemptCount) || 0) >= 3) throw error(409, 'RETRY_LIMIT', 'This message reached the retry limit.');
      await ref.update({ status: 'Queued', nextRetryAt: new Date(now()).toISOString(), scheduledAt: new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString() });
      if (old.campaignId) await refreshCampaignStatus(old.campaignId);
      return { ok: true, status: 'Queued' };
    }
    if (action === 'run-due') return processDue({ dryRun: input.dryRun === true, limit: input.limit });
    if (action === 'create-campaign') {
      const campaign = input.campaign || {};
      const name = String(campaign.name || '').trim().slice(0, 80); const offer = String(campaign.offerTitle || '').trim().slice(0, 100);
      const audienceDays = campaign.audience === 'selected' ? null : Number(campaign.audience || 7);
      if (!name || !offer || !campaign.planId || ![3,7,15].includes(audienceDays) && campaign.audience !== 'selected' || !/^\d{4}-\d{2}-\d{2}$/.test(campaign.startDate || '') || !/^\d{4}-\d{2}-\d{2}$/.test(campaign.expiryDate || '') || campaign.expiryDate < campaign.startDate) throw error(400, 'INVALID_CAMPAIGN', 'Enter a campaign name, offer, membership plan, audience and valid offer date range.');
      const recipients = Array.isArray(campaign.recipients) ? [...new Set(campaign.recipients.map(String))].slice(0, 500) : [];
      const planSnap = campaign.planId ? await db.collection('plans').doc(String(campaign.planId)).get() : null;
      if (campaign.planId && !planSnap?.exists) throw error(400, 'PLAN_NOT_FOUND', 'Select an existing membership plan.');
      const plan = planSnap?.exists ? planSnap.data() || {} : {};
      const ref = db.collection('communicationCampaigns').doc(); const timestamp = new Date(now()).toISOString();
      await ref.set({ name, offerTitle: offer, planId: String(campaign.planId), planName: String(plan.name || ''), basePlanPrice: Number(plan.price) || 0, basePlanDuration: Number(plan.duration ?? plan.days) || 0, offerPrice: Math.max(0, Number(campaign.offerPrice) || 0), bonusValidityDays: Math.max(0, Math.min(365, Number(campaign.bonusValidityDays) || 0)), description: String(campaign.description || '').trim().slice(0, 500), startDate: campaign.startDate, expiryDate: campaign.expiryDate, audienceDays, recipientDocIds: recipients, state: 'Draft', createdAt: timestamp, updatedAt: timestamp });
      return { ok: true, campaignId: ref.id, state: 'Draft' };
    }
    if (action === 'confirm-campaign') {
      const campaignId = String(input.campaignId || ''); const ref = db.collection('communicationCampaigns').doc(campaignId); const snap = await ref.get();
      if (!snap.exists || snap.data()?.state !== 'Draft') throw error(409, 'CAMPAIGN_NOT_DRAFT', 'Only draft campaigns can be confirmed.');
      const campaign = snap.data() || {}; const settings = await getSettings(); let queued = 0; let excluded = 0;
      const today = istDate(now());
      for (const memberDocId of (campaign.recipientDocIds || []).slice(0, 500)) {
        const memberSnap = await db.collection('members').doc(memberDocId).get();
        if (!memberSnap.exists) { excluded += 1; continue; }
        const member = memberSnap.data() || {};
        if (member.inactive === true || member.archivedAt || member.whatsappMarketingConsent !== true) { excluded += 1; continue; }
        const periods = await db.collection('membershipPeriods').where('memberDocId', '==', memberDocId).get();
        const active = snapshotDocs(periods).map((d) => ({ id: d.id, ...(d.data() || {}) })).filter((p) => p.lifecycleStatus !== 'Cancelled' && p.startDate <= today && p.expiryDate >= today).sort((a,b) => a.startDate.localeCompare(b.startDate)).at(-1);
        const remainsDays = active ? Math.ceil((new Date(`${active.expiryDate}T12:00:00+05:30`).getTime() - new Date(`${today}T12:00:00+05:30`).getTime()) / 86400000) : -1;
        if (!active || remainsDays < 0 || (campaign.audienceDays == null ? false : remainsDays > campaign.audienceDays) || remainsDays > 15 || (member.latestScheduledExpiry && member.latestScheduledExpiry > active.expiryDate)) { excluded += 1; continue; }
        const message = `Hello ${member.name || 'there'}, ${campaign.offerTitle}. ${campaign.description || ''} Offer price ₹${campaign.offerPrice}; ${campaign.bonusValidityDays ? `${campaign.bonusValidityDays} bonus days validity. ` : ''}Available until ${campaign.expiryDate}. Reply or contact IRONX FITNESS CLUB for details.`.trim();
        await enqueue({ memberDocId, member, periodId: active.id, type: 'promotion', campaignId, message, purpose: 'marketing', idempotencyKey: `campaign:${campaignId}:${memberDocId}`, scheduledAt: campaign.startDate > today ? `${campaign.startDate}T${settings.sendingTime}:00+05:30` : new Date(now()).toISOString(), settings });
        queued += 1;
      }
      const state = queued ? 'Queued' : 'Cancelled';
      await ref.update({ state, queuedCount: queued, excludedCount: excluded, confirmedAt: new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString() });
      return { ok: true, state, queued, excluded };
    }
    if (action === 'save-template') {
      const template = input.template || {}; const type = String(template.type || '');
      if (!TYPES.includes(type)) throw error(400, 'INVALID_TEMPLATE', 'Unsupported message template type.');
      const id = hash(type); const ref = db.collection('communicationTemplates').doc(id);
      const saved = { type, name: String(template.name || type).trim().slice(0, 80), language: String(template.language || 'en').slice(0, 16), body: String(template.body || '').trim().slice(0, 3000), enabled: template.enabled === true, metaTemplateName: String(template.metaTemplateName || '').trim().slice(0, 128), approvalStatus: String(template.approvalStatus || 'Not configured').slice(0, 40), updatedAt: new Date(now()).toISOString() };
      await ref.set(saved); return { ok: true, template: { id, ...saved } };
    }
    throw error(400, 'UNKNOWN_ACTION', 'Unsupported communication action.');
  }
  return { getSettings, saveSettings, enqueue, processDue, discoverDueReminders, refreshCampaignStatus, admin, diagnostics, deliver };
}

function cloudConfigured(env) {
  return Boolean(env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_APP_SECRET && (env.WHATSAPP_TEMPLATE_NAME || env.WHATSAPP_TEMPLATE_WELCOME));
}
function safeProviderError(err) { return ['META_400', 'META_401', 'META_403', 'META_429', 'META_500', 'META_502', 'META_503', 'PROVIDER_TIMEOUT', 'PROVIDER_NETWORK', 'MISSING_PROVIDER_ID'].includes(err?.code) ? err.code : 'PROVIDER_ERROR'; }

module.exports = { DEFAULT_SETTINGS, TYPES, createCommunicationsService, cloudConfigured, normalSettings, istDate };
