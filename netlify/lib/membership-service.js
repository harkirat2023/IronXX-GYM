'use strict';

const crypto = require('node:crypto');
const {
  MAX_AMOUNT,
  isValidDateOnly,
  addDaysIso,
  todayInIst,
  calculateExpiryDate,
  deriveMembershipStatus,
  roundMoney,
  computePaymentStatus,
  normalizePlanForMembership,
  formatDisplayDate,
  buildMembershipPeriod,
} = require('./membership');
const { renderMessage, normalizePhone } = require('./whatsapp');

const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{8,120}$/;
const DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MEMBER_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const PAYMENT_METHODS = Object.freeze(['Cash', 'UPI', 'Card', 'Bank Transfer']);
const communicationTransactionContext = new WeakMap();

function communicationJobId(key) { return crypto.createHash('sha256').update(String(key)).digest('hex'); }
function communicationScheduledAt(date, time, nowIso) {
  return isValidDateOnly(date) ? `${date}T${/^([01]\d|2[0-3]):[0-5]\d$/.test(String(time || '')) ? time : '10:00'}:00+05:30` : nowIso;
}
async function queueMembershipCommunication(tx, { db, type, memberDocId, member, period, payment = null, nowIso, env = process.env }) {
  if (member.whatsappConsent !== true) return null;
  const key = `${type}:${period?.id || memberDocId}:${payment?.id || ''}`;
  const id = communicationJobId(key);
  const jobRef = db.collection('communicationJobs').doc(id);
  let context = communicationTransactionContext.get(tx);
  if (!context) {
    const [settingsSnap, gymSnap] = await Promise.all([
      tx.get(db.collection('communicationSettings').doc('main')),
      tx.get(db.collection('gymInfo').doc('main')),
    ]);
    context = {
      settings: settingsSnap?.exists ? settingsSnap.data() || {} : {},
      gym: gymSnap?.exists ? gymSnap.data() || {} : {},
    };
    communicationTransactionContext.set(tx, context);
  }
  const { settings, gym } = context;
  if (settings.automations && settings.automations[type] === false) return null;
  const mode = ['mock', 'manual', 'cloud'].includes(settings.mode) ? settings.mode : (env.NETLIFY_DEV === 'true' || env.NODE_ENV === 'development' ? 'mock' : 'manual');
  const recipient = normalizePhone(member.whatsapp || member.phone);
  if (!recipient) return null;
  const params = [member.name || '', member.memberId || '', period?.planName || member.plan || '', period?.startDate || member.startDate || '', period?.expiryDate || member.expiryDate || '', String(period?.duration || ''), String(period?.amount || ''), String(period?.amountPaid || ''), String(Math.max(0, Number(period?.amount || 0) - Number(period?.amountPaid || 0))), payment?.receiptNo || '', payment?.date || '', payment?.method || ''];
  const message = renderMessage(type, { name: member.name, memberId: member.memberId, planName: period?.planName || member.plan, startDate: period?.startDate || member.startDate, expiryDate: period?.expiryDate || member.expiryDate, duration: period?.duration || '', fee: period?.amount ?? member.totalFee, amount: payment?.amount || 0, amountPaid: period?.amountPaid ?? member.amountPaid, pendingBalance: Math.max(0, Number(period?.amount ?? member.totalFee ?? 0) - Number(period?.amountPaid ?? member.amountPaid ?? 0)), receiptNo: payment?.receiptNo || '', paymentDate: payment?.date || '', paymentMethod: payment?.method || '', gymPhone: gym.whatsapp || gym.phone || '', scheduled: Boolean(period?.startDate && period.startDate > new Date(nowIso).toISOString().slice(0, 10)) });
  const job = { jobId: id, memberDocId, memberId: member.memberId || '', membershipPeriodId: period?.id || null, paymentId: payment?.id || null, type, purpose: 'utility', recipient, template: type, parameters: params, message, providerMode: mode, status: 'Queued', idempotencyKey: key, attemptCount: 0, nextRetryAt: null, providerMessageId: null, scheduledAt: type === 'welcome' && period?.startDate > new Date(nowIso).toISOString().slice(0, 10) ? communicationScheduledAt(period.startDate, settings.sendingTime, nowIso) : nowIso, createdAt: nowIso, updatedAt: nowIso };
  // The parent membership operation is idempotent and creates a unique period
  // ID. Avoid a read here so a second queued communication in the same
  // Firestore transaction never performs a read after its first queued write.
  tx.set(jobRef, job);
  return id;
}

class MembershipError extends Error {
  constructor(statusCode, code, message, extra = {}) {
    super(message);
    this.name = 'MembershipError';
    this.statusCode = statusCode;
    this.code = code;
    if (extra.fields) this.fields = extra.fields;
    if (extra.details) this.details = extra.details;
  }
}

function fail(statusCode, code, message, extra) {
  return new MembershipError(statusCode, code, message, extra);
}

function cleanSingleLine(value, max) {
  return String(value == null ? '' : value)
    .normalize('NFKC')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanMultiline(value, max) {
  return String(value == null ? '' : value)
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

function requireDocId(value, field, label) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!DOC_ID_RE.test(raw)) {
    throw fail(400, 'INVALID_INPUT', `${label} is missing or invalid.`, { fields: { [field]: `${label} is invalid.` } });
  }
  return raw;
}

