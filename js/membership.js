/* IRONX membership calendar + lifecycle helpers (browser ES module).
 * Mirrors netlify/lib/membership.js — tests/membership.test.mjs checks parity.
 *
 * Dates are date-only YYYY-MM-DD values in Asia/Kolkata.
 * Membership periods are inclusive: expiryDate = startDate + (durationDays - 1).
 */

export const IST_TZ = 'Asia/Kolkata';
export const EXPIRING_SOON_DAYS = 7;
export const MIN_PLAN_DAYS = 1;
export const MAX_PLAN_DAYS = 3650;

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

export function isValidDateOnly(value) {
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

export function addDaysIso(iso, days) {
  const p = parseDateOnly(iso);
  if (!p || !Number.isInteger(days)) return '';
  return formatIsoFromUtc(p.utc + days * DAY_MS);
}

export function todayInIst(now) {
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

/** Inclusive expiry: 30-day plan from 2026-01-01 expires 2026-01-30. */
export function calculateExpiryDate(startDate, durationDays) {
  if (!isValidDateOnly(startDate)) return '';
  if (!Number.isInteger(durationDays) || durationDays < MIN_PLAN_DAYS || durationDays > MAX_PLAN_DAYS) return '';
  return addDaysIso(startDate, durationDays - 1);
}

export function diffCalendarDays(fromIso, toIso) {
  const a = parseDateOnly(fromIso);
  const b = parseDateOnly(toIso);
  if (!a || !b) return null;
  return Math.round((b.utc - a.utc) / DAY_MS);
}

export function daysRemaining(expiryDate, today = todayInIst()) {
  return diffCalendarDays(today, expiryDate);
}

/** Live membership status. Expiry date is inclusive (0 days left -> Expiring Soon). */
export function deriveMembershipStatus({ startDate, expiryDate, inactive = false, today = todayInIst() } = {}) {
  if (inactive) return 'Inactive';
  if (!isValidDateOnly(expiryDate) || !isValidDateOnly(today)) return 'Inactive';
  if (expiryDate < today) return 'Expired';
  const left = diffCalendarDays(today, expiryDate);
  if (left <= EXPIRING_SOON_DAYS) return 'Expiring Soon';
  return 'Active';
}

export function deriveMemberStatus(member, today = todayInIst()) {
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

export function roundMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * 100) / 100;
}

export function computePaymentStatus(amount, amountPaid) {
  const due = Math.round((Number(amount) || 0) * 100);
  const paid = Math.round((Number(amountPaid) || 0) * 100);
  if (paid <= 0) return due > 0 ? 'Pending' : 'Paid';
  if (paid >= due) return 'Paid';
  return 'Partial';
}

/** Suggested renewal start: day after an active/expiring membership ends, otherwise today. */
export function suggestRenewalStartDate(expiryDate, today = todayInIst()) {
  if (!isValidDateOnly(today)) return '';
  if (isValidDateOnly(expiryDate) && expiryDate >= today) return addDaysIso(expiryDate, 1);
  return today;
}

export function formatDisplayDate(iso) {
  return isValidDateOnly(iso) ? `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}` : '';
}

/** Inclusive expiry for a period. Used by UI previews. */
export function normalizePlanForMembership(planId, data) {
  if (!data || typeof data !== 'object') return { ok: false, code: 'INVALID_PLAN', error: 'The selected membership plan is invalid.' };
  const name = String(data.name == null ? '' : data.name).replace(/\s+/g, ' ').trim().slice(0, 80);
  const duration = Number(data.days);
  const price = roundMoney(data.price);
  if (!name) return { ok: false, code: 'INVALID_PLAN', error: 'The selected membership plan has no name.' };
  if (!Number.isFinite(duration) || !Number.isInteger(duration) || duration < MIN_PLAN_DAYS || duration > MAX_PLAN_DAYS) {
    return { ok: false, code: 'INVALID_DURATION', error: `The selected plan has an invalid duration. Duration must be between ${MIN_PLAN_DAYS} and ${MAX_PLAN_DAYS} days.` };
  }
  if (!Number.isFinite(price) || price < 0 || price > 10000000) {
    return { ok: false, code: 'INVALID_PRICE', error: 'The selected plan has an invalid price.' };
  }
  return { ok: true, plan: { id: planId || '', name, duration, price, durationLabel: String(data.durationLabel || '').trim().slice(0, 40) } };
}
