'use strict';

/**
 * IRONX membership calendar + lifecycle helpers (pure functions, no Firebase).
 *
 * Conventions:
 * - Operational timezone is Asia/Kolkata (IST). "Today" is the IST calendar date.
 * - Membership dates are date-only strings in YYYY-MM-DD format.
 * - A membership period is inclusive: startDate through expiryDate are both valid.
 * - expiryDate = startDate + (durationDays - 1) calendar days.
 */

const IST_TZ = 'Asia/Kolkata';
const EXPIRING_SOON_DAYS = 7;
const MIN_PLAN_DAYS = 1;
const MAX_PLAN_DAYS = 3650;
const MAX_AMOUNT = 10000000;
const MEMBERSHIP_STATUSES = Object.freeze(['Active', 'Expiring Soon', 'Expired', 'Inactive']);
const PAYMENT_STATUSES = Object.freeze(['Paid', 'Partial', 'Pending']);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function parseDateOnly(value) {
  if (typeof value !== 'string') return null;
  const m = DATE_RE.exec(value);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1900 || y > 2200 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const utc = Date.UTC(y, mo - 1, d);
  const dt = new Date(utc);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return { y, mo, d, utc };
}

function isValidDateOnly(value) {
  return parseDateOnly(value) !== null;
}

function formatIsoFromUtc(utcMs) {
  const dt = new Date(utcMs);
  if (Number.isNaN(dt.getTime())) return '';
  const y = dt.getUTCFullYear();
  if (y < 1900 || y > 2200) return '';
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${String(y).padStart(4, '0')}-${mo}-${d}`;
}

/** Pure UTC calendar arithmetic on a date-only string. Returns '' for invalid input. */
function addDaysIso(iso, days) {
  const p = parseDateOnly(iso);
  if (!p || !Number.isInteger(days)) return '';
  return formatIsoFromUtc(p.utc + days * DAY_MS);
}

/** Current calendar date (YYYY-MM-DD) in Asia/Kolkata. */
function todayInIst(now) {
  const date = now instanceof Date ? now : new Date(now === undefined ? Date.now() : now);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const map = {};
  for (const part of parts) map[part.type] = part.value;
  return `${map.year}-${map.month}-${map.day}`;
}

/**
 * Inclusive expiry date: a 30-day plan starting 2026-01-01 is valid through
 * 2026-01-30 (expiry = start + 29 days). Returns '' for invalid input.
 */
function calculateExpiryDate(startDate, durationDays) {
  if (!isValidDateOnly(startDate)) return '';
  if (!Number.isInteger(durationDays) || durationDays < MIN_PLAN_DAYS || durationDays > MAX_PLAN_DAYS) return '';
  return addDaysIso(startDate, durationDays - 1);
}

/** Calendar-day difference (to - from) for date-only strings. Returns null if invalid. */
function diffCalendarDays(fromIso, toIso) {
  const a = parseDateOnly(fromIso);
  const b = parseDateOnly(toIso);
  if (!a || !b) return null;
  return Math.round((b.utc - a.utc) / DAY_MS);
}

/** Days from today until expiry (0 = expires today, negative = already expired). */
function daysRemaining(expiryDate, today = todayInIst()) {
  return diffCalendarDays(today, expiryDate);
}

/**
 * Live membership status derived from dates. The expiry date is inclusive:
 * the membership is still valid on expiryDate (0 days remaining -> Expiring Soon).
 */
function deriveMembershipStatus({ startDate, expiryDate, inactive = false, today = todayInIst() } = {}) {
  if (inactive) return 'Inactive';
  if (!isValidDateOnly(expiryDate) || !isValidDateOnly(today)) return 'Inactive';
  if (expiryDate < today) return 'Expired';
  const left = diffCalendarDays(today, expiryDate);
  if (left <= EXPIRING_SOON_DAYS) return 'Expiring Soon';
  return 'Active';
}

/** Member-level status: explicit inactive flags win; otherwise derive from expiryDate. */
function deriveMemberStatus(member, today = todayInIst()) {
  const m = member && typeof member === 'object' ? member : {};
  const inactive = m.inactive === true
    || m.active === false
    || m.status === 'Inactive'
    || m.membershipStatus === 'Inactive';
  return deriveMembershipStatus({
    startDate: m.startDate,
    expiryDate: m.expiryDate,
    inactive,
    today,
  });
}

function roundMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * 100) / 100;
}

/** Payment status for a membership period or fee. */
function computePaymentStatus(amount, amountPaid) {
  const due = Math.round((Number(amount) || 0) * 100);
  const paid = Math.round((Number(amountPaid) || 0) * 100);
  if (paid <= 0) return due > 0 ? 'Pending' : 'Paid';
  if (paid >= due) return 'Paid';
  return 'Partial';
}

/**
 * Validate a Firestore plan document's membership fields.
 * Returns { ok: true, plan } or { ok: false, code, error }.
 */
function normalizePlanForMembership(planId, data) {
  if (typeof planId !== 'string' || !planId.trim()) {
    return { ok: false, code: 'PLAN_REQUIRED', error: 'Please select a membership plan.' };
  }
  if (!data || typeof data !== 'object') {
    return { ok: false, code: 'INVALID_PLAN', error: 'The selected membership plan is invalid.' };
  }
  const name = String(data.name == null ? '' : data.name).replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!name) {
    return { ok: false, code: 'INVALID_PLAN', error: 'The selected membership plan has no name. Please edit the plan.' };
  }
  const duration = Number(data.days);
  if (!Number.isFinite(duration) || !Number.isInteger(duration) || duration < MIN_PLAN_DAYS || duration > MAX_PLAN_DAYS) {
    return { ok: false, code: 'INVALID_DURATION', error: `The selected plan has an invalid duration. Duration must be a whole number of days between ${MIN_PLAN_DAYS} and ${MAX_PLAN_DAYS}.` };
  }
  const price = roundMoney(data.price);
  if (!Number.isFinite(price) || price < 0 || price > MAX_AMOUNT) {
    return { ok: false, code: 'INVALID_PRICE', error: 'The selected plan has an invalid price. Please edit the plan.' };
  }
  const label = String(data.durationLabel == null ? '' : data.durationLabel).replace(/\s+/g, ' ').trim().slice(0, 40);
  return {
    ok: true,
    plan: {
      id: planId,
      name,
      duration,
      price,
      durationLabel: label,
    },
  };
}

/** Suggested renewal start: the day after an active/expiring membership ends, otherwise today. */
function suggestRenewalStartDate(expiryDate, today = todayInIst()) {
  if (!isValidDateOnly(today)) return '';
  if (isValidDateOnly(expiryDate) && expiryDate >= today) return addDaysIso(expiryDate, 1);
  return today;
}

function formatDisplayDate(iso) {
  return isValidDateOnly(iso) ? `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}` : '';
}

/**
 * Build the Firestore membership period document (camelCase, additive schema).
 * The caller validates the inputs (plan, dates, amounts).
 */
function buildMembershipPeriod({
  memberDocId,
  memberId,
  plan,
  startDate,
  expiryDate,
  amount,
  amountPaid,
  renewedFromPeriodId = null,
  paymentIds = [],
  createdAt,
  today,
}) {
  const due = roundMoney(amount);
  const paid = roundMoney(amountPaid);
  const expiry = expiryDate || calculateExpiryDate(startDate, plan.duration);
  const period = {
    memberDocId,
    memberId,
    planId: plan.id,
    planName: plan.name,
    duration: plan.duration,
    startDate,
    expiryDate: expiry,
    amount: due,
    amountPaid: paid,
    paymentStatus: computePaymentStatus(due, paid),
    membershipStatus: deriveMembershipStatus({ startDate, expiryDate: expiry, today }),
    paymentIds: Array.isArray(paymentIds) ? paymentIds.slice() : [],
    renewedFromPeriodId: renewedFromPeriodId || null,
    createdAt,
    updatedAt: createdAt,
  };
  if (plan.durationLabel) period.durationLabel = plan.durationLabel;
  return period;
}

module.exports = {
  IST_TZ,
  EXPIRING_SOON_DAYS,
  MIN_PLAN_DAYS,
  MAX_PLAN_DAYS,
  MAX_AMOUNT,
  MEMBERSHIP_STATUSES,
  PAYMENT_STATUSES,
  isValidDateOnly,
  addDaysIso,
  todayInIst,
  calculateExpiryDate,
  diffCalendarDays,
  daysRemaining,
  deriveMembershipStatus,
  deriveMemberStatus,
  roundMoney,
  computePaymentStatus,
  normalizePlanForMembership,
  suggestRenewalStartDate,
  formatDisplayDate,
  buildMembershipPeriod,
};