function requireDate(value, label, field) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!isValidDateOnly(raw) || raw < '1990-01-01' || raw > '2100-12-31') {
    throw fail(400, 'INVALID_DATE', `${label} must be a valid date (YYYY-MM-DD).`, { fields: { [field]: `Enter a valid ${label.toLowerCase()}.` } });
  }
  return raw;
}

function optionalDate(value, label, field) {
  if (value === undefined || value === null || String(value).trim() === '') return '';
  return requireDate(value, label, field);
}

function parseMoney(value, label, field, { min = 0 } = {}) {
  const num = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
  const rounded = roundMoney(num);
  if (!Number.isFinite(rounded) || rounded < min || rounded > MAX_AMOUNT) {
    throw fail(400, 'INVALID_AMOUNT', `${label} must be a valid amount.`, { fields: { [field]: `Enter a valid ${label.toLowerCase()}.` } });
  }
  return rounded;
}

function requireIdempotencyKey(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!IDEMPOTENCY_RE.test(raw)) {
    throw fail(400, 'INVALID_IDEMPOTENCY_KEY', 'Missing or invalid request key. Please reopen the form and try again.', {
      fields: { idempotencyKey: 'Invalid request key.' },
    });
  }
  return raw;
}

function normalizePaymentMethod(value) {
  const method = cleanSingleLine(value == null || value === '' ? 'Cash' : value, 40);
  if (!PAYMENT_METHODS.includes(method)) {
    throw fail(400, 'INVALID_PAYMENT_METHOD', 'Select a valid payment method.', {
      fields: { paymentMethod: 'Choose Cash, UPI, Card or Bank Transfer.' },
    });
  }
  return method;
}

function snapshotDocs(snap) {
  return snap && Array.isArray(snap.docs) ? snap.docs : [];
}

function operationRef(db, scope, key) {
  const hash = crypto.createHash('sha256').update(`${scope}:${key}`).digest('hex');
  return db.collection('membershipOperationKeys').doc(hash);
}

function comparePeriodsDesc(a, b) {
  return String(b.startDate || '').localeCompare(String(a.startDate || ''))
    || String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    || String(b.id || '').localeCompare(String(a.id || ''));
}

function isExplicitlyInactive(member) {
  return member.inactive === true
    || member.active === false
    || member.status === 'Inactive'
    || member.membershipStatus === 'Inactive';
}

