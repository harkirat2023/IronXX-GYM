'use strict';

const crypto = require('node:crypto');
const {
  normalizePhone,
  maskPhone,
  renderMessage,
  resolveMode,
  getGraphApiVersion,
  isTestMode,
  isRecipientAllowedInTestMode,
  isZeroParamTemplate,
  validateCloudConfig,
  parseGraphApiError,
  sanitizeErrorDetail,
} = require('./whatsapp');

const TYPES = [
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
];

const QUEUE_STATUSES = Object.freeze([
  'Queued',
  'Processing',
  'Accepted',
  'Sent',
  'Delivered',
  'Read',
  'Failed',
  'Skipped',
  'Simulated',
  'Manual Pending',
  'Manually Sent',
  'Cancelled',
  'Delivery Unknown',
]);

const DEFAULT_SETTINGS = Object.freeze({
  mode: 'manual',
  automationEnabled: false,
  automations: {
    welcome: true,
    expiry_7d: true,
    renewal_3d: true,
    renewal_confirmation: true,
    payment_confirmation: true,
    pending_payment: false,
    expired_membership: false,
  },
  reminderDays: [7, 3],
  sendingTime: '10:00',
  dailyLimit: 20,
  monthlyBudget: 0,
  estimatedCosts: { utility: null, marketing: null },
  updatedAt: null,
});

const MAX_RETRIES = 3;
const LEASE_MS = 60_000;
const REMINDER_QUERY_LIMIT = 100;
const MEMBER_PERIODS_LIMIT = 25;
const QUEUE_QUERY_LIMIT = 50;

function error(statusCode, code, message, extra = {}) {
  return Object.assign(new Error(message), { statusCode, code, ...extra });
}
function hash(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function snapshotDocs(snap) { return Array.isArray(snap?.docs) ? snap.docs : []; }
function makeJobId(key) { return hash(key); }
function istDate(ms) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}
function isDueTimestamp(value, nowMs) {
  if (!value) return true;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed <= nowMs : true;
}
function istToIso(dateStr, timeStr = '10:00') {
  const safeTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(timeStr || '')) ? timeStr : '10:00';
  const parsed = Date.parse(`${dateStr}T${safeTime}:00+05:30`);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}
function istTime(ms) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}
function isInactiveMember(member) {
  if (!member || typeof member !== 'object') return true;
  return member.inactive === true
    || member.active === false
    || Boolean(member.archivedAt)
    || member.status === 'Inactive'
    || member.membershipStatus === 'Inactive';
}
function normalSettings(data = {}) {
  return {
    ...DEFAULT_SETTINGS,
    ...data,
    automations: { ...DEFAULT_SETTINGS.automations, ...(data.automations || {}) },
    estimatedCosts: { ...DEFAULT_SETTINGS.estimatedCosts, ...(data.estimatedCosts || {}) },
    reminderDays: Array.isArray(data.reminderDays)
      ? data.reminderDays.filter((x) => Number.isInteger(x) && x >= 1 && x <= 30).slice(0, 5)
      : [...DEFAULT_SETTINGS.reminderDays],
  };
}

function resolveTemplateConfig(job, source = process.env) {
  const typeKey = String(job.type || '').replace(/[^A-Za-z0-9]/g, '_').toUpperCase();
  const explicitName = typeof job.templateName === 'string' ? job.templateName.trim() : '';
  const template = explicitName
    || String(source[`WHATSAPP_TEMPLATE_${typeKey}`] || '').trim()
    || String(source.WHATSAPP_TEMPLATE_NAME || '').trim();
  const explicitLang = typeof job.templateLanguage === 'string' ? job.templateLanguage.trim() : '';
  const lang = explicitLang
    || String(source[`WHATSAPP_TEMPLATE_LANGUAGE_${typeKey}`] || '').trim()
    || String(source.WHATSAPP_TEMPLATE_LANGUAGE || 'en_US').trim()
    || 'en_US';
  const paramToggle = String(source[`WHATSAPP_TEMPLATE_USE_PARAMS_${typeKey}`] || '').trim().toLowerCase();
  const useParams = paramToggle !== 'false' && !isZeroParamTemplate(template);
  const rawParams = Array.isArray(job.parameters) ? job.parameters : [];
  const params = useParams
    ? rawParams.map((value) => ({ type: 'text', text: String(value ?? '') }))
    : [];
  return { template, lang, params, useParams };
}

async function reserveUsage(db, settings, job, nowMs, env = process.env) {
  const day = istDate(nowMs);
  const month = day.slice(0, 7);
  const dailyRef = db.collection('communicationUsage').doc(`day_${day}`);
  const monthlyRef = db.collection('communicationUsage').doc(`month_${month}`);
  const category = job.purpose === 'marketing' ? 'marketing' : 'utility';
  const envName = category === 'marketing'
    ? 'WHATSAPP_EST_MARKETING_COST_PER_MESSAGE'
    : 'WHATSAPP_EST_UTILITY_COST_PER_MESSAGE';
  const costRaw = settings.estimatedCosts?.[category] ?? env[envName] ?? env.WHATSAPP_EST_COST_PER_MESSAGE;
  const cost = Number(costRaw);
  const hasMonthlyBudget = Number(settings.monthlyBudget) > 0;
  if (hasMonthlyBudget && (!Number.isFinite(cost) || cost <= 0)) {
    throw error(503, 'COST_ESTIMATE_MISSING', `Configure a non-zero ${category} cost estimate before enabling a monthly budget.`);
  }
  const safeCost = Number.isFinite(cost) && cost >= 0 ? cost : 0;
  await db.runTransaction(async (tx) => {
    const [dailySnap, monthlySnap] = await Promise.all([tx.get(dailyRef), tx.get(monthlyRef)]);
    const daily = dailySnap.exists ? dailySnap.data() || {} : {};
    const monthly = monthlySnap.exists ? monthlySnap.data() || {} : {};
    const count = Number(daily.count) || 0;
    const estimate = Number(monthly.estimatedSpend) || 0;
    const limit = Math.max(1, Number(settings.dailyLimit) || DEFAULT_SETTINGS.dailyLimit);
    if (count >= limit) throw error(429, 'DAILY_MESSAGE_LIMIT', 'Configured daily WhatsApp limit has been reached.');
    if (hasMonthlyBudget && estimate + safeCost > settings.monthlyBudget) {
      throw error(429, 'MONTHLY_BUDGET_LIMIT', 'Configured monthly messaging budget has been reached.');
    }
    tx.set(dailyRef, { date: day, count: count + 1, updatedAt: new Date(nowMs).toISOString() });
    tx.set(monthlyRef, {
      month,
      estimatedSpend: estimate + safeCost,
      utilitySpend: (Number(monthly.utilitySpend) || 0) + (category === 'utility' ? safeCost : 0),
      marketingSpend: (Number(monthly.marketingSpend) || 0) + (category === 'marketing' ? safeCost : 0),
      updatedAt: new Date(nowMs).toISOString(),
    });
  });
}

