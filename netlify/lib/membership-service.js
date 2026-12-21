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

const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{8,120}$/;
const DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MEMBER_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const PAYMENT_METHODS = Object.freeze(['Cash', 'UPI', 'Card', 'Bank Transfer']);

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

function optionalHttpUrl(value, label, field) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  if (raw.length > 1500) {
    throw fail(400, 'INVALID_URL', `${label} is too long.`, { fields: { [field]: `${label} is too long.` } });
  }
  try {
    const url = new URL(raw);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) throw new Error('bad');
    return url.href;
  } catch (_) {
    throw fail(400, 'INVALID_URL', `${label} must be a valid http(s) URL.`, { fields: { [field]: `Enter a valid ${label.toLowerCase()}.` } });
  }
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
    const gender = cleanSingleLine(input.gender || 'Other', 20) || 'Other';
    const dob = optionalDate(input.dob, 'Date of birth', 'dob');
    const dateToday = todayInIst(new Date(currentMs()));
    const joiningDate = optionalDate(input.joiningDate, 'Joining date', 'joiningDate') || dateToday;
    const address = cleanMultiline(input.address, 300);
    const notes = cleanMultiline(input.notes, 1000);
    const photoURL = optionalHttpUrl(input.photoURL, 'Photo URL', 'photoURL');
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
        photoURL,
        currentPeriodId: periodRef.id,
        membershipStatus: period.membershipStatus,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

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

    let requestedPaid = null; // null = default to full plan price
    if (input.amountPaid !== undefined && input.amountPaid !== null && input.amountPaid !== '') {
      requestedPaid = parseMoney(input.amountPaid, 'Amount paid', 'amountPaid');
    }

    const opRef = operationRef(db, 'renew-membership', `${memberDocId}:${idempotencyKey}`);
    const memberRef = db.collection('members').doc(memberDocId);
    const periodRef = db.collection('membershipPeriods').doc();
    const paymentDocRef = db.collection('payments').doc();

    const existingPeriods = await db.collection('membershipPeriods').where('memberDocId', '==', memberDocId).get();
    const latestExisting = snapshotDocs(existingPeriods)
      .map((d) => ({ id: d.id, ...(d.data() || {}) }))
      .sort(comparePeriodsDesc)[0] || null;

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
      const membershipIsActive = Boolean(existingExpiry) && existingExpiry >= today && !isExplicitlyInactive(member);
      if (membershipIsActive && startDate <= existingExpiry) {
        const minStartDate = addDaysIso(existingExpiry, 1);
        const message = `This membership is valid through ${formatDisplayDate(existingExpiry)}. Choose a renewal start date on or after ${formatDisplayDate(minStartDate)}.`;
        throw fail(400, 'RENEWAL_START_BEFORE_EXPIRY', message, {
          fields: { startDate: `Choose ${formatDisplayDate(minStartDate)} or later.` },
          details: { minStartDate, currentExpiryDate: existingExpiry },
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
      const previousPeriodId = (typeof member.currentPeriodId === 'string' && member.currentPeriodId)
        ? member.currentPeriodId
        : (latestExisting ? latestExisting.id : null);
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
      const payment = amountPaid > 0 ? {
        memberDocId,
        memberId: typeof member.memberId === 'string' ? member.memberId : '',
        memberName: member.name || '',
        amount: amountPaid,
        method: paymentMethod,
        date: paymentDate,
        notes: notes || `Membership renewal – ${plan.name}`,
        receiptNo,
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
        planId: plan.id,
        plan: plan.name,
        startDate,
        expiryDate,
        totalFee: newTotal,
        amountPaid: newPaid,
        pendingBalance: newPending,
        currentPeriodId: periodRef.id,
        // Renewal reactivates a previously inactive member record.
        inactive: false,
        active: true,
        status: period.membershipStatus,
        membershipStatus: period.membershipStatus,
        lastRenewalAt: nowIso,
        updatedAt: nowIso,
      };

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
     Manual payment: atomic payment + member totals + current period status
     ------------------------------------------------------------------------ */
  async function recordPayment(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw fail(400, 'INVALID_INPUT', 'Invalid request body.');
    }
    const memberDocId = requireDocId(input.memberDocId, 'memberDocId', 'Member');
    const amount = parseMoney(input.amount, 'Payment amount', 'amount', { min: 0.01 });
    const paymentMethod = normalizePaymentMethod(input.method);
    const msForDefault = currentMs();
    const todayDefault = todayInIst(new Date(msForDefault));
    const paymentDate = optionalDate(input.date, 'Payment date', 'date') || todayDefault;
    const notes = cleanMultiline(input.notes, 300);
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
      if (typeof member.currentPeriodId === 'string' && DOC_ID_RE.test(member.currentPeriodId)) {
        periodRef = db.collection('membershipPeriods').doc(member.currentPeriodId);
        periodSnap = await tx.get(periodRef);
      }
      const period = periodSnap && periodSnap.exists && (periodSnap.data() || {}).memberDocId === memberDocId
        ? periodSnap.data()
        : null;
      const periodId = period ? periodRef.id : null;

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
        periodId,
        planName: period && period.planName ? period.planName : (member.plan || ''),
        paymentType: 'General Payment',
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
        fatherName: '',
        phone,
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
        photoURL: '',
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

  return { createMember, renewMembership, recordPayment, convertLead, _internal: { db, currentMs } };
}

module.exports = {
  MembershipError,
  PAYMENT_METHODS,
  createMembershipService,
  nextMemberIdFromMembers,
  cleanSingleLine,
  cleanMultiline,
};