function nextMemberIdFromMembers(docs) {
  let max = 0;
  for (const doc of docs) {
    const data = (doc && typeof doc.data === 'function' ? doc.data() : doc) || {};
    const m = String(data.memberId || '');
    const found = m.match(/\d+/);
    const n = found ? parseInt(found[0], 10) : 0;
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `M${String(max + 1).padStart(4, '0')}`;
}

function createMembershipService({ db, now = () => Date.now(), randomHex = (n) => crypto.randomBytes(n).toString('hex') } = {}) {
  if (!db) throw new Error('createMembershipService requires a Firestore db');

  function currentMs() {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  }

  function makeReceiptNo(ms) {
    return `R${ms.toString(36).toUpperCase()}${String(randomHex(3)).toUpperCase()}`;
  }

  async function readPlanForUpdate(tx, planId) {
    const planRef = db.collection('plans').doc(planId);
    const snap = await tx.get(planRef);
    if (!snap || !snap.exists) {
      throw fail(404, 'PLAN_NOT_FOUND', 'The selected membership plan was not found. Please refresh and try again.', {
        fields: { planId: 'Select an existing membership plan.' },
      });
    }
    const normalized = normalizePlanForMembership(planId, snap.data());
    if (!normalized.ok) {
      throw fail(400, normalized.code, normalized.error, { fields: { planId: normalized.error } });
    }
    return normalized.plan;
  }

  /* ------------------------------------------------------------------------
     Create member + initial membership period + optional initial payment
     ------------------------------------------------------------------------ */
  async function createMember(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw fail(400, 'INVALID_INPUT', 'Invalid request body.');
    }
    const memberId = typeof input.memberId === 'string' ? input.memberId.trim() : '';
    if (!MEMBER_ID_RE.test(memberId)) {
      throw fail(400, 'INVALID_MEMBER_ID', 'Member ID must be 1-32 letters, numbers, hyphens or underscores.', {
        fields: { memberId: 'Enter a valid Member ID (letters, numbers, - or _).' },
      });
    }
    const name = cleanSingleLine(input.name, 80);
    if (name.length < 2) {
      throw fail(400, 'INVALID_NAME', 'Member name is required.', { fields: { name: 'Enter the member name.' } });
    }
    const phone = cleanSingleLine(input.phone, 24);
    if (phone.length < 5) {
      throw fail(400, 'INVALID_PHONE', 'Member phone number is required.', { fields: { phone: 'Enter a valid phone number.' } });
    }
    const fatherName = cleanSingleLine(input.fatherName, 80);
    const emergency = cleanSingleLine(input.emergency, 24);
    const whatsapp = cleanSingleLine(input.whatsapp || input.phone, 24);
    const whatsappConsent = input.whatsappConsent === true;
    const whatsappMarketingConsent = input.whatsappMarketingConsent === true;
    const whatsappConsentSource = whatsappConsent ? (cleanSingleLine(input.whatsappConsentSource, 64) || 'owner_add_member') : null;
    const whatsappConsentAt = whatsappConsent ? (input.whatsappConsentAt || new Date(currentMs()).toISOString()) : null;
    const whatsappMarketingConsentSource = whatsappMarketingConsent ? (cleanSingleLine(input.whatsappMarketingConsentSource, 64) || 'owner_add_member') : null;
    const whatsappMarketingConsentAt = whatsappMarketingConsent ? (input.whatsappMarketingConsentAt || new Date(currentMs()).toISOString()) : null;
    const gender = cleanSingleLine(input.gender || 'Other', 20) || 'Other';
    const dob = optionalDate(input.dob, 'Date of birth', 'dob');
    const dateToday = todayInIst(new Date(currentMs()));
    const joiningDate = optionalDate(input.joiningDate, 'Joining date', 'joiningDate') || dateToday;
    const address = cleanMultiline(input.address, 300);
    const notes = cleanMultiline(input.notes, 1000);
    const planId = requireDocId(input.planId, 'planId', 'Membership plan');
    const startDate = requireDate(input.startDate, 'Start date', 'startDate');
    const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
    const paymentMethod = normalizePaymentMethod(input.paymentMethod);
    const paymentDate = optionalDate(input.paymentDate, 'Payment date', 'paymentDate') || dateToday;
    const opRef = operationRef(db, 'create-member', `${memberId}:${idempotencyKey}`);

    // Replaying the same request key returns the stored result (no duplicate
    // member, period or payment), even though the member now exists.
    const existingOp = await opRef.get();
    if (existingOp && existingOp.exists) {
      return { ...(existingOp.data().result || {}), idempotentReplay: true };
    }

    let totalFeeOverride = null;
    if (input.totalFee !== undefined && input.totalFee !== null && input.totalFee !== '') {
      totalFeeOverride = parseMoney(input.totalFee, 'Total fee', 'totalFee');
    }
    let amountPaidInput = 0;
    if (input.amountPaid !== undefined && input.amountPaid !== null && input.amountPaid !== '') {
      amountPaidInput = parseMoney(input.amountPaid, 'Amount paid', 'amountPaid');
    }
    if (totalFeeOverride !== null && Math.round(amountPaidInput * 100) > Math.round(totalFeeOverride * 100)) {
      throw fail(400, 'PAID_EXCEEDS_TOTAL', 'Amount paid cannot be more than the total fee.', {
        fields: { amountPaid: 'Enter an amount up to the total fee.' },
      });
    }

    // Legacy members created before Phase 2 are not in memberIdIndex.
    const existing = await db.collection('members').where('memberId', '==', memberId).limit(1).get();
    if (snapshotDocs(existing).length > 0) {
      throw fail(409, 'MEMBER_ID_EXISTS', `A member with Member ID ${memberId} already exists. Please use a different Member ID.`, {
        fields: { memberId: 'This Member ID is already in use.' },
      });
    }

    const indexRef = db.collection('memberIdIndex').doc(memberId);
    const memberRef = db.collection('members').doc();
    const periodRef = db.collection('membershipPeriods').doc();
    const paymentDocRef = db.collection('payments').doc();

    return db.runTransaction(async (tx) => {
      const opSnap = await tx.get(opRef);
      if (opSnap && opSnap.exists) {
        return { ...(opSnap.data().result || {}), idempotentReplay: true };
      }
      const indexSnap = await tx.get(indexRef);
      if (indexSnap && indexSnap.exists) {
        throw fail(409, 'MEMBER_ID_EXISTS', `A member with Member ID ${memberId} already exists. Please use a different Member ID.`, {
          fields: { memberId: 'This Member ID is already in use.' },
        });
      }
      const plan = await readPlanForUpdate(tx, planId);

      const totalFee = totalFeeOverride === null ? plan.price : totalFeeOverride;
      const amountPaid = amountPaidInput;
      if (Math.round(amountPaid * 100) > Math.round(totalFee * 100)) {
        throw fail(400, 'PAID_EXCEEDS_TOTAL', 'Amount paid cannot be more than the total fee.', {
          fields: { amountPaid: 'Enter an amount up to the total fee.' },
        });
      }
      const expiryDate = calculateExpiryDate(startDate, plan.duration);
      if (!expiryDate) {
        throw fail(400, 'INVALID_DURATION', 'The selected plan has an invalid duration.', { fields: { planId: 'Plan duration is invalid.' } });
      }

      const ms = currentMs();
      const nowIso = new Date(ms).toISOString();
      const today = todayInIst(new Date(ms));
      const paymentId = amountPaid > 0 ? paymentDocRef.id : null;
      const receiptNo = amountPaid > 0 ? makeReceiptNo(ms) : null;
      const period = buildMembershipPeriod({
        memberDocId: memberRef.id,
        memberId,
        plan,
        startDate,
        expiryDate,
        amount: totalFee,
        amountPaid,
        paymentIds: paymentId ? [paymentId] : [],
        createdAt: nowIso,
        today,
      });
      const payment = amountPaid > 0 ? {
        memberDocId: memberRef.id,
        memberId,
        memberName: name,
        amount: amountPaid,
        method: paymentMethod,
        date: paymentDate,
        notes: `New membership – ${plan.name}`,
        receiptNo,
        periodId: periodRef.id,
        planId: plan.id,
        planName: plan.name,
        startDate,
        expiryDate,
        paymentType: 'New Membership',
        createdAt: nowIso,
      } : null;
      const member = {
        memberId,
        name,
        fatherName,
        phone,
        whatsapp,
        whatsappNormalized: normalizePhone(whatsapp),
        whatsappConsent,
        whatsappMarketingConsent,
        whatsappConsentSource,
        whatsappConsentAt,
        whatsappMarketingConsentSource,
        whatsappMarketingConsentAt,
        emergency,
        gender,
        dob,
        joiningDate,
        address,
        plan: plan.name,
        planId: plan.id,
        startDate,
        expiryDate,
        totalFee,
        amountPaid,
        pendingBalance: roundMoney(Math.max(0, totalFee - amountPaid)),
        notes,
        currentPeriodId: periodRef.id,
        membershipStatus: period.membershipStatus,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      await queueMembershipCommunication(tx, { db, type: 'welcome', memberDocId: memberRef.id, member, period: { ...period, id: periodRef.id }, nowIso });
      if (payment) await queueMembershipCommunication(tx, { db, type: 'payment_confirmation', memberDocId: memberRef.id, member, period: { ...period, id: periodRef.id }, payment: { ...payment, id: paymentDocRef.id }, nowIso });

      tx.set(indexRef, { memberDocId: memberRef.id, memberId, createdAt: nowIso });
      tx.set(memberRef, member);
      tx.set(periodRef, period);
      if (payment) tx.set(paymentDocRef, payment);
      const result = {
        ok: true,
        memberDocId: memberRef.id,
        memberId,
        periodId: periodRef.id,
        paymentId,
        receiptNo,
        member,
        period,
        payment,
      };
      tx.set(opRef, { scope: 'create-member', result, createdAt: nowIso });
      return { ...result, idempotentReplay: false };
    });
  }

  /* ------------------------------------------------------------------------
     Renew membership: new period + optional payment, previous history intact
     ------------------------------------------------------------------------ */
  async function renewMembership(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw fail(400, 'INVALID_INPUT', 'Invalid request body.');
    }
    const memberDocId = requireDocId(input.memberDocId, 'memberDocId', 'Member');
    const planId = requireDocId(input.planId, 'planId', 'Membership plan');
    const startDate = requireDate(input.startDate, 'Renewal start date', 'startDate');
    const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
    const paymentMethod = normalizePaymentMethod(input.paymentMethod);
    const msForDefault = currentMs();
    const todayDefault = todayInIst(new Date(msForDefault));
    const paymentDate = optionalDate(input.paymentDate, 'Payment date', 'paymentDate') || todayDefault;
    const notes = cleanMultiline(input.notes, 300);
    const shiftNo = cleanSingleLine(input.shiftNo, 40);

    let requestedPaid = null; // null = default to full plan price
    if (input.amountPaid !== undefined && input.amountPaid !== null && input.amountPaid !== '') {
      requestedPaid = parseMoney(input.amountPaid, 'Amount paid', 'amountPaid');
    }

    const opRef = operationRef(db, 'renew-membership', `${memberDocId}:${idempotencyKey}`);
    const memberRef = db.collection('members').doc(memberDocId);
    const periodRef = db.collection('membershipPeriods').doc();
    const paymentDocRef = db.collection('payments').doc();

    const existingPeriods = await db.collection('membershipPeriods').where('memberDocId', '==', memberDocId).get();
    const memberPeriods = snapshotDocs(existingPeriods)
      .map((d) => ({ id: d.id, ...(d.data() || {}) }))
      .filter((period) => period.lifecycleStatus !== 'Cancelled')
      .sort((a, b) => String(b.expiryDate || '').localeCompare(String(a.expiryDate || ''))
        || comparePeriodsDesc(a, b));
    const latestExisting = memberPeriods[0] || null;

    return db.runTransaction(async (tx) => {
      const opSnap = await tx.get(opRef);
      if (opSnap && opSnap.exists) {
        return { ...(opSnap.data().result || {}), idempotentReplay: true };
      }
      const memberSnap = await tx.get(memberRef);
      if (!memberSnap || !memberSnap.exists) {
        throw fail(404, 'MEMBER_NOT_FOUND', 'Member not found.');
      }
      const plan = await readPlanForUpdate(tx, planId);
      const member = memberSnap.data() || {};

      const ms = currentMs();
      const nowIso = new Date(ms).toISOString();
      const today = todayInIst(new Date(ms));
      const existingExpiry = isValidDateOnly(member.expiryDate) ? member.expiryDate : '';
      const activePeriod = memberPeriods.find((period) => isValidDateOnly(period.startDate)
        && isValidDateOnly(period.expiryDate) && period.startDate <= today && period.expiryDate >= today);
      const candidateExpiries = member.inactive === true ? [] : [
        latestExisting?.expiryDate,
        member.latestScheduledExpiry,
        existingExpiry,
      ].filter(isValidDateOnly);
      const latestExpiry = candidateExpiries.sort().at(-1) || '';
      const afterLatest = latestExpiry && latestExpiry >= today ? addDaysIso(latestExpiry, 1) : today;
      const minStartDate = afterLatest && afterLatest > today ? afterLatest : today;
      if (startDate < minStartDate) {
        const message = `The next membership period can start on or after ${formatDisplayDate(minStartDate)}.`;
        throw fail(400, 'RENEWAL_START_BEFORE_EXPIRY', message, {
          fields: { startDate: `Choose ${formatDisplayDate(minStartDate)} or later.` },
          details: { minStartDate, currentExpiryDate: activePeriod?.expiryDate || existingExpiry, latestScheduledExpiry: latestExisting?.expiryDate || null },
        });
      }

      const expiryDate = calculateExpiryDate(startDate, plan.duration);
      if (!expiryDate) {
        throw fail(400, 'INVALID_DURATION', 'The selected plan has an invalid duration.', { fields: { planId: 'Plan duration is invalid.' } });
      }

      const amount = plan.price;
      const amountPaid = requestedPaid === null ? amount : requestedPaid;
      if (Math.round(amountPaid * 100) > Math.round(amount * 100)) {
        throw fail(400, 'PAID_EXCEEDS_TOTAL', 'Amount paid cannot be more than the plan price.', {
          fields: { amountPaid: 'Enter an amount up to the plan price.' },
        });
      }

      const paymentId = amountPaid > 0 ? paymentDocRef.id : null;
      const receiptNo = amountPaid > 0 ? makeReceiptNo(ms) : null;
      const previousPeriodId = (typeof member.latestScheduledPeriodId === 'string' && member.latestScheduledPeriodId)
        || latestExisting?.id
        || (typeof member.currentPeriodId === 'string' && member.currentPeriodId)
        || null;
      const period = buildMembershipPeriod({
        memberDocId,
        memberId: typeof member.memberId === 'string' ? member.memberId : '',
        plan,
        startDate,
        expiryDate,
        amount,
        amountPaid,
        renewedFromPeriodId: previousPeriodId,
        paymentIds: paymentId ? [paymentId] : [],
        createdAt: nowIso,
        today,
      });
      period.lifecycleStatus = startDate > today ? 'Scheduled' : 'Current';
      if (startDate > today) period.membershipStatus = 'Upcoming';
      const payment = amountPaid > 0 ? {
        memberDocId,
        memberId: typeof member.memberId === 'string' ? member.memberId : '',
        memberName: member.name || '',
        amount: amountPaid,
        method: paymentMethod,
        date: paymentDate,
        notes: notes || `Membership renewal – ${plan.name}`,
        receiptNo,
        shiftNo,
        periodId: periodRef.id,
        planId: plan.id,
        planName: plan.name,
        startDate,
        expiryDate,
        paymentType: 'Membership Renewal',
        createdAt: nowIso,
      } : null;

      const oldTotal = Number.isFinite(Number(member.totalFee)) ? roundMoney(Number(member.totalFee)) : 0;
      const oldPaid = Number.isFinite(Number(member.amountPaid)) ? roundMoney(Number(member.amountPaid)) : 0;
      const newTotal = roundMoney(oldTotal + amount);
      const newPaid = roundMoney(oldPaid + amountPaid);
      const newPending = roundMoney(Math.max(0, newTotal - newPaid));
      const updatedMember = {
        ...member,
        totalFee: newTotal,
        amountPaid: newPaid,
        pendingBalance: newPending,
        latestScheduledExpiry: expiryDate,
        latestScheduledPeriodId: periodRef.id,
        lastRenewalAt: nowIso,
        updatedAt: nowIso,
      };
      if (startDate <= today) {
        updatedMember.planId = plan.id;
        updatedMember.plan = plan.name;
        updatedMember.startDate = startDate;
        updatedMember.expiryDate = expiryDate;
        updatedMember.currentPeriodId = periodRef.id;
        updatedMember.active = true;
        updatedMember.status = period.membershipStatus;
        updatedMember.membershipStatus = period.membershipStatus;
        updatedMember.inactive = false;
      } else if (activePeriod) {
        updatedMember.currentPeriodId = activePeriod.id;
      }

      await queueMembershipCommunication(tx, { db, type: 'renewal_confirmation', memberDocId, member: updatedMember, period: { ...period, id: periodRef.id }, payment: payment ? { ...payment, id: paymentDocRef.id } : null, nowIso });
      if (payment) await queueMembershipCommunication(tx, { db, type: 'payment_confirmation', memberDocId, member: updatedMember, period: { ...period, id: periodRef.id }, payment: { ...payment, id: paymentDocRef.id }, nowIso });

      tx.set(periodRef, period);
      if (payment) tx.set(paymentDocRef, payment);
      tx.set(memberRef, updatedMember);
      const result = {
        ok: true,
        memberDocId,
        memberId: updatedMember.memberId || '',
        periodId: periodRef.id,
        paymentId,
        receiptNo,
        renewedFromPeriodId: previousPeriodId,
        member: updatedMember,
        period,
        payment,
      };
      tx.set(opRef, { scope: 'renew-membership', result, createdAt: nowIso });
      return { ...result, idempotentReplay: false };
    });
  }

  /* ------------------------------------------------------------------------
     Edit the business member ID while preserving immutable document IDs
     ------------------------------------------------------------------------ */
  async function updateMemberId(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail(400, 'INVALID_INPUT', 'Invalid request body.');
    const memberDocId = requireDocId(input.memberDocId, 'memberDocId', 'Member');
    const memberId = typeof input.memberId === 'string' ? input.memberId.trim() : '';
    if (!MEMBER_ID_RE.test(memberId)) throw fail(400, 'INVALID_MEMBER_ID', 'Member ID must be 1-32 letters, numbers, hyphens or underscores.');
    const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
    const memberRef = db.collection('members').doc(memberDocId);
    const newIndexRef = db.collection('memberIdIndex').doc(memberId);
    const opRef = operationRef(db, 'update-member-id', `${memberDocId}:${memberId}:${idempotencyKey}`);

    // Older member records may predate memberIdIndex. Check those rows too;
    // the index transaction below is still the race-safe uniqueness guard.
    const legacyMatches = await db.collection('members').where('memberId', '==', memberId).get();
    if (snapshotDocs(legacyMatches).some((doc) => doc.id !== memberDocId)) {
      throw fail(409, 'MEMBER_ID_EXISTS', `Member ID ${memberId} is already in use.`);
    }

    return db.runTransaction(async (tx) => {
      const opSnap = await tx.get(opRef);
      if (opSnap?.exists) return { ...(opSnap.data().result || {}), idempotentReplay: true };
      const memberSnap = await tx.get(memberRef);
      if (!memberSnap?.exists) throw fail(404, 'MEMBER_NOT_FOUND', 'Member not found.');
      const member = memberSnap.data() || {};
      const oldMemberId = typeof member.memberId === 'string' ? member.memberId : '';
      if (oldMemberId === memberId) return { ok: true, memberDocId, memberId, unchanged: true };
      const indexSnap = await tx.get(newIndexRef);
      if (indexSnap?.exists && indexSnap.data()?.memberDocId !== memberDocId) {
        throw fail(409, 'MEMBER_ID_EXISTS', `Member ID ${memberId} is already in use.`);
      }
      const nowIso = new Date(currentMs()).toISOString();
      const updatedMember = { ...member, memberId, updatedAt: nowIso };
      tx.set(memberRef, updatedMember);
      tx.set(newIndexRef, { memberDocId, memberId, createdAt: nowIso });
      if (oldMemberId && MEMBER_ID_RE.test(oldMemberId)) {
        const oldIndexRef = db.collection('memberIdIndex').doc(oldMemberId);
        const oldIndexSnap = await tx.get(oldIndexRef);
        if (oldIndexSnap?.exists && oldIndexSnap.data()?.memberDocId === memberDocId) tx.delete(oldIndexRef);
      }
      const result = { ok: true, memberDocId, previousMemberId: oldMemberId, memberId, member: updatedMember };
      tx.set(opRef, { scope: 'update-member-id', result, createdAt: nowIso });
      return { ...result, idempotentReplay: false };
    });
  }

  /* ------------------------------------------------------------------------
     Manual payment: atomic payment + member totals + period allocation
     ------------------------------------------------------------------------ */
  async function recordPayment(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw fail(400, 'INVALID_INPUT', 'Invalid request body.');
    }
    const memberDocId = requireDocId(input.memberDocId, 'memberDocId', 'Member');
    const amount = parseMoney(input.amount, 'Payment amount', 'amount', { min: 0.01 });
    const requestedPeriodId = input.periodId ? requireDocId(input.periodId, 'periodId', 'Membership period') : '';
    const paymentMethod = normalizePaymentMethod(input.method);
    const msForDefault = currentMs();
    const todayDefault = todayInIst(new Date(msForDefault));
    const paymentDate = optionalDate(input.date, 'Payment date', 'date') || todayDefault;
    const notes = cleanMultiline(input.notes, 300);
    const shiftNo = cleanSingleLine(input.shiftNo, 40);
    const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
    const opRef = operationRef(db, 'record-payment', `${memberDocId}:${idempotencyKey}`);
    const memberRef = db.collection('members').doc(memberDocId);
    const paymentRef = db.collection('payments').doc();

    return db.runTransaction(async (tx) => {
      const opSnap = await tx.get(opRef);
      if (opSnap && opSnap.exists) {
        return { ...(opSnap.data().result || {}), idempotentReplay: true };
      }
      const memberSnap = await tx.get(memberRef);
      if (!memberSnap || !memberSnap.exists) {
        throw fail(404, 'MEMBER_NOT_FOUND', 'Member not found.');
      }
      const member = memberSnap.data() || {};
      let periodRef = null;
      let periodSnap = null;
      const allocationPeriodId = requestedPeriodId || (typeof member.currentPeriodId === 'string' ? member.currentPeriodId : '');
      if (allocationPeriodId && DOC_ID_RE.test(allocationPeriodId)) {
        periodRef = db.collection('membershipPeriods').doc(allocationPeriodId);
        periodSnap = await tx.get(periodRef);
      }
      const period = periodSnap && periodSnap.exists && (periodSnap.data() || {}).memberDocId === memberDocId
        ? periodSnap.data()
        : null;
      if (requestedPeriodId && !period) throw fail(404, 'PERIOD_NOT_FOUND', 'The selected membership period was not found for this member.');
      const periodId = period ? periodRef.id : null;
      const dueForAllocation = period
        ? roundMoney(Math.max(0, (Number(period.amount) || 0) - (Number(period.amountPaid) || 0)))
        : roundMoney(Math.max(0, (Number(member.totalFee) || 0) - (Number(member.amountPaid) || 0)));
      if (amount > dueForAllocation) {
        throw fail(400, 'PAYMENT_EXCEEDS_BALANCE', `Payment amount cannot exceed the outstanding balance of ${dueForAllocation.toFixed(2)} for the selected membership period.`, {
          fields: { amount: 'Reduce the amount or choose another membership period.' },
          details: { balance: dueForAllocation, periodId },
        });
      }

      const ms = currentMs();
      const nowIso = new Date(ms).toISOString();
      const receiptNo = makeReceiptNo(ms);
      const payment = {
        memberDocId,
        memberId: typeof member.memberId === 'string' ? member.memberId : '',
        memberName: member.name || '',
        amount,
        method: paymentMethod,
        date: paymentDate,
        notes,
        receiptNo,
        shiftNo,
        periodId,
        planName: period && period.planName ? period.planName : (member.plan || ''),
        paymentType: input.paymentType === 'Balance Payment' ? 'Balance Payment' : (period && period.renewedFromPeriodId ? 'Membership Renewal' : (period ? 'New Membership' : 'General Payment')),
        startDate: period?.startDate || '',
        expiryDate: period?.expiryDate || '',
        createdAt: nowIso,
      };

      let updatedPeriod = null;
      if (period) {
        const periodAmount = Number.isFinite(Number(period.amount)) ? roundMoney(Number(period.amount)) : 0;
        const oldPeriodPaid = Number.isFinite(Number(period.amountPaid)) ? roundMoney(Number(period.amountPaid)) : 0;
        const newPeriodPaid = roundMoney(oldPeriodPaid + amount);
        const priorIds = Array.isArray(period.paymentIds) ? period.paymentIds : [];
        updatedPeriod = {
          ...period,
          amountPaid: newPeriodPaid,
          paymentStatus: computePaymentStatus(periodAmount, newPeriodPaid),
          paymentIds: [...priorIds, paymentRef.id],
          updatedAt: nowIso,
        };
      }

      const oldTotal = Number.isFinite(Number(member.totalFee)) ? roundMoney(Number(member.totalFee)) : 0;
      const oldPaid = Number.isFinite(Number(member.amountPaid)) ? roundMoney(Number(member.amountPaid)) : 0;
      const newPaid = roundMoney(oldPaid + amount);
      const newPending = roundMoney(Math.max(0, oldTotal - newPaid));
      const updatedMember = {
        ...member,
        amountPaid: newPaid,
        pendingBalance: newPending,
        updatedAt: nowIso,
      };

      if (payment) await queueMembershipCommunication(tx, { db, type: 'payment_confirmation', memberDocId, member: updatedMember, period: updatedPeriod ? { ...updatedPeriod, id: periodRef.id } : null, payment: { ...payment, id: paymentRef.id }, nowIso });

      tx.set(paymentRef, payment);
      if (updatedPeriod) tx.set(periodRef, updatedPeriod);
      tx.set(memberRef, updatedMember);
      const result = {
        ok: true,
        paymentId: paymentRef.id,
        receiptNo,
        payment,
        member: updatedMember,
        period: updatedPeriod,
      };
      tx.set(opRef, { scope: 'record-payment', result, createdAt: nowIso });
      return { ...result, idempotentReplay: false };
    });
  }

  /* ------------------------------------------------------------------------
     Convert lead → member atomically with a real plan, period and payment
     ------------------------------------------------------------------------ */
  async function convertLead(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw fail(400, 'INVALID_INPUT', 'Invalid request body.');
    }
    const leadId = requireDocId(input.leadId, 'leadId', 'Lead');
    const planId = requireDocId(input.planId, 'planId', 'Membership plan');
    const startDate = requireDate(input.startDate, 'Membership start date', 'startDate');
    const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
    const paymentMethod = normalizePaymentMethod(input.paymentMethod);
    const msForDefault = currentMs();
    const todayDefault = todayInIst(new Date(msForDefault));
    const paymentDate = optionalDate(input.paymentDate, 'Payment date', 'paymentDate') || todayDefault;
    const notesInput = cleanMultiline(input.notes, 300);

    let requestedPaid = null;
    if (input.amountPaid !== undefined && input.amountPaid !== null && input.amountPaid !== '') {
      requestedPaid = parseMoney(input.amountPaid, 'Amount paid', 'amountPaid');
    }

    const membersSnap = await db.collection('members').get();
    const memberId = nextMemberIdFromMembers(snapshotDocs(membersSnap));
    const opRef = operationRef(db, 'convert-lead', `${leadId}:${idempotencyKey}`);
    const leadRef = db.collection('leads').doc(leadId);
    const indexRef = db.collection('memberIdIndex').doc(memberId);
    const memberRef = db.collection('members').doc();
    const periodRef = db.collection('membershipPeriods').doc();
    const paymentDocRef = db.collection('payments').doc();

    return db.runTransaction(async (tx) => {
      const opSnap = await tx.get(opRef);
      if (opSnap && opSnap.exists) {
        return { ...(opSnap.data().result || {}), idempotentReplay: true };
      }
      const leadSnap = await tx.get(leadRef);
      if (!leadSnap || !leadSnap.exists) {
        throw fail(404, 'LEAD_NOT_FOUND', 'Lead not found.');
      }
      const plan = await readPlanForUpdate(tx, planId);
      const indexSnap = await tx.get(indexRef);
      if (indexSnap && indexSnap.exists) {
        throw fail(409, 'MEMBER_ID_CONFLICT', 'Could not assign a new Member ID. Please try the conversion again.');
      }
      const lead = leadSnap.data() || {};
      if (lead.status === 'Joined' || lead.convertedAt) {
        throw fail(409, 'ALREADY_CONVERTED', 'This lead has already been converted to a member.');
      }

      const amount = plan.price;
      const amountPaid = requestedPaid === null ? amount : requestedPaid;
      if (Math.round(amountPaid * 100) > Math.round(amount * 100)) {
        throw fail(400, 'PAID_EXCEEDS_TOTAL', 'Amount paid cannot be more than the plan price.', {
          fields: { amountPaid: 'Enter an amount up to the plan price.' },
        });
      }
      const expiryDate = calculateExpiryDate(startDate, plan.duration);
      if (!expiryDate) {
        throw fail(400, 'INVALID_DURATION', 'The selected plan has an invalid duration.', { fields: { planId: 'Plan duration is invalid.' } });
      }

      const ms = currentMs();
      const nowIso = new Date(ms).toISOString();
      const today = todayInIst(new Date(ms));
      const name = cleanSingleLine(lead.name, 80) || 'Member';
      const phone = cleanSingleLine(lead.phone, 24);
      const paymentId = amountPaid > 0 ? paymentDocRef.id : null;
      const receiptNo = amountPaid > 0 ? makeReceiptNo(ms) : null;
      const period = buildMembershipPeriod({
        memberDocId: memberRef.id,
        memberId,
        plan,
        startDate,
        expiryDate,
        amount,
        amountPaid,
        paymentIds: paymentId ? [paymentId] : [],
        createdAt: nowIso,
        today,
      });
      const payment = amountPaid > 0 ? {
        memberDocId: memberRef.id,
        memberId,
        memberName: name,
        amount: amountPaid,
        method: paymentMethod,
        date: paymentDate,
        notes: notesInput || `Lead conversion – ${plan.name}`,
        receiptNo,
        periodId: periodRef.id,
        planId: plan.id,
        planName: plan.name,
        startDate,
        expiryDate,
        paymentType: 'New Membership',
        createdAt: nowIso,
      } : null;
      const member = {
        memberId,
        name,
        phone,
        whatsapp: phone,
        whatsappNormalized: normalizePhone(phone),
        whatsappConsent: false,
        whatsappMarketingConsent: false,
        fatherName: '',
        emergency: '',
        gender: '',
        dob: '',
        joiningDate: startDate,
        address: '',
        plan: plan.name,
        planId: plan.id,
        startDate,
        expiryDate,
        totalFee: amount,
        amountPaid,
        pendingBalance: roundMoney(Math.max(0, amount - amountPaid)),
        notes: `Converted from lead${lead.source ? ` (${cleanSingleLine(lead.source, 40)})` : ''}`,
        currentPeriodId: periodRef.id,
        membershipStatus: period.membershipStatus,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const updatedLead = {
        ...lead,
        status: 'Joined',
        convertedAt: nowIso,
        updatedAt: nowIso,
        convertedMemberDocId: memberRef.id,
        convertedMemberId: memberId,
        membershipPeriodId: periodRef.id,
      };

      await queueMembershipCommunication(tx, { db, type: 'welcome', memberDocId: memberRef.id, member, period: { ...period, id: periodRef.id }, nowIso });
      if (payment) await queueMembershipCommunication(tx, { db, type: 'payment_confirmation', memberDocId: memberRef.id, member, period: { ...period, id: periodRef.id }, payment: { ...payment, id: paymentDocRef.id }, nowIso });

      tx.set(indexRef, { memberDocId: memberRef.id, memberId, createdAt: nowIso });
      tx.set(memberRef, member);
      tx.set(periodRef, period);
      if (payment) tx.set(paymentDocRef, payment);
      tx.set(leadRef, updatedLead);
      const result = {
        ok: true,
        leadId,
        memberDocId: memberRef.id,
        memberId,
        periodId: periodRef.id,
        paymentId,
        receiptNo,
        member,
        period,
        payment,
        lead: updatedLead,
      };
      tx.set(opRef, { scope: 'convert-lead', result, createdAt: nowIso });
      return { ...result, idempotentReplay: false };
    });
  }

  return { createMember, renewMembership, updateMemberId, recordPayment, convertLead, _internal: { db, currentMs } };
}

module.exports = {
  MembershipError,
  PAYMENT_METHODS,
  createMembershipService,
  nextMemberIdFromMembers,
  cleanSingleLine,
  cleanMultiline,
};