function summarizeJobCounts(jobs = []) {
  const counts = {
    queued: 0,
    processing: 0,
    accepted: 0,
    sent: 0,
    delivered: 0,
    read: 0,
    failed: 0,
    skipped: 0,
    simulated: 0,
    manualPending: 0,
    manuallySent: 0,
    cancelled: 0,
    deliveryUnknown: 0,
  };
  for (const job of jobs) {
    switch (job?.status) {
      case 'Queued': counts.queued += 1; break;
      case 'Processing': counts.processing += 1; break;
      case 'Accepted':
      case 'Submitted': counts.accepted += 1; break;
      case 'Sent': counts.sent += 1; break;
      case 'Delivered': counts.delivered += 1; break;
      case 'Read': counts.read += 1; break;
      case 'Failed': counts.failed += 1; break;
      case 'Skipped': counts.skipped += 1; break;
      case 'Simulated': counts.simulated += 1; break;
      case 'Manual Pending': counts.manualPending += 1; break;
      case 'Manually Sent': counts.manuallySent += 1; break;
      case 'Cancelled': counts.cancelled += 1; break;
      case 'Delivery Unknown': counts.deliveryUnknown += 1; break;
      default: break;
    }
  }
  return counts;
}

function createCommunicationsService({ db, now = () => Date.now(), fetchImpl = globalThis.fetch, env = process.env } = {}) {
  if (!db) throw new TypeError('Firestore database is required.');
  const settingsRef = db.collection('communicationSettings').doc('main');

  async function getSettings() {
    const snap = await settingsRef.get();
    if (snap.exists) return normalSettings(snap.data() || {});
    const settings = normalSettings({
      mode: env.NETLIFY_DEV === 'true' || env.NODE_ENV === 'development' ? 'mock' : 'manual',
    });
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(settingsRef);
      if (!fresh.exists) tx.set(settingsRef, settings);
    });
    const fresh = await settingsRef.get();
    return normalSettings(fresh.data() || settings);
  }

  function diagnostics(source = env) {
    const cfg = validateCloudConfig(source);
    return {
      ...cfg,
    };
  }

  async function saveSettings(input) {
    if (!input || !['mock', 'manual', 'cloud'].includes(input.mode)) {
      throw error(400, 'INVALID_MODE', 'Choose Mock, Manual or Cloud mode.');
    }
    const current = await getSettings();
    const requestedAutomation = input.automationEnabled === true;
    if (input.mode === 'cloud' && requestedAutomation && String(env.WHATSAPP_ENABLED).toLowerCase() !== 'true') {
      throw error(409, 'CLOUD_DISABLED_BY_SERVER', 'Cloud API sends are disabled by the server configuration (WHATSAPP_ENABLED is not true).');
    }
    if (input.mode === 'cloud' && requestedAutomation && !cloudConfigured(env)) {
      throw error(409, 'CLOUD_NOT_CONFIGURED', 'Required Cloud API credentials and approved template mapping are not configured.');
    }
    const automations = {};
    for (const type of Object.keys(DEFAULT_SETTINGS.automations)) {
      automations[type] = typeof input.automations?.[type] === 'boolean' ? input.automations[type] : current.automations[type];
    }
    const reminderDays = Array.isArray(input.reminderDays)
      ? [...new Set(input.reminderDays.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 30))].sort((a, b) => b - a).slice(0, 5)
      : current.reminderDays;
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

  async function enqueue(input) {
    const type = String(input.type || '');
    if (!TYPES.includes(type)) throw error(400, 'INVALID_MESSAGE_TYPE', 'Unsupported message type.');
    const recipient = normalizePhone(input.recipient || input.member?.whatsapp || input.member?.phone);
    if (!recipient) return { ok: false, skipped: true, reason: 'INVALID_RECIPIENT' };
    const idempotencyKey = String(input.idempotencyKey || '');
    if (idempotencyKey.length < 8 || idempotencyKey.length > 200) {
      throw error(400, 'INVALID_IDEMPOTENCY_KEY', 'A valid message idempotency key is required.');
    }
    const id = makeJobId(idempotencyKey);
    const ref = db.collection('communicationJobs').doc(id);
    const timestamp = new Date(now()).toISOString();
    const settings = input.settings || await getSettings();
    const mode = input.providerMode && ['mock', 'manual', 'cloud'].includes(input.providerMode)
      ? input.providerMode
      : resolveMode(settings, env);
    const job = {
      jobId: id,
      memberDocId: input.memberDocId || null,
      memberId: input.member?.memberId || '',
      memberName: input.member?.name || '',
      membershipPeriodId: input.periodId || null,
      paymentId: input.paymentId || null,
      campaignId: input.campaignId || null,
      type,
      purpose: type === 'promotion' ? 'marketing' : 'utility',
      recipient,
      template: input.template || type,
      ...(input.templateName ? { templateName: String(input.templateName).trim() } : {}),
      ...(input.templateLanguage ? { templateLanguage: String(input.templateLanguage).trim() } : {}),
      parameters: Array.isArray(input.parameters) ? input.parameters : (input.parameters || []),
      message: input.message || '',
      scheduledAt: input.scheduledAt || timestamp,
      providerMode: mode,
      status: 'Queued',
      deliveryConfirmed: false,
      idempotencyKey,
      attemptCount: 0,
      nextRetryAt: null,
      providerMessageId: null,
      sanitizedError: null,
      errorDetail: null,
      metaErrorCode: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    let duplicate = false;
    await db.runTransaction(async (tx) => {
      const prior = await tx.get(ref);
      if (prior?.exists) { duplicate = true; return; }
      tx.set(ref, job);
    });
    return { ok: true, jobId: id, status: 'Queued', providerMode: mode, duplicate };
  }

  async function processDue({ dryRun = false, limit = 2, jobId = '', maxCap = 10 } = {}) {
    const cap = Math.max(1, Math.min(maxCap, Number(limit) || 2));
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const discovered = jobId ? 0 : await discoverDueReminders({ dryRun, nowMs });
    const snap = await db.collection('communicationJobs').where('status', '==', 'Queued').limit(QUEUE_QUERY_LIMIT).get();
    const due = snapshotDocs(snap)
      .map((d) => ({ ref: d.ref || db.collection('communicationJobs').doc(d.id), id: d.id, ...(d.data() || {}) }))
      .filter((j) => isDueTimestamp(j.scheduledAt, nowMs))
      .filter((j) => isDueTimestamp(j.nextRetryAt, nowMs))
      .filter((j) => !jobId || j.id === jobId)
      .sort((a, b) => (Date.parse(String(a.scheduledAt || '')) || 0) - (Date.parse(String(b.scheduledAt || '')) || 0))
      .slice(0, cap);

    const results = [];
    for (const job of due) {
      if (dryRun) {
        results.push({ jobId: job.id, status: 'Would process', providerMode: job.providerMode, type: job.type });
        continue;
      }
      const leaseToken = crypto.randomUUID();
      const claimResult = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(job.ref);
        if (!fresh?.exists || fresh.data()?.status !== 'Queued') return { claimed: false };
        const attempts = (Number(fresh.data()?.attemptCount) || 0) + 1;
        tx.update(job.ref, {
          status: 'Processing',
          leaseToken,
          leaseUntil: new Date(nowMs + LEASE_MS).toISOString(),
          attemptCount: attempts,
          updatedAt: nowIso,
        });
        return { claimed: true, attempts, data: fresh.data() || {} };
      });
      if (!claimResult.claimed) {
        results.push({ jobId: job.id, status: 'Skipped', reason: 'ALREADY_CLAIMED' });
        continue;
      }
      const attemptCount = claimResult.attempts;
      try {
        const settings = await getSettings();
        const isTestJob = job.type === 'test';
        const effectiveMode = resolveMode(settings, env);
        if (effectiveMode !== job.providerMode || (!isTestJob && job.providerMode === 'cloud' && settings.automationEnabled !== true)) {
          await job.ref.update({
            status: 'Skipped',
            sanitizedError: 'AUTOMATION_DISABLED_OR_MODE_CHANGED',
            errorDetail: effectiveMode !== job.providerMode
              ? `Provider mode changed from ${job.providerMode} to ${effectiveMode}.`
              : 'Master Cloud automation switch is disabled.',
            leaseToken: null,
            updatedAt: new Date(now()).toISOString(),
          });
          results.push({ jobId: job.id, status: 'Skipped' });
          continue;
        }
        if (job.memberDocId) {
          const memberSnap = await db.collection('members').doc(job.memberDocId).get();
          const member = memberSnap.exists ? memberSnap.data() || {} : null;
          const marketing = job.purpose === 'marketing' || job.type === 'promotion';
          if (!member || isInactiveMember(member) || (marketing ? member.whatsappMarketingConsent !== true : member.whatsappConsent !== true)) {
            await job.ref.update({
              status: 'Skipped',
              sanitizedError: !member ? 'MEMBER_NOT_FOUND' : isInactiveMember(member) ? 'MEMBER_INACTIVE_OR_ARCHIVED' : marketing ? 'MARKETING_CONSENT_MISSING' : 'SERVICE_CONSENT_MISSING',
              errorDetail: !member ? 'Member record no longer exists.' : isInactiveMember(member) ? 'Member is inactive or archived.' : 'Required WhatsApp consent is not granted.',
              leaseToken: null,
              updatedAt: new Date(now()).toISOString(),
            });
            results.push({ jobId: job.id, status: 'Skipped' });
            continue;
          }
          if (normalizePhone(member.whatsapp || member.phone) !== job.recipient) {
            await job.ref.update({
              status: 'Skipped',
              sanitizedError: 'RECIPIENT_CHANGED',
              errorDetail: 'Member WhatsApp number changed after job was queued.',
              leaseToken: null,
              updatedAt: new Date(now()).toISOString(),
            });
            results.push({ jobId: job.id, status: 'Skipped' });
            continue;
          }
          if (job.membershipPeriodId && ['expiry_7d', 'renewal_3d', 'expired_membership'].includes(job.type)) {
            const periodSnap = await db.collection('membershipPeriods').doc(job.membershipPeriodId).get();
            const period = periodSnap.exists ? periodSnap.data() || {} : null;
            const today = istDate(now());
            const followOnSnap = await db.collection('membershipPeriods')
              .where('memberDocId', '==', job.memberDocId)
              .limit(MEMBER_PERIODS_LIMIT)
              .get();
            const hasFollowOn = Boolean(period?.expiryDate) && (
              (member.latestScheduledExpiry && member.latestScheduledExpiry > period.expiryDate)
              || snapshotDocs(followOnSnap).some((d) => {
                const p = d.data() || {};
                return d.id !== job.membershipPeriodId
                  && p.lifecycleStatus !== 'Cancelled'
                  && p.startDate > period.expiryDate
                  && p.expiryDate >= p.startDate;
              })
            );
            const mustBeActive = ['expiry_7d', 'renewal_3d'].includes(job.type);
            if (
              !period
              || period.lifecycleStatus === 'Cancelled'
              || (mustBeActive && !(period.startDate <= today && period.expiryDate >= today))
              || hasFollowOn
              || (job.type === 'expired_membership' && period.expiryDate >= today)
            ) {
              await job.ref.update({
                status: 'Skipped',
                sanitizedError: hasFollowOn ? 'RENEWAL_ALREADY_BOOKED' : 'MEMBERSHIP_STATE_CHANGED',
                errorDetail: hasFollowOn ? 'Member already booked a subsequent membership period.' : 'Membership period is no longer eligible for this reminder.',
                leaseToken: null,
                updatedAt: new Date(now()).toISOString(),
              });
              results.push({ jobId: job.id, status: 'Skipped' });
              continue;
            }
          }
        }
        if (job.campaignId) {
          const campaignSnap = await db.collection('communicationCampaigns').doc(job.campaignId).get();
          const campaign = campaignSnap.exists ? campaignSnap.data() || {} : null;
          const today = istDate(now());
          if (!campaign || !['Queued', 'Processing'].includes(campaign.state) || today < campaign.startDate || today > campaign.expiryDate) {
            await job.ref.update({
              status: 'Skipped',
              sanitizedError: 'CAMPAIGN_NOT_ACTIVE',
              errorDetail: 'Promotional campaign is not active.',
              leaseToken: null,
              updatedAt: new Date(now()).toISOString(),
            });
            results.push({ jobId: job.id, status: 'Skipped' });
            continue;
          }
        }
        if (job.providerMode === 'cloud') await reserveUsage(db, settings, job, nowMs, env);
        const sent = await deliver(job, env, fetchImpl);
        const finalStatus = job.providerMode === 'mock'
          ? 'Simulated'
          : job.providerMode === 'manual'
            ? 'Manual Pending'
            : 'Accepted';
        await job.ref.update({
          status: finalStatus,
          providerMessageId: sent.providerMessageId || null,
          manualUrl: sent.url || null,
          ...(sent.templateName ? { templateName: sent.templateName } : {}),
          ...(sent.templateLanguage ? { templateLanguage: sent.templateLanguage } : {}),
          deliveryConfirmed: false,
          acceptedAt: finalStatus === 'Accepted' ? nowIso : null,
          submittedAt: nowIso,
          sanitizedError: null,
          errorDetail: null,
          metaErrorCode: null,
          leaseToken: null,
          updatedAt: new Date(now()).toISOString(),
        });
        if (job.campaignId) await refreshCampaignStatus(job.campaignId);
        results.push({
          jobId: job.id,
          status: finalStatus,
          providerMessageId: sent.providerMessageId || null,
          deliveryConfirmed: false,
        });
      } catch (err) {
        // Unknown provider timeouts/5xx are never auto-retried: Meta may have accepted the send.
        const ambiguous = Boolean(err?.ambiguous);
        const retryable = err?.code === 'META_429' && attemptCount < MAX_RETRIES;
        const backoffMs = attemptCount === 1 ? 5 * 60_000 : 15 * 60_000;
        const retryAt = retryable ? new Date(now() + backoffMs).toISOString() : null;
        const nextStatus = ambiguous ? 'Delivery Unknown' : retryable ? 'Queued' : 'Failed';
        await job.ref.update({
          status: nextStatus,
          sanitizedError: safeProviderError(err),
          errorDetail: sanitizeErrorDetail(err?.detail || err?.message || ''),
          metaErrorCode: err?.metaErrorCode || null,
          leaseToken: null,
          nextRetryAt: retryAt,
          ...(retryAt ? { scheduledAt: retryAt } : {}),
          updatedAt: new Date(now()).toISOString(),
        });
        if (job.campaignId) await refreshCampaignStatus(job.campaignId);
        results.push({
          jobId: job.id,
          status: nextStatus,
          errorCode: safeProviderError(err),
          errorDetail: sanitizeErrorDetail(err?.detail || err?.message || ''),
        });
      }
    }
    return { ok: true, dryRun, discovered, processed: results.length, results };
  }

  async function refreshCampaignStatus(campaignId) {
    const ref = db.collection('communicationCampaigns').doc(campaignId);
    const snap = await ref.get();
    if (!snap.exists) return;
    const jobs = await db.collection('communicationJobs').where('campaignId', '==', campaignId).limit(500).get();
    const statuses = snapshotDocs(jobs).map((d) => d.data()?.status || '');
    if (!statuses.length) return;
    const active = statuses.some((s) => ['Queued', 'Processing', 'Manual Pending'].includes(s));
    const finalSuccess = statuses.every((s) => ['Accepted', 'Submitted', 'Sent', 'Delivered', 'Read', 'Simulated', 'Manually Sent'].includes(s));
    const state = active ? (statuses.includes('Processing') ? 'Processing' : 'Queued') : finalSuccess ? 'Completed' : 'Partially Failed';
    await ref.update({ state, completedAt: active ? null : new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString() });
  }

  async function discoverDueReminders({ dryRun = false, nowMs = now() } = {}) {
    const settings = await getSettings();
    const today = istDate(nowMs);
    const localTime = istTime(nowMs);
    if (localTime < settings.sendingTime) return 0;
    const expiry7Enabled = settings.automations?.expiry_7d !== false;
    const renewal3Enabled = settings.automations?.renewal_3d !== false;
    if (!expiry7Enabled && !renewal3Enabled && settings.automations?.expired_membership !== true) return 0;
    const configuredDays = settings.reminderDays.length ? [...settings.reminderDays].sort((a, b) => a - b) : [7, 3];
    const maxDays = Math.max(...configuredDays, 0);
    let created = 0;

    if (expiry7Enabled || renewal3Enabled) {
      for (let offset = 1; offset <= maxDays; offset += 1) {
        const target = new Date(new Date(`${today}T12:00:00+05:30`).getTime() + offset * 86400000);
        const expiry = istDate(target.getTime());
        const duePeriods = await db.collection('membershipPeriods')
          .where('expiryDate', '==', expiry)
          .limit(REMINDER_QUERY_LIMIT)
          .get();
        for (const periodDoc of snapshotDocs(duePeriods)) {
          const period = periodDoc.data() || {};
          const memberDocId = String(period.memberDocId || '');
          if (!memberDocId || period.lifecycleStatus === 'Cancelled' || period.startDate > today || period.expiryDate < today) continue;
          const memberSnap = await db.collection('members').doc(memberDocId).get();
          if (!memberSnap.exists) continue;
          const member = memberSnap.data() || {};
          if (isInactiveMember(member) || member.whatsappConsent !== true) continue;
          const recipient = normalizePhone(member.whatsapp || member.phone);
          if (!recipient) continue;
          if (member.latestScheduledExpiry && member.latestScheduledExpiry > period.expiryDate) continue;
          const followOn = await db.collection('membershipPeriods')
            .where('memberDocId', '==', memberDocId)
            .limit(MEMBER_PERIODS_LIMIT)
            .get();
          const hasContinuation = snapshotDocs(followOn).some((d) => {
            const p = d.data() || {};
            return d.id !== periodDoc.id
              && p.lifecycleStatus !== 'Cancelled'
              && p.startDate > period.expiryDate
              && p.expiryDate >= p.startDate;
          });
          if (hasContinuation) continue;
          const daysRemaining = offset;
          const bandThreshold = configuredDays.find((day) => daysRemaining <= day) || Math.max(...configuredDays);
          const type = bandThreshold <= 3 ? 'renewal_3d' : 'expiry_7d';
          if (type === 'expiry_7d' && !expiry7Enabled) continue;
          if (type === 'renewal_3d' && !renewal3Enabled) continue;
          const idempotencyKey = `${periodDoc.id}:${type}`;
          const jobId = makeJobId(idempotencyKey);
          const jobRef = db.collection('communicationJobs').doc(jobId);
          const existing = await jobRef.get();
          if (existing.exists) continue;
          if (dryRun) { created += 1; continue; }
          const job = {
            jobId,
            memberDocId,
            memberId: member.memberId || '',
            memberName: member.name || '',
            membershipPeriodId: periodDoc.id,
            type,
            purpose: 'utility',
            recipient,
            template: type,
            parameters: [
              member.name || '',
              member.memberId || '',
              period.planName || member.plan || '',
              period.expiryDate,
              String(daysRemaining),
              member.gymPhone || '',
            ],
            message: renderMessage(type, {
              name: member.name,
              memberId: member.memberId,
              planName: period.planName || member.plan,
              expiryDate: period.expiryDate,
              gymPhone: member.gymPhone || '',
              daysRemaining,
            }),
            providerMode: resolveMode(settings, env),
            status: 'Queued',
            deliveryConfirmed: false,
            idempotencyKey,
            scheduledAt: istToIso(today, settings.sendingTime),
            attemptCount: 0,
            nextRetryAt: null,
            providerMessageId: null,
            sanitizedError: null,
            errorDetail: null,
            metaErrorCode: null,
            createdAt: new Date(nowMs).toISOString(),
            updatedAt: new Date(nowMs).toISOString(),
          };
          const inserted = await db.runTransaction(async (tx) => {
            const fresh = await tx.get(jobRef);
            if (fresh.exists) return false;
            tx.set(jobRef, job);
            return true;
          });
          if (inserted) created += 1;
        }
      }
    }

    if (settings.automations?.expired_membership === true) {
      const yesterday = istDate(new Date(`${today}T12:00:00+05:30`).getTime() - 86400000);
      const expired = await db.collection('membershipPeriods')
        .where('expiryDate', '==', yesterday)
        .limit(REMINDER_QUERY_LIMIT)
        .get();
      for (const periodDoc of snapshotDocs(expired)) {
        const period = periodDoc.data() || {};
        const memberDocId = String(period.memberDocId || '');
        if (!memberDocId || period.lifecycleStatus === 'Cancelled') continue;
        const memberSnap = await db.collection('members').doc(memberDocId).get();
        if (!memberSnap.exists) continue;
        const member = memberSnap.data() || {};
        if (isInactiveMember(member) || member.whatsappConsent !== true) continue;
        const recipient = normalizePhone(member.whatsapp || member.phone);
        if (!recipient) continue;
        if (member.latestScheduledExpiry && member.latestScheduledExpiry > yesterday) continue;
        const idempotencyKey = `${periodDoc.id}:expired_membership`;
        const jobId = makeJobId(idempotencyKey);
        const jobRef = db.collection('communicationJobs').doc(jobId);
        const prior = await jobRef.get();
        if (prior.exists) continue;
        if (dryRun) { created += 1; continue; }
        const job = {
          jobId,
          memberDocId,
          memberId: member.memberId || '',
          memberName: member.name || '',
          membershipPeriodId: periodDoc.id,
          type: 'expired_membership',
          purpose: 'utility',
          recipient,
          template: 'expired_membership',
          parameters: [member.name || '', member.memberId || '', period.planName || member.plan || '', yesterday],
          message: renderMessage('expired_membership', {
            name: member.name,
            memberId: member.memberId,
            planName: period.planName || member.plan,
            expiryDate: yesterday,
          }),
          providerMode: resolveMode(settings, env),
          status: 'Queued',
          deliveryConfirmed: false,
          idempotencyKey,
          scheduledAt: istToIso(today, settings.sendingTime),
          attemptCount: 0,
          nextRetryAt: null,
          providerMessageId: null,
          sanitizedError: null,
          errorDetail: null,
          metaErrorCode: null,
          createdAt: new Date(nowMs).toISOString(),
          updatedAt: new Date(nowMs).toISOString(),
        };
        const inserted = await db.runTransaction(async (tx) => {
          const fresh = await tx.get(jobRef);
          if (fresh.exists) return false;
          tx.set(jobRef, job);
          return true;
        });
        if (inserted) created += 1;
      }
    }
    return created;
  }

  async function testConnection(source = env, fetcher = fetchImpl) {
    const cfg = validateCloudConfig(source);
    if (!cfg.connectionReady) {
      throw error(503, 'CLOUD_NOT_CONFIGURED', `Cloud API connection config incomplete. Missing: ${cfg.missingConnection.join(', ')}.`, {
        details: { missing: cfg.missingConnection },
      });
    }
    const version = getGraphApiVersion(source);
    const url = `https://graph.facebook.com/${version}/${encodeURIComponent(String(source.WHATSAPP_PHONE_NUMBER_ID).trim())}?fields=id,display_phone_number,verified_name,quality_rating`;
    let response;
    try {
      response = await fetcher(url, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bearer ${source.WHATSAPP_ACCESS_TOKEN}` },
      });
    } catch (err) {
      const code = err?.name === 'TimeoutError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK';
      throw error(502, code, code === 'PROVIDER_TIMEOUT' ? 'Timed out connecting to Meta Graph API.' : 'Network error connecting to Meta Graph API.');
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const parsed = parseGraphApiError(data, response.status);
      throw error(response.status === 401 || response.status === 403 ? 502 : 502, parsed.code, parsed.detail, {
        metaErrorCode: parsed.metaErrorCode,
        detail: parsed.detail,
      });
    }
    return {
      ok: true,
      connected: true,
      graphApiVersion: version,
      displayPhoneNumber: data.display_phone_number || null,
      verifiedName: data.verified_name || null,
      qualityRating: data.quality_rating || null,
      testMode: cfg.testMode,
      providerEnabled: cfg.providerEnabled,
      defaultTemplateName: cfg.defaultTemplateName,
      templateLanguage: cfg.templateLanguage,
      webhookReady: cfg.webhookReady,
      missingWebhook: cfg.missingWebhook,
    };
  }

  async function sendTestMessage(input = {}, source = env, fetcher = fetchImpl) {
    const cfg = validateCloudConfig(source);
    if (!cfg.providerEnabled) {
      throw error(409, 'CLOUD_DISABLED', 'Cloud API is disabled by the server (WHATSAPP_ENABLED must be true).');
    }
    if (!cfg.connectionReady) {
      throw error(503, 'CLOUD_NOT_CONFIGURED', `Cloud API config incomplete. Missing: ${cfg.missingConnection.join(', ')}.`);
    }
    const recipient = normalizePhone(input.recipient);
    if (!recipient) {
      throw error(400, 'INVALID_RECIPIENT', 'Enter a valid Indian mobile number for the test message.');
    }
    if (isTestMode(source) && !isRecipientAllowedInTestMode(recipient, source)) {
      throw error(403, 'TEST_RECIPIENT_NOT_ALLOWED', 'The recipient is not authorized in WhatsApp test mode (WHATSAPP_TEST_RECIPIENTS).');
    }
    const templateName = String(input.templateName || cfg.defaultTemplateName || '').trim();
    if (!templateName) {
      throw error(503, 'TEMPLATE_NOT_CONFIGURED', 'Configure WHATSAPP_TEMPLATE_NAME (for example hello_world) before sending a test message.');
    }
    const templateLanguage = String(input.language || cfg.templateLanguage || 'en_US').trim() || 'en_US';
    const parameters = isZeroParamTemplate(templateName)
      ? []
      : (Array.isArray(input.parameters) ? input.parameters.map((v) => String(v ?? '')) : []);
    const idempotencyKey = typeof input.idempotencyKey === 'string' && /^[A-Za-z0-9_-]{8,120}$/.test(input.idempotencyKey)
      ? input.idempotencyKey
      : `test_${now()}_${crypto.randomBytes(4).toString('hex')}`;

    const jobId = makeJobId(idempotencyKey);
    const jobRef = db.collection('communicationJobs').doc(jobId);
    const nowIso = new Date(now()).toISOString();
    const job = {
      jobId,
      memberDocId: null,
      memberId: 'TEST',
      memberName: 'Owner Test',
      membershipPeriodId: null,
      paymentId: null,
      campaignId: null,
      type: 'test',
      purpose: 'utility',
      recipient,
      template: templateName,
      templateName,
      templateLanguage,
      parameters,
      message: `Test template "${templateName}" (${templateLanguage})`,
      scheduledAt: nowIso,
      providerMode: 'cloud',
      status: 'Processing',
      deliveryConfirmed: false,
      idempotencyKey,
      attemptCount: 1,
      nextRetryAt: null,
      providerMessageId: null,
      sanitizedError: null,
      errorDetail: null,
      metaErrorCode: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const inserted = await db.runTransaction(async (tx) => {
      const prior = await tx.get(jobRef);
      if (prior?.exists) return { existed: true, data: prior.data() || {} };
      tx.set(jobRef, job);
      return { existed: false };
    });
    if (inserted.existed) {
      return {
        ok: inserted.data.status === 'Accepted' || inserted.data.status === 'Delivered',
        jobId,
        duplicate: true,
        status: inserted.data.status,
        deliveryConfirmed: ['Delivered', 'Read'].includes(inserted.data.status),
        providerMessageId: inserted.data.providerMessageId || null,
        templateName: inserted.data.templateName || templateName,
        templateLanguage: inserted.data.templateLanguage || templateLanguage,
        recipientMasked: maskPhone(recipient),
      };
    }

    try {
      const sent = await deliver(job, source, fetcher);
      await jobRef.update({
        status: 'Accepted',
        providerMessageId: sent.providerMessageId,
        deliveryConfirmed: false,
        acceptedAt: new Date(now()).toISOString(),
        submittedAt: new Date(now()).toISOString(),
        sanitizedError: null,
        errorDetail: null,
        metaErrorCode: null,
        updatedAt: new Date(now()).toISOString(),
      });
      return {
        ok: true,
        jobId,
        status: 'Accepted',
        deliveryConfirmed: false,
        providerMessageId: sent.providerMessageId,
        templateName,
        templateLanguage,
        recipientMasked: maskPhone(recipient),
        note: 'Meta accepted the request. Delivery is only confirmed by a webhook status event.',
      };
    } catch (err) {
      const ambiguous = Boolean(err?.ambiguous);
      const nextStatus = ambiguous ? 'Delivery Unknown' : 'Failed';
      const detail = sanitizeErrorDetail(err?.detail || err?.message || 'WhatsApp test send failed.');
      const code = safeProviderError(err);
      await jobRef.update({
        status: nextStatus,
        sanitizedError: code,
        errorDetail: detail,
        metaErrorCode: err?.metaErrorCode || null,
        updatedAt: new Date(now()).toISOString(),
      });
      throw error(err?.statusCode || 502, code, detail, {
        details: {
          jobId,
          status: nextStatus,
          metaErrorCode: err?.metaErrorCode || null,
        },
      });
    }
  }

  async function deliver(job, source = env, fetcher = fetchImpl) {
    if (job.providerMode === 'mock') return { providerMessageId: `mock_${job.jobId}` };
    if (job.providerMode === 'manual') {
      return { url: `https://wa.me/${job.recipient}?text=${encodeURIComponent(job.message || '')}` };
    }
    if (String(source.WHATSAPP_ENABLED).toLowerCase() !== 'true') {
      throw error(409, 'CLOUD_DISABLED', 'Cloud API is disabled by the server.');
    }
    if (!cloudConfigured(source) && !job.templateName) {
      throw error(503, 'CLOUD_NOT_CONFIGURED', 'Cloud API configuration is incomplete.');
    }
    if (isTestMode(source) && !isRecipientAllowedInTestMode(job.recipient, source)) {
      throw error(403, 'TEST_RECIPIENT_NOT_ALLOWED', 'The recipient is not authorized in WhatsApp test mode.');
    }
    const { template, lang, params } = resolveTemplateConfig(job, source);
    if (!template) {
      throw error(503, 'TEMPLATE_NOT_CONFIGURED', 'No approved Meta template is configured for this message.');
    }
    const version = getGraphApiVersion(source);
    const payload = {
      messaging_product: 'whatsapp',
      to: job.recipient,
      type: 'template',
      template: {
        name: template,
        language: { code: lang },
        ...(params.length ? { components: [{ type: 'body', parameters: params }] } : {}),
      },
    };
    let response;
    try {
      response = await fetcher(`https://graph.facebook.com/${version}/${encodeURIComponent(String(source.WHATSAPP_PHONE_NUMBER_ID).trim())}/messages`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(12_000),
        headers: { Authorization: `Bearer ${source.WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      const code = err?.name === 'TimeoutError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK';
      throw Object.assign(new Error('WhatsApp provider response was not confirmed.'), {
        ambiguous: true,
        code,
        detail: code === 'PROVIDER_TIMEOUT' ? 'Timed out waiting for Meta API response.' : 'Network error calling Meta API.',
      });
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const status = response.status;
      const parsed = parseGraphApiError(data, status);
      const failure = error(status === 429 ? 429 : 502, parsed.code, parsed.detail, {
        detail: parsed.detail,
        metaErrorCode: parsed.metaErrorCode,
        metaErrorSubcode: parsed.metaErrorSubcode,
      });
      failure.ambiguous = status >= 500;
      throw failure;
    }
    const providerMessageId = data.messages?.[0]?.id;
    if (typeof providerMessageId !== 'string' || !providerMessageId) {
      throw Object.assign(new Error('Provider acceptance could not be confirmed.'), {
        ambiguous: true,
        code: 'MISSING_PROVIDER_ID',
        detail: 'Meta response did not include a message ID.',
      });
    }
    return { providerMessageId, templateName: template, templateLanguage: lang };
  }

  async function admin(input = {}) {
    const action = String(input.action || '');
    if (action === 'load') {
      const usageMonth = istDate(now()).slice(0, 7);
      const [settings, logsSnap, jobsSnap, campaignsSnap, templatesSnap] = await Promise.all([
        getSettings(),
        db.collection('messageLogs').orderBy('createdAt', 'desc').limit(100).get(),
        db.collection('communicationJobs').orderBy('createdAt', 'desc').limit(100).get(),
        db.collection('communicationCampaigns').orderBy('createdAt', 'desc').limit(100).get(),
        db.collection('communicationTemplates').orderBy('updatedAt', 'desc').limit(30).get(),
      ]);
      const usageSnap = await db.collection('communicationUsage').doc(`month_${usageMonth}`).get();
      const logs = snapshotDocs(logsSnap)
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
        .slice(0, 100);
      const jobs = snapshotDocs(jobsSnap)
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
        .slice(0, 100);
      const diag = diagnostics(env);
      const effectiveMode = resolveMode(settings, env);
      return {
        ok: true,
        settings,
        effectiveMode,
        diagnostics: diag,
        counts: summarizeJobCounts(jobs),
        usage: usageSnap.exists
          ? usageSnap.data() || {}
          : { month: usageMonth, estimatedSpend: 0, utilitySpend: 0, marketingSpend: 0 },
        logs,
        jobs,
        campaigns: snapshotDocs(campaignsSnap).map((d) => ({ id: d.id, ...d.data() })),
        templates: snapshotDocs(templatesSnap).map((d) => ({ id: d.id, ...d.data() })),
      };
    }
    if (action === 'save-settings') return saveSettings(input.settings || {});
    if (action === 'test-connection') return testConnection(env, fetchImpl);
    if (action === 'send-test') {
      return sendTestMessage({
        recipient: input.recipient,
        templateName: input.templateName,
        language: input.language,
        parameters: input.parameters,
        idempotencyKey: input.idempotencyKey,
      }, env, fetchImpl);
    }
    if (action === 'process-due' || action === 'run-due') {
      return processDue({ dryRun: input.dryRun === true, limit: input.limit || 5, maxCap: 10 });
    }
    if (action === 'manual-status') {
      const jobId = String(input.jobId || '');
      const status = input.status === 'Manually Sent' ? 'Manually Sent' : '';
      if (!/^[a-f0-9]{64}$/.test(jobId) || !status) {
        throw error(400, 'INVALID_STATUS', 'Select a valid manual message.');
      }
      const ref = db.collection('communicationJobs').doc(jobId);
      const updated = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists || snap.data()?.status !== 'Manual Pending') {
          throw error(409, 'MESSAGE_NOT_PENDING', 'Only manual pending messages can be marked sent.');
        }
        tx.update(ref, {
          status,
          manuallyMarkedAt: new Date(now()).toISOString(),
          updatedAt: new Date(now()).toISOString(),
        });
        return snap.data()?.campaignId || null;
      });
      if (updated) await refreshCampaignStatus(updated);
      return { ok: true, status };
    }
    if (action === 'cancel') {
      const jobId = String(input.jobId || '');
      const ref = db.collection('communicationJobs').doc(jobId);
      const campaignId = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists || !['Queued', 'Failed'].includes(snap.data()?.status)) {
          throw error(409, 'MESSAGE_NOT_CANCELLABLE', 'This message cannot be cancelled.');
        }
        tx.update(ref, { status: 'Cancelled', updatedAt: new Date(now()).toISOString() });
        return snap.data()?.campaignId || null;
      });
      if (campaignId) await refreshCampaignStatus(campaignId);
      return { ok: true, status: 'Cancelled' };
    }
    if (action === 'retry') {
      const jobId = String(input.jobId || '');
      const ref = db.collection('communicationJobs').doc(jobId);
      const campaignId = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists || !['Failed', 'Skipped'].includes(snap.data()?.status)) {
          throw error(409, 'MESSAGE_NOT_RETRYABLE', 'Only failed or skipped messages can be retried.');
        }
        const old = snap.data() || {};
        if ((Number(old.attemptCount) || 0) >= MAX_RETRIES) {
          throw error(409, 'RETRY_LIMIT', 'This message reached the maximum retry limit.');
        }
        const nowIso = new Date(now()).toISOString();
        tx.update(ref, {
          status: 'Queued',
          nextRetryAt: nowIso,
          scheduledAt: nowIso,
          updatedAt: nowIso,
        });
        return old.campaignId || null;
      });
      if (campaignId) await refreshCampaignStatus(campaignId);
      return { ok: true, status: 'Queued' };
    }
    if (action === 'create-campaign') {
      const campaign = input.campaign || {};
      const name = String(campaign.name || '').trim().slice(0, 80);
      const offer = String(campaign.offerTitle || '').trim().slice(0, 100);
      const audienceDays = campaign.audience === 'selected' ? null : Number(campaign.audience || 7);
      if (
        !name
        || !offer
        || !campaign.planId
        || (![3, 7, 15].includes(audienceDays) && campaign.audience !== 'selected')
        || !/^\d{4}-\d{2}-\d{2}$/.test(campaign.startDate || '')
        || !/^\d{4}-\d{2}-\d{2}$/.test(campaign.expiryDate || '')
        || campaign.expiryDate < campaign.startDate
      ) {
        throw error(400, 'INVALID_CAMPAIGN', 'Enter a campaign name, offer, membership plan, audience and valid offer date range.');
      }
      const recipients = Array.isArray(campaign.recipients) ? [...new Set(campaign.recipients.map(String))].slice(0, 500) : [];
      const planSnap = campaign.planId ? await db.collection('plans').doc(String(campaign.planId)).get() : null;
      if (campaign.planId && !planSnap?.exists) throw error(400, 'PLAN_NOT_FOUND', 'Select an existing membership plan.');
      const plan = planSnap?.exists ? planSnap.data() || {} : {};
      const ref = db.collection('communicationCampaigns').doc();
      const timestamp = new Date(now()).toISOString();
      await ref.set({
        name,
        offerTitle: offer,
        planId: String(campaign.planId),
        planName: String(plan.name || ''),
        basePlanPrice: Number(plan.price) || 0,
        basePlanDuration: Number(plan.duration ?? plan.days) || 0,
        offerPrice: Math.max(0, Number(campaign.offerPrice) || 0),
        bonusValidityDays: Math.max(0, Math.min(365, Number(campaign.bonusValidityDays) || 0)),
        description: String(campaign.description || '').trim().slice(0, 500),
        startDate: campaign.startDate,
        expiryDate: campaign.expiryDate,
        audienceDays,
        recipientDocIds: recipients,
        state: 'Draft',
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      return { ok: true, campaignId: ref.id, state: 'Draft' };
    }
    if (action === 'confirm-campaign') {
      const campaignId = String(input.campaignId || '');
      const ref = db.collection('communicationCampaigns').doc(campaignId);
      const snap = await ref.get();
      if (!snap.exists || snap.data()?.state !== 'Draft') {
        throw error(409, 'CAMPAIGN_NOT_DRAFT', 'Only draft campaigns can be confirmed.');
      }
      const campaign = snap.data() || {};
      const settings = await getSettings();
      let queued = 0;
      let excluded = 0;
      const today = istDate(now());
      for (const memberDocId of (campaign.recipientDocIds || []).slice(0, 500)) {
        const memberSnap = await db.collection('members').doc(memberDocId).get();
        if (!memberSnap.exists) { excluded += 1; continue; }
        const member = memberSnap.data() || {};
        if (isInactiveMember(member) || member.whatsappMarketingConsent !== true) { excluded += 1; continue; }
        const periods = await db.collection('membershipPeriods').where('memberDocId', '==', memberDocId).limit(MEMBER_PERIODS_LIMIT).get();
        const active = snapshotDocs(periods)
          .map((d) => ({ id: d.id, ...(d.data() || {}) }))
          .filter((p) => p.lifecycleStatus !== 'Cancelled' && p.startDate <= today && p.expiryDate >= today)
          .sort((a, b) => a.startDate.localeCompare(b.startDate))
          .at(-1);
        const remainsDays = active
          ? Math.ceil((new Date(`${active.expiryDate}T12:00:00+05:30`).getTime() - new Date(`${today}T12:00:00+05:30`).getTime()) / 86400000)
          : -1;
        if (
          !active
          || remainsDays < 0
          || (campaign.audienceDays == null ? false : remainsDays > campaign.audienceDays)
          || remainsDays > 15
          || (member.latestScheduledExpiry && member.latestScheduledExpiry > active.expiryDate)
        ) { excluded += 1; continue; }
        const message = `Hello ${member.name || 'there'}, ${campaign.offerTitle}. ${campaign.description || ''} Offer price ₹${campaign.offerPrice}; ${campaign.bonusValidityDays ? `${campaign.bonusValidityDays} bonus days validity. ` : ''}Available until ${campaign.expiryDate}. Reply or contact IRONX FITNESS CLUB for details.`.trim();
        await enqueue({
          memberDocId,
          member,
          periodId: active.id,
          type: 'promotion',
          campaignId,
          message,
          purpose: 'marketing',
          idempotencyKey: `campaign:${campaignId}:${memberDocId}`,
          scheduledAt: campaign.startDate > today ? istToIso(campaign.startDate, settings.sendingTime) : new Date(now()).toISOString(),
          settings,
        });
        queued += 1;
      }
      const state = queued ? 'Queued' : 'Cancelled';
      await ref.update({
        state,
        queuedCount: queued,
        excludedCount: excluded,
        confirmedAt: new Date(now()).toISOString(),
        updatedAt: new Date(now()).toISOString(),
      });
      return { ok: true, state, queued, excluded };
    }
    if (action === 'save-template') {
      const template = input.template || {};
      const type = String(template.type || '');
      if (!TYPES.includes(type)) throw error(400, 'INVALID_TEMPLATE', 'Unsupported message template type.');
      const id = hash(type);
      const ref = db.collection('communicationTemplates').doc(id);
      const saved = {
        type,
        name: String(template.name || type).trim().slice(0, 80),
        language: String(template.language || 'en').slice(0, 16),
        body: String(template.body || '').trim().slice(0, 3000),
        enabled: template.enabled === true,
        metaTemplateName: String(template.metaTemplateName || '').trim().slice(0, 128),
        approvalStatus: String(template.approvalStatus || 'Not configured').slice(0, 40),
        updatedAt: new Date(now()).toISOString(),
      };
      await ref.set(saved);
      return { ok: true, template: { id, ...saved } };
    }
    throw error(400, 'UNKNOWN_ACTION', 'Unsupported communication action.');
  }

  return {
    getSettings,
    saveSettings,
    enqueue,
    processDue,
    discoverDueReminders,
    refreshCampaignStatus,
    testConnection,
    sendTestMessage,
    admin,
    diagnostics,
    deliver,
  };
}

function cloudConfigured(env) {
  return Boolean(
    String(env.WHATSAPP_ACCESS_TOKEN || '').trim()
    && String(env.WHATSAPP_PHONE_NUMBER_ID || '').trim()
    && (String(env.WHATSAPP_TEMPLATE_NAME || '').trim() || String(env.WHATSAPP_TEMPLATE_WELCOME || '').trim()),
  );
}

const ALLOWED_ERROR_CODES = new Set([
  'META_400',
  'META_401',
  'META_403',
  'META_404',
  'META_429',
  'META_500',
  'META_502',
  'META_503',
  'PROVIDER_TIMEOUT',
  'PROVIDER_NETWORK',
  'MISSING_PROVIDER_ID',
  'TEST_RECIPIENT_NOT_ALLOWED',
  'CLOUD_DISABLED',
  'CLOUD_NOT_CONFIGURED',
  'TEMPLATE_NOT_CONFIGURED',
  'DAILY_MESSAGE_LIMIT',
  'MONTHLY_BUDGET_LIMIT',
  'COST_ESTIMATE_MISSING',
]);

function safeProviderError(err) {
  const code = String(err?.code || '');
  return ALLOWED_ERROR_CODES.has(code) ? code : 'PROVIDER_ERROR';
}

module.exports = {
  DEFAULT_SETTINGS,
  TYPES,
  QUEUE_STATUSES,
  MAX_RETRIES,
  createCommunicationsService,
  cloudConfigured,
  normalSettings,
  istDate,
  istTime,
  resolveTemplateConfig,
  summarizeJobCounts,
};
