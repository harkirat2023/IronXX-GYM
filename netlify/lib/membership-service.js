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
const { renderMessage, normalizePhone, resolveMode, formatPaymentStatusLabel } = require('./whatsapp');
const {
  toPaise,
  fromPaise,
  computePeriodFinance,
  computeMemberFinance,
  computePaymentStatusFromPaise,
  normalizeAdjustmentType,
  findOverlappingPeriods,
  isInactiveMember,
} = require('./finance');

const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{8,120}$/;
const DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MEMBER_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const PAYMENT_METHODS = Object.freeze(['Cash', 'UPI', 'Card', 'Bank Transfer']);
const communicationTransactionContext = new WeakMap();

function communicationJobId(key) { return crypto.createHash('sha256').update(String(key)).digest('hex'); }
function communicationScheduledAt(date, time, nowIso) {
  if (!isValidDateOnly(date)) return nowIso;
  const safeTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(time || '')) ? time : '10:00';
  const parsed = Date.parse(`${date}T${safeTime}:00+05:30`);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : nowIso;
}
async function queueMembershipCommunication(tx, { db, type, memberDocId, member, period, payment = null, previousPlanName = '', previousExpiryDate = '', nowIso, env = process.env }) {
  try {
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
    const defaultMode = env.NETLIFY_DEV === 'true' || env.NODE_ENV === 'development' ? 'mock' : 'manual';
    const mode = resolveMode({ mode: ['mock', 'manual', 'cloud'].includes(settings.mode) ? settings.mode : defaultMode }, env);
    const recipient = normalizePhone(member.whatsapp || member.phone);
    if (!recipient) return null;
    const todayIst = todayInIst(new Date(nowIso));
    const periodFee = period?.amount ?? member.totalFee ?? 0;
    const periodPaid = period?.amountPaid ?? member.amountPaid ?? 0;
    const periodPending = roundMoney(Math.max(0, Number(periodFee) - Number(periodPaid)));
    const paymentStatusRaw = period?.paymentStatus || (periodPending <= 0 ? 'Paid' : (Number(periodPaid) > 0 ? 'Partial' : 'Pending'));
    const paymentStatusLabel = formatPaymentStatusLabel(paymentStatusRaw, periodPending);
    const startDate = period?.startDate || member.startDate || '';
    const expiryDate = period?.expiryDate || member.expiryDate || '';
    const joiningDate = member.joiningDate || startDate;
    const planName = period?.planName || member.plan || '';
    const gymPhone = gym.whatsapp || gym.phone || '';
    const scheduled = Boolean(startDate && startDate > todayIst);
    const effectivePending = type === 'payment_confirmation' && !period
      ? roundMoney(Math.max(0, Number(member.pendingBalance ?? periodPending)))
      : periodPending;

    const params = type === 'welcome'
      ? [member.name || '', member.memberId || '', planName, joiningDate, expiryDate, String(periodFee), String(periodPaid), String(periodPending)]
      : type === 'payment_confirmation'
        ? [member.name || '', member.memberId || '', `${startDate} to ${expiryDate}`, String(payment?.amount ?? 0), payment?.method || '', payment?.date || '', payment?.receiptNo || '', String(effectivePending), paymentStatusLabel]
        : type === 'renewal_confirmation'
          ? [previousPlanName || member.plan || '', previousExpiryDate || member.expiryDate || '', planName, startDate, expiryDate, String(periodFee), String(periodPaid), String(periodPending)]
          : [member.name || '', member.memberId || '', planName, startDate, expiryDate, String(period?.duration || ''), String(periodFee), String(periodPaid), String(periodPending), payment?.receiptNo || '', payment?.date || '', payment?.method || ''];

    const message = renderMessage(type, {
      name: member.name,
      memberId: member.memberId,
      planName,
      currentPlanName: previousPlanName || member.plan || '',
      currentExpiryDate: previousExpiryDate || member.expiryDate || '',
      joiningDate,
      startDate,
      expiryDate,
      duration: period?.duration || '',
      fee: periodFee,
      amount: payment?.amount ?? 0,
      amountPaid: periodPaid,
      pendingBalance: effectivePending,
      paymentStatus: paymentStatusLabel,
      receiptNo: payment?.receiptNo || '',
      paymentDate: payment?.date || '',
      paymentMethod: payment?.method || '',
      gymPhone,
      scheduled,
    });
    const job = {
      jobId: id,
      memberDocId,
      memberId: member.memberId || '',
      memberName: member.name || '',
      membershipPeriodId: period?.id || null,
      paymentId: payment?.id || null,
      type,
      purpose: 'utility',
      recipient,
      template: type,
      parameters: params,
      message,
      providerMode: mode,
      status: 'Queued',
      deliveryConfirmed: false,
      idempotencyKey: key,
      attemptCount: 0,
      nextRetryAt: null,
      providerMessageId: null,
      sanitizedError: null,
      errorDetail: null,
      metaErrorCode: null,
      scheduledAt: type === 'welcome' && scheduled ? communicationScheduledAt(startDate, settings.sendingTime, nowIso) : nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    // The parent membership operation is idempotent and creates a unique period
    // ID. Avoid a read here so a second queued communication in the same
    // Firestore transaction never performs a read after its first queued write.
    tx.set(jobRef, job);
    return id;
  } catch (err) {
    console.warn(`communication queue skipped code=${String(err?.code || 'FORMAT_ERROR').slice(0, 60)}`);
    return null;
  }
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

function createMembershipService({ db, now = () => Date.now(), randomHex = (n) => crypto.randomBytes(n).toString('hex'), env = process.env } = {}) {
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
    const phoneInput = cleanSingleLine(input.phone, 24);
    const normalizedPhone = normalizePhone(phoneInput);
    if (!normalizedPhone) {
      throw fail(400, 'INVALID_PHONE', 'Enter a valid Indian mobile number.', { fields: { phone: 'Enter a valid 10-digit Indian mobile number, optionally prefixed by +91.' } });
    }
    const phone = `+${normalizedPhone}`;
    const fatherName = cleanSingleLine(input.fatherName, 80);
    const emergency = cleanSingleLine(input.emergency, 24);
    const whatsapp = cleanSingleLine(input.whatsapp || input.phone, 24);
    const whatsappConsent = input.whatsappConsent === true;
    const whatsappMarketingConsent = input.whatsappMarketingConsent === true;
    const whatsappConsentSource = whatsappConsent ? (cleanSingleLine(input.whatsappConsentSource, 64) || 'owner_add_member') : null;
    const whatsappConsentAt = whatsappConsent ? (input.whatsappConsentAt || new Date(currentMs()).toISOString()) : null;
    const whatsappMarketingConsentSource = whatsappMarketingConsent ? (cleanSingleLine(input.whatsappMarketingConsentSource, 64) || 'owner_add_member') : null;
    const whatsappMarketingConsentAt = whatsappMarketingConsent ? (input.whatsappMarketingConsentAt || new Date(currentMs()).toISOString()) : null;
    const gender = cleanSingleLine(input.gender, 20);
    if (gender && !['Male', 'Female', 'Other'].includes(gender)) {
      throw fail(400, 'INVALID_GENDER', 'Select a valid gender.', { fields: { gender: 'Choose Male, Female or Other.' } });
    }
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

    let expectedPlanPrice = null;
    if (input.totalFee !== undefined && input.totalFee !== null && input.totalFee !== '') {
      expectedPlanPrice = parseMoney(input.totalFee, 'Plan fee', 'totalFee');
    }
    let amountPaidInput = 0;
    if (input.amountPaid !== undefined && input.amountPaid !== null && input.amountPaid !== '') {
      amountPaidInput = parseMoney(input.amountPaid, 'Amount paid', 'amountPaid');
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
      const legacySnap = await tx.get(db.collection('members').where('memberId', '==', memberId).limit(1));
      if (snapshotDocs(legacySnap).length > 0) {
        throw fail(409, 'MEMBER_ID_EXISTS', `A member with Member ID ${memberId} already exists. Please use a different Member ID.`, {
          fields: { memberId: 'This Member ID is already in use.' },
        });
      }
      const plan = await readPlanForUpdate(tx, planId);

      const totalFee = plan.price;
      if (expectedPlanPrice !== null && Math.round(expectedPlanPrice * 100) !== Math.round(totalFee * 100)) {
        throw fail(409, 'PLAN_PRICE_CHANGED', 'This membership plan price changed. Review the current plan price and confirm again.', {
          details: { currentPrice: totalFee, planId: plan.id, planName: plan.name },
        });
      }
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

      await queueMembershipCommunication(tx, { db, type: 'welcome', memberDocId: memberRef.id, member, period: { ...period, id: periodRef.id }, nowIso, env });
      if (payment) await queueMembershipCommunication(tx, { db, type: 'payment_confirmation', memberDocId: memberRef.id, member, period: { ...period, id: periodRef.id }, payment: { ...payment, id: paymentDocRef.id }, nowIso, env });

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

    return db.runTransaction(async (tx) => {
      // Every read happens before the first write, as required by Firestore.
      const opSnap = await tx.get(opRef);
      if (opSnap && opSnap.exists) {
        return { ...(opSnap.data().result || {}), idempotentReplay: true };
      }
      const memberSnap = await tx.get(memberRef);
      if (!memberSnap || !memberSnap.exists) {
        throw fail(404, 'MEMBER_NOT_FOUND', 'Member not found.');
      }
      const existingPeriods = await tx.get(db.collection('membershipPeriods').where('memberDocId', '==', memberDocId));
      const existingPayments = await tx.get(db.collection('payments').where('memberDocId', '==', memberDocId));
      const existingAdjustments = await tx.get(db.collection('membershipAdjustments').where('memberDocId', '==', memberDocId));
      const plan = await readPlanForUpdate(tx, planId);

      const member = memberSnap.data() || {};
      const allPriorPeriods = snapshotDocs(existingPeriods).map((d) => ({ id: d.id, ...(d.data() || {}) }));
      const priorPayments = snapshotDocs(existingPayments).map((d) => ({ id: d.id, ...(d.data() || {}) }));
      const priorAdjustments = snapshotDocs(existingAdjustments).map((d) => ({ id: d.id, ...(d.data() || {}) }));
      const memberPeriods = allPriorPeriods
        .filter((period) => period.lifecycleStatus !== 'Cancelled')
        .sort((a, b) => String(b.expiryDate || '').localeCompare(String(a.expiryDate || ''))
          || comparePeriodsDesc(a, b));
      const latestExisting = memberPeriods[0] || null;

      const ms = currentMs();
      const nowIso = new Date(ms).toISOString();
      const today = todayInIst(new Date(ms));
      const existingExpiry = isValidDateOnly(member.expiryDate) ? member.expiryDate : '';
      const activePeriod = memberPeriods.find((period) => isValidDateOnly(period.startDate)
        && isValidDateOnly(period.expiryDate) && period.startDate <= today && period.expiryDate >= today);
      const candidateExpiries = isExplicitlyInactive(member) ? [] : [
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
          details: {
            minStartDate,
            currentExpiryDate: activePeriod?.expiryDate || latestExisting?.expiryDate || (isExplicitlyInactive(member) ? '' : existingExpiry),
            latestScheduledExpiry: latestExisting?.expiryDate || null,
          },
        });
      }

      const expiryDate = calculateExpiryDate(startDate, plan.duration);
      if (!expiryDate) {
        throw fail(400, 'INVALID_DURATION', 'The selected plan has an invalid duration.', { fields: { planId: 'Plan duration is invalid.' } });
      }
      const overlapping = findOverlappingPeriods(memberPeriods, { startDate, expiryDate });
      if (overlapping.length > 0) {
        throw fail(400, 'RENEWAL_OVERLAP', 'The selected renewal dates overlap an existing membership period. Choose a non-overlapping start date.', {
          fields: { startDate: `Choose ${formatDisplayDate(minStartDate)} or later.` },
          details: { minStartDate, overlaps: overlapping.map((period) => ({ id: period.id, startDate: period.startDate, expiryDate: period.expiryDate })) },
        });
      }

      const amount = plan.price;
      const amountPaid = requestedPaid === null ? amount : requestedPaid;
      if (toPaise(amountPaid) > toPaise(amount)) {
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

      // The first renewal of a legacy member (no period history yet) preserves
      // the original agreed totals as a non-destructive baseline snapshot.
      let legacyBaseline = member.legacyBaseline && typeof member.legacyBaseline === 'object' ? member.legacyBaseline : null;
      if (memberPeriods.length === 0) {
        const oldTotal = Number.isFinite(Number(member.totalFee)) ? roundMoney(Number(member.totalFee)) : 0;
        const oldPaid = Number.isFinite(Number(member.amountPaid)) ? roundMoney(Number(member.amountPaid)) : 0;
        legacyBaseline = { totalFee: oldTotal, amountPaid: oldPaid };
      }
      const memberBase = legacyBaseline ? { ...member, legacyBaseline } : { ...member };

      let updatedMember = {
        ...memberBase,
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
        updatedMember.inactive = false;
        updatedMember.archivedAt = null;
        updatedMember.status = period.membershipStatus;
        updatedMember.membershipStatus = period.membershipStatus;
      } else if (activePeriod) {
        updatedMember.currentPeriodId = activePeriod.id;
      }

      const candidatePeriods = [...allPriorPeriods, { ...period, id: periodRef.id }];
      const candidatePayments = [...priorPayments, ...(payment ? [{ ...payment, id: paymentDocRef.id }] : [])];
      const memberFinance = computeMemberFinance(
        { id: memberDocId, ...updatedMember },
        candidatePeriods,
        candidatePayments,
        priorAdjustments,
        { today },
      );
      updatedMember.totalFee = memberFinance.totalFee;
      updatedMember.amountPaid = memberFinance.amountPaid;
      updatedMember.pendingBalance = memberFinance.pendingBalance;
      updatedMember.status = memberFinance.membershipStatus;
      updatedMember.membershipStatus = memberFinance.membershipStatus;

      await queueMembershipCommunication(tx, {
        db,
        type: 'renewal_confirmation',
        memberDocId,
        member: updatedMember,
        period: { ...period, id: periodRef.id },
        payment: payment ? { ...payment, id: paymentDocRef.id } : null,
        previousPlanName: activePeriod?.planName || latestExisting?.planName || member.plan || '',
        previousExpiryDate: activePeriod?.expiryDate || latestExisting?.expiryDate || existingExpiry || '',
        nowIso,
        env,
      });
      if (payment) await queueMembershipCommunication(tx, { db, type: 'payment_confirmation', memberDocId, member: updatedMember, period: { ...period, id: periodRef.id }, payment: { ...payment, id: paymentDocRef.id }, nowIso, env });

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

    // Fast pre-check for legacy rows without an index entry. The transactional
    // check below remains the race-safe uniqueness guard.
    const legacyMatches = await db.collection('members').where('memberId', '==', memberId).get();
    if (snapshotDocs(legacyMatches).some((doc) => doc.id !== memberDocId)) {
      throw fail(409, 'MEMBER_ID_EXISTS', `Member ID ${memberId} is already in use.`);
    }

    return db.runTransaction(async (tx) => {
      // All transaction reads happen before the first write.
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
      const duplicateLegacy = await tx.get(db.collection('members').where('memberId', '==', memberId));
      if (snapshotDocs(duplicateLegacy).some((doc) => doc.id !== memberDocId)) {
        throw fail(409, 'MEMBER_ID_EXISTS', `Member ID ${memberId} is already in use.`);
      }
      const oldIndexRef = oldMemberId && MEMBER_ID_RE.test(oldMemberId) ? db.collection('memberIdIndex').doc(oldMemberId) : null;
      const oldIndexSnap = oldIndexRef ? await tx.get(oldIndexRef) : null;

      const nowIso = new Date(currentMs()).toISOString();
      const updatedMember = { ...member, memberId, updatedAt: nowIso };
      tx.set(memberRef, updatedMember);
      tx.set(newIndexRef, { memberDocId, memberId, createdAt: nowIso });
      if (oldIndexRef && oldIndexSnap?.exists && oldIndexSnap.data()?.memberDocId === memberDocId) {
        tx.delete(oldIndexRef);
      }
      const result = { ok: true, memberDocId, previousMemberId: oldMemberId, memberId, member: updatedMember };
      tx.set(opRef, { scope: 'update-member-id', result, createdAt: nowIso });
      return { ...result, idempotentReplay: false };
    });
  }

  /* ------------------------------------------------------------------------
     Manual payment: atomic payment + canonical member/period allocation
     ------------------------------------------------------------------------ */
  async function recordPayment(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw fail(400, 'INVALID_INPUT', 'Invalid request body.');
    }
    const memberDocId = requireDocId(input.memberDocId, 'memberDocId', 'Member');
    if (
      input.verified === false
      || String(input.status || '').toLowerCase() === 'verification pending'
      || String(input.paymentStatus || '').toLowerCase() === 'verification pending'
      || String(input.paymentReport?.status || '').toLowerCase() === 'verification pending'
    ) {
      throw fail(409, 'UNVERIFIED_PAYMENT', 'Unverified payment claims cannot be recorded as confirmed payments.');
    }
    const amount = parseMoney(input.amount, 'Payment amount', 'amount', { min: 0.01 });
    const requestedPeriodId = input.periodId ? requireDocId(input.periodId, 'periodId', 'Membership period') : '';
    const legacyBaselinePayment = input.legacyBaseline === true;
    if (legacyBaselinePayment && requestedPeriodId) {
      throw fail(400, 'INVALID_INPUT', 'Choose either a membership period or the legacy balance, not both.', {
        fields: { periodId: 'Select the legacy balance without a period ID.' },
      });
    }
    const paymentMethod = normalizePaymentMethod(input.method);
    const msForDefault = currentMs();
    const todayDefault = todayInIst(new Date(msForDefault));
    const paymentDate = optionalDate(input.date, 'Payment date', 'date') || todayDefault;
    const notes = cleanMultiline(input.notes, 300);
    const shiftNo = cleanSingleLine(input.shiftNo, 40);
    const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
    const opRef = operationRef(db, 'record-payment', `${memberDocId}:${idempotencyKey}`);
    const memberRef = db.collection('members').doc(memberDocId);

    return db.runTransaction(async (tx) => {
      // All transaction reads happen before the first write.
      const opSnap = await tx.get(opRef);
      if (opSnap && opSnap.exists) {
        return { ...(opSnap.data().result || {}), idempotentReplay: true };
      }
      const memberSnap = await tx.get(memberRef);
      if (!memberSnap || !memberSnap.exists) {
        throw fail(404, 'MEMBER_NOT_FOUND', 'Member not found.');
      }
      const member = memberSnap.data() || {};
      const periodsSnap = await tx.get(db.collection('membershipPeriods').where('memberDocId', '==', memberDocId));
      const paymentsSnap = await tx.get(db.collection('payments').where('memberDocId', '==', memberDocId));
      const adjustmentsSnap = await tx.get(db.collection('membershipAdjustments').where('memberDocId', '==', memberDocId));
      const allPeriods = snapshotDocs(periodsSnap)
        .map((doc) => ({ id: doc.id, ...(doc.data() || {}) }))
        .filter((period) => period.lifecycleStatus !== 'Cancelled');
      const allPayments = snapshotDocs(paymentsSnap).map((doc) => ({ id: doc.id, ...(doc.data() || {}) }));
      const allAdjustments = snapshotDocs(adjustmentsSnap).map((doc) => ({ id: doc.id, ...(doc.data() || {}) }));
      const ms = currentMs();
      const nowIso = new Date(ms).toISOString();
      const today = todayInIst(new Date(ms));

      let selectedPeriod = null;
      if (legacyBaselinePayment) {
        selectedPeriod = null;
      } else if (requestedPeriodId) {
        selectedPeriod = allPeriods.find((period) => period.id === requestedPeriodId) || null;
        if (!selectedPeriod) throw fail(404, 'PERIOD_NOT_FOUND', 'The selected membership period was not found for this member.');
      }
      if (allPeriods.length > 0 && !selectedPeriod && !legacyBaselinePayment) {
        throw fail(400, 'PERIOD_REQUIRED', 'Select the exact membership period this payment applies to.', {
          fields: { periodId: 'Choose an outstanding membership period.' },
        });
      }
      const periodRef = selectedPeriod ? db.collection('membershipPeriods').doc(selectedPeriod.id) : null;
      const periodId = selectedPeriod ? selectedPeriod.id : null;
      const periodFinance = selectedPeriod
        ? computePeriodFinance(selectedPeriod, { payments: allPayments, adjustments: allAdjustments })
        : null;
      const priorMemberFinance = computeMemberFinance({ ...member, id: memberDocId }, allPeriods, allPayments, allAdjustments, { today });
      let duePaise = periodFinance ? periodFinance.duePaise : priorMemberFinance.duePaise;
      if (legacyBaselinePayment && allPeriods.length > 0) {
        // The preserved legacy baseline is the part of the member outstanding
        // balance that is not attached to any membership period.
        const periodDuePaise = allPeriods.reduce((sum, period) => {
          if (period.lifecycleStatus === 'Cancelled') return sum;
          return sum + computePeriodFinance(period, { payments: allPayments, adjustments: allAdjustments }).duePaise;
        }, 0);
        duePaise = Math.max(0, priorMemberFinance.duePaise - periodDuePaise);
      } else if (legacyBaselinePayment) {
        duePaise = priorMemberFinance.duePaise;
      }
      const dueForAllocation = fromPaise(duePaise);
      if (toPaise(amount) > duePaise) {
        throw fail(400, 'PAYMENT_EXCEEDS_BALANCE', `Payment amount cannot exceed the outstanding balance of ${dueForAllocation.toFixed(2)} for the selected ${legacyBaselinePayment ? 'legacy balance' : 'membership period'}.`, {
          fields: { amount: 'Reduce the amount or choose another membership period.' },
          details: { balance: dueForAllocation, periodId },
        });
      }

      const paymentRef = db.collection('payments').doc();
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
        planName: selectedPeriod && selectedPeriod.planName ? selectedPeriod.planName : (member.plan || ''),
        paymentType: legacyBaselinePayment
          ? 'Legacy Balance Payment'
          : (input.paymentType === 'Balance Payment'
            ? 'Balance Payment'
            : (selectedPeriod && selectedPeriod.renewedFromPeriodId
              ? 'Membership Renewal'
              : (selectedPeriod ? 'New Membership' : 'General Payment'))),
        startDate: selectedPeriod?.startDate || '',
        expiryDate: selectedPeriod?.expiryDate || '',
        createdAt: nowIso,
      };
      const paymentForFinance = { ...payment, id: paymentRef.id };
      const candidatePayments = [...allPayments, paymentForFinance];

      let updatedPeriod = null;
      let candidatePeriods = allPeriods;
      if (selectedPeriod && periodRef) {
        const priorIds = Array.isArray(selectedPeriod.paymentIds) ? selectedPeriod.paymentIds : [];
        const nextPaymentIds = [...priorIds, paymentRef.id];
        const nextFinance = computePeriodFinance(
          { ...selectedPeriod, id: periodId, paymentIds: nextPaymentIds },
          { payments: candidatePayments, adjustments: allAdjustments },
        );
        updatedPeriod = {
          ...selectedPeriod,
          amountPaid: fromPaise(nextFinance.receivedPaise),
          paymentStatus: nextFinance.paymentStatusRaw,
          paymentIds: nextPaymentIds,
          updatedAt: nowIso,
        };
        delete updatedPeriod.id;
        const exists = allPeriods.some((period) => period.id === periodId);
        candidatePeriods = exists
          ? allPeriods.map((period) => (period.id === periodId ? { ...period, ...updatedPeriod } : period))
          : [...allPeriods, { id: periodId, ...updatedPeriod }];
      }

      // Legacy/unlinked payments adjust the preserved member baseline. Members
      // with no periods keep updating the stored totals directly. After the
      // first renewal, the immutable legacyBaseline snapshot carries the
      // preserved original fee/paid and only its paid amount is incremented.
      let financeMember = { ...member, id: memberDocId };
      let nextLegacyBaseline = member.legacyBaseline && typeof member.legacyBaseline === 'object'
        ? { ...member.legacyBaseline }
        : null;
      if (!selectedPeriod && allPeriods.length === 0) {
        financeMember = {
          ...financeMember,
          totalFee: priorMemberFinance.totalFee,
          amountPaid: fromPaise(priorMemberFinance.receivedPaise + toPaise(amount)),
        };
      } else if (legacyBaselinePayment && nextLegacyBaseline) {
        const priorPaid = Number(nextLegacyBaseline.amountPaid) || 0;
        nextLegacyBaseline = {
          ...nextLegacyBaseline,
          amountPaid: fromPaise(toPaise(priorPaid) + toPaise(amount)),
        };
        financeMember = { ...financeMember, legacyBaseline: nextLegacyBaseline };
      }
      const memberFinance = computeMemberFinance(financeMember, candidatePeriods, candidatePayments, allAdjustments, { today });
      const updatedMember = {
        ...member,
        ...(nextLegacyBaseline ? { legacyBaseline: nextLegacyBaseline } : {}),
        totalFee: memberFinance.totalFee,
        amountPaid: memberFinance.amountPaid,
        pendingBalance: memberFinance.pendingBalance,
        updatedAt: nowIso,
      };

      await queueMembershipCommunication(tx, {
        db,
        type: 'payment_confirmation',
        memberDocId,
        member: updatedMember,
        period: updatedPeriod && periodRef ? { ...updatedPeriod, id: periodId } : null,
        payment: paymentForFinance,
        nowIso,
        env,
      });

      tx.set(paymentRef, payment);
      if (updatedPeriod && periodRef) tx.set(periodRef, updatedPeriod);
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
     Audited Discount / Waiver against one exact unpaid membership period
     ------------------------------------------------------------------------ */
  async function applyAdjustment(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw fail(400, 'INVALID_INPUT', 'Invalid request body.');
    }
    const memberDocId = requireDocId(input.memberDocId, 'memberDocId', 'Member');
    const periodId = requireDocId(input.periodId, 'periodId', 'Membership period');
    const type = normalizeAdjustmentType(input.type);
    if (!type) {
      throw fail(400, 'INVALID_ADJUSTMENT_TYPE', 'Adjustment type must be Discount or Waiver.', {
        fields: { type: 'Choose Discount or Waiver.' },
      });
    }
    const amount = parseMoney(input.amount, 'Adjustment amount', 'amount', { min: 0.01 });
    const reason = cleanMultiline(input.reason != null ? input.reason : input.notes, 300);
    if (!reason) {
      throw fail(400, 'INVALID_REASON', 'A reason is required for every discount or waiver.', {
        fields: { reason: 'Enter a reason for this adjustment.' },
      });
    }
    const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
    const createdByUid = typeof input.createdByUid === 'string' && input.createdByUid.trim()
      ? input.createdByUid.trim().slice(0, 128)
      : null;
    const opRef = operationRef(db, 'record-adjustment', `${memberDocId}:${idempotencyKey}`);
    const memberRef = db.collection('members').doc(memberDocId);
    const periodRef = db.collection('membershipPeriods').doc(periodId);
    const adjustmentRef = db.collection('membershipAdjustments').doc();

    return db.runTransaction(async (tx) => {
      // All transaction reads happen before the first write.
      const opSnap = await tx.get(opRef);
      if (opSnap && opSnap.exists) {
        return { ...(opSnap.data().result || {}), idempotentReplay: true };
      }
      const memberSnap = await tx.get(memberRef);
      if (!memberSnap || !memberSnap.exists) throw fail(404, 'MEMBER_NOT_FOUND', 'Member not found.');
      const member = memberSnap.data() || {};
      const periodSnap = await tx.get(periodRef);
      if (!periodSnap || !periodSnap.exists || (periodSnap.data() || {}).memberDocId !== memberDocId) {
        throw fail(404, 'PERIOD_NOT_FOUND', 'The selected membership period was not found for this member.');
      }
      const period = { id: periodId, ...(periodSnap.data() || {}) };
      if (period.lifecycleStatus === 'Cancelled') {
        throw fail(400, 'PERIOD_CANCELLED', 'Adjustments cannot be applied to a cancelled membership period.');
      }
      const periodsSnap = await tx.get(db.collection('membershipPeriods').where('memberDocId', '==', memberDocId));
      const paymentsSnap = await tx.get(db.collection('payments').where('memberDocId', '==', memberDocId));
      const adjustmentsSnap = await tx.get(db.collection('membershipAdjustments').where('memberDocId', '==', memberDocId));
      const allPeriods = snapshotDocs(periodsSnap)
        .map((doc) => ({ id: doc.id, ...(doc.data() || {}) }))
        .filter((p) => p.lifecycleStatus !== 'Cancelled');
      const allPayments = snapshotDocs(paymentsSnap).map((doc) => ({ id: doc.id, ...(doc.data() || {}) }));
      const allAdjustments = snapshotDocs(adjustmentsSnap).map((doc) => ({ id: doc.id, ...(doc.data() || {}) }));
      const ms = currentMs();
      const nowIso = new Date(ms).toISOString();
      const today = todayInIst(new Date(ms));
      const currentFinance = computePeriodFinance(period, { payments: allPayments, adjustments: allAdjustments });
      if (currentFinance.duePaise <= 0) {
        throw fail(400, 'PERIOD_SETTLED', 'This membership period has no outstanding balance to adjust.');
      }
      if (toPaise(amount) > currentFinance.duePaise) {
        throw fail(400, 'ADJUSTMENT_EXCEEDS_BALANCE', `Adjustment cannot exceed the outstanding balance of ${currentFinance.due.toFixed(2)}.`, {
          fields: { amount: `Enter an amount up to ${currentFinance.due.toFixed(2)}.` },
          details: { balance: currentFinance.due, periodId },
        });
      }
      const adjustment = {
        memberDocId,
        memberId: typeof member.memberId === 'string' ? member.memberId : '',
        memberName: member.name || '',
        periodId,
        planName: period.planName || '',
        type,
        amount,
        reason,
        lifecycleStatus: 'Active',
        createdAt: nowIso,
        createdByUid,
      };
      const adjustmentForFinance = { ...adjustment, id: adjustmentRef.id };
      const candidateAdjustments = [...allAdjustments, adjustmentForFinance];
      const nextFinance = computePeriodFinance(period, { payments: allPayments, adjustments: candidateAdjustments });
      const updatedPeriod = {
        ...period,
        amountPaid: fromPaise(nextFinance.receivedPaise),
        paymentStatus: nextFinance.paymentStatusRaw,
        updatedAt: nowIso,
      };
      delete updatedPeriod.id;
      const candidatePeriods = allPeriods.some((p) => p.id === periodId)
        ? allPeriods.map((p) => (p.id === periodId ? { ...p, ...updatedPeriod } : p))
        : [...allPeriods, { id: periodId, ...updatedPeriod }];
      const memberFinance = computeMemberFinance({ ...member, id: memberDocId }, candidatePeriods, allPayments, candidateAdjustments, { today });
      const updatedMember = {
        ...member,
        totalFee: memberFinance.totalFee,
        amountPaid: memberFinance.amountPaid,
        pendingBalance: memberFinance.pendingBalance,
        updatedAt: nowIso,
      };

      tx.set(adjustmentRef, adjustment);
      tx.set(periodRef, updatedPeriod);
      tx.set(memberRef, updatedMember);
      const result = {
        ok: true,
        adjustmentId: adjustmentRef.id,
        adjustment,
        member: updatedMember,
        period: updatedPeriod,
        periodFinance: {
          fee: nextFinance.fee,
          discount: nextFinance.discount,
          waiver: nextFinance.waiver,
          netFee: nextFinance.netFee,
          received: nextFinance.received,
          due: nextFinance.due,
          paymentStatus: nextFinance.paymentStatus,
          paymentStatusRaw: nextFinance.paymentStatusRaw,
          isSettled: nextFinance.isSettled,
          isWaiverSettlement: nextFinance.isWaiverSettlement,
          receiptNumber: nextFinance.receiptNumber,
        },
      };
      tx.set(opRef, { scope: 'record-adjustment', result, createdAt: nowIso });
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

      await queueMembershipCommunication(tx, { db, type: 'welcome', memberDocId: memberRef.id, member, period: { ...period, id: periodRef.id }, nowIso, env });
      if (payment) await queueMembershipCommunication(tx, { db, type: 'payment_confirmation', memberDocId: memberRef.id, member, period: { ...period, id: periodRef.id }, payment: { ...payment, id: paymentDocRef.id }, nowIso, env });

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

  return { createMember, renewMembership, updateMemberId, recordPayment, applyAdjustment, convertLead, _internal: { db, currentMs } };
}

module.exports = {
  MembershipError,
  PAYMENT_METHODS,
  createMembershipService,
  nextMemberIdFromMembers,
  cleanSingleLine,
  cleanMultiline,
};
