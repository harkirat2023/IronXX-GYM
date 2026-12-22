'use strict';

/**
 * IRONX canonical financial engine (ES module, browser). The CommonJS backend twin lives in netlify/lib/finance.js.
 *
 * All money calculations use integer paise internally so that period fees,
 * discounts/waivers, linked payments, balances and receipts always agree.
 * `js/finance.js` is the browser ES-module mirror of this file.
 *
 * Persisted payment status values stay backward compatible:
 *   Paid -> Fully Paid, Partial -> Partially Paid, Pending -> Pending
 */

import {
  EXPIRING_SOON_DAYS,
  isValidDateOnly,
  addDaysIso,
  calculateExpiryDate,
  diffCalendarDays,
  todayInIst,
  roundMoney,
  formatDisplayDate,
} from './membership.js';

const PAYMENT_STATUSES_RAW = Object.freeze(['Paid', 'Partial', 'Pending']);
const PAYMENT_STATUS_LABELS = Object.freeze({
  Paid: 'Fully Paid',
  Partial: 'Partially Paid',
  Pending: 'Pending',
});
const MEMBERSHIP_STATUSES = Object.freeze(['Active', 'Expiring Soon', 'Expired', 'Upcoming', 'Inactive']);
const ADJUSTMENT_TYPES = Object.freeze(['Discount', 'Waiver']);

function isFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string' && value.trim() !== '') return Number.isFinite(Number(value));
  return false;
}

/** Convert a rupee amount to integer paise. Invalid input becomes 0. */
function toPaise(value) {
  if (!isFiniteNumber(value)) return 0;
  return Math.round(Number(value) * 100);
}

/** Convert integer paise to a rupee number rounded to 2 decimals. */
function fromPaise(paise) {
  const n = Number(paise);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n) / 100;
}

function moneyValue(paise) {
  return fromPaise(paise);
}

/** Canonical persisted payment status key from net fee and received paise. */
function computePaymentStatusFromPaise(netFeePaise, receivedPaise) {
  const due = Math.round(Number(netFeePaise) || 0);
  const paid = Math.round(Number(receivedPaise) || 0);
  if (due <= 0 || paid >= due) return 'Paid';
  if (paid <= 0) return 'Pending';
  return 'Partial';
}

/** Canonical persisted payment status key from rupee values. */
function computePaymentStatus(netFee, received) {
  return computePaymentStatusFromPaise(toPaise(netFee), toPaise(received));
}

/** Convert any raw/legacy/canonical payment status to its stored key. */
function paymentStatusKey(status) {
  const raw = String(status == null ? '' : status).trim().toLowerCase();
  if (raw === 'fully paid' || raw === 'paid' || raw === 'complete' || raw === 'completed') return 'Paid';
  if (raw === 'partially paid' || raw === 'partial' || raw === 'part payment') return 'Partial';
  if (raw === 'pending' || raw === 'unpaid' || raw === 'due') return 'Pending';
  return PAYMENT_STATUSES_RAW.includes(status) ? status : 'Pending';
}

/** Convert any raw/legacy/canonical payment status to its UI label. */
function paymentStatusLabel(status) {
  const key = paymentStatusKey(status);
  return PAYMENT_STATUS_LABELS[key] || 'Pending';
}

function normalizeAdjustmentType(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase();
  if (raw === 'discount') return 'Discount';
  if (raw === 'waiver' || raw === 'write-off' || raw === 'writeoff') return 'Waiver';
  return '';
}

function isAdjustmentActive(adjustment) {
  if (!adjustment || typeof adjustment !== 'object') return false;
  if (adjustment.lifecycleStatus === 'Cancelled' || adjustment.cancelled === true) return false;
  return ADJUSTMENT_TYPES.includes(adjustment.type);
}

function isInactiveMember(member) {
  if (!member || typeof member !== 'object') return false;
  return member.inactive === true
    || member.active === false
    || Boolean(member.archivedAt)
    || member.status === 'Inactive'
    || member.membershipStatus === 'Inactive';
}

function isPaymentRevenue(payment) {
  if (!payment || typeof payment !== 'object') return false;
  if (payment.verified === false || payment.isVerified === false) return false;
  const status = String(payment.status || payment.verificationStatus || '').toLowerCase();
  if (status === 'pending' || status === 'verification pending' || status === 'rejected' || status === 'cancelled' || status === 'reversed') return false;
  return toPaise(payment.amount) > 0;
}

/**
 * Lifecycle status including Upcoming. Explicit inactive flags win, then
 * scheduled start dates, then expiry (inclusive) and the 7-day warning window.
 */
function deriveLifecycleStatus({ startDate, expiryDate, inactive = false, today = todayInIst() } = {}) {
  if (inactive) return 'Inactive';
  if (!isValidDateOnly(today)) return 'Inactive';
  if (isValidDateOnly(startDate) && startDate > today) return 'Upcoming';
  if (!isValidDateOnly(expiryDate)) return 'Inactive';
  if (expiryDate < today) return 'Expired';
  const left = diffCalendarDays(today, expiryDate);
  if (left <= EXPIRING_SOON_DAYS) return 'Expiring Soon';
  return 'Active';
}

function periodAdjustments(adjustments, periodId, periodPaymentIds) {
  const all = Array.isArray(adjustments) ? adjustments : [];
  const ids = new Set(Array.isArray(periodPaymentIds) ? periodPaymentIds : []);
  return all.filter((adjustment) => {
    if (!isAdjustmentActive(adjustment)) return false;
    if (periodId && adjustment.periodId === periodId) return true;
    if (!periodId && !adjustment.periodId) return true;
    return false;
  }).filter((adjustment) => !(Array.isArray(adjustment.periodId) && !periodId));
}

function periodLinkedPayments(payments, period) {
  const all = Array.isArray(payments) ? payments : [];
  if (!period) return [];
  const periodId = typeof period.id === 'string' ? period.id : '';
  const ids = new Set(Array.isArray(period.paymentIds) ? period.paymentIds : []);
  return all.filter((payment) => {
    if (!payment || typeof payment !== 'object') return false;
    if (payment.status === 'Reversed' || payment.reversed === true) return false;
    const byPeriod = periodId && payment.periodId === periodId;
    const byId = ids.size > 0 && typeof payment.id === 'string' && ids.has(payment.id);
    return Boolean(byPeriod || byId);
  });
}

/**
 * Canonical finance for one membership period.
 * net fee = original fee - audited Discount - audited Waiver (never negative)
 * received = verified payments linked to this exact period (legacy amountPaid
 * fallback only when no payment documents exist for old imported periods).
 */
function computePeriodFinance(period, { payments = [], adjustments = [] } = {}) {
  const p = period && typeof period === 'object' ? period : {};
  const periodId = typeof p.id === 'string' ? p.id : (typeof p.periodId === 'string' ? p.periodId : '');
  const feePaise = toPaise(p.amount);
  const linkedAdjustments = periodAdjustments(adjustments, periodId, p.paymentIds)
    .filter((adj) => adj.periodId === periodId || (!periodId && !adj.periodId));
  let rawDiscount = 0;
  let rawWaiver = 0;
  for (const adj of linkedAdjustments) {
    const value = toPaise(adj.amount);
    if (value <= 0) continue;
    if (adj.type === 'Discount') rawDiscount += value;
    else if (adj.type === 'Waiver') rawWaiver += value;
  }
  const discountPaise = Math.min(rawDiscount, feePaise);
  const waiverPaise = Math.min(rawWaiver, Math.max(0, feePaise - discountPaise));
  const adjustmentsPaise = discountPaise + waiverPaise;
  const netFeePaise = Math.max(0, feePaise - adjustmentsPaise);

  // Only real, verified payment documents count as received money. Pending,
  // rejected, reversed or explicitly unverified payments are never revenue.
  const rawLinkedPayments = periodLinkedPayments(payments, { ...p, id: periodId });
  const linkedPayments = rawLinkedPayments.filter((payment) => isPaymentRevenue(payment));
  let receivedPaise = linkedPayments.reduce((sum, payment) => sum + toPaise(payment.amount), 0);
  if (rawLinkedPayments.length === 0 && toPaise(p.amountPaid) > 0) {
    // Legacy period records created before linked payment documents existed.
    receivedPaise = toPaise(p.amountPaid);
  }
  const duePaise = Math.max(0, netFeePaise - receivedPaise);
  const statusRaw = computePaymentStatusFromPaise(netFeePaise, receivedPaise);
  const isSettled = duePaise === 0;
  const isWaiverSettlement = isSettled && receivedPaise === 0 && adjustmentsPaise > 0;
  const sortedPayments = linkedPayments.slice().sort((a, b) => String(a.date || '').localeCompare(String(b.date || ''))
    || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  const sortedAdjustments = linkedAdjustments.filter((adj) => toPaise(adj.amount) > 0).slice().sort((a, b) => String(a.createdAt || a.date || '').localeCompare(String(b.createdAt || b.date || '')));

  return {
    id: periodId,
    periodId,
    period: p,
    feePaise,
    fee: fromPaise(feePaise),
    discountPaise,
    discount: fromPaise(discountPaise),
    waiverPaise,
    waiver: fromPaise(waiverPaise),
    adjustmentsPaise,
    adjustments: fromPaise(adjustmentsPaise),
    netFeePaise,
    netFee: fromPaise(netFeePaise),
    receivedPaise,
    received: fromPaise(receivedPaise),
    paid: fromPaise(receivedPaise),
    duePaise,
    due: fromPaise(duePaise),
    pendingPaise: duePaise,
    pending: fromPaise(duePaise),
    outstanding: fromPaise(duePaise),
    paymentStatusRaw: statusRaw,
    paymentStatusKey: statusRaw,
    paymentStatus: PAYMENT_STATUS_LABELS[statusRaw],
    paymentStatusLabel: PAYMENT_STATUS_LABELS[statusRaw],
    isSettled,
    isFullyPaid: isSettled,
    isPending: statusRaw === 'Pending',
    isPartiallyPaid: statusRaw === 'Partial',
    isWaiverSettlement,
    canGenerateReceipt: isSettled,
    receiptNumber: isSettled ? buildSettlementReceiptNumber(periodId) : null,
    receiptType: !isSettled ? null : (isWaiverSettlement ? 'waiver' : (receivedPaise > 0 ? 'settlement' : 'zero')),
    payments: sortedPayments,
    paymentCount: sortedPayments.length,
    adjustmentsList: sortedAdjustments,
    adjustmentCount: sortedAdjustments.length,
  };
}

function buildSettlementReceiptNumber(periodId) {
  const clean = String(periodId == null ? '' : periodId).replace(/[^A-Za-z0-9_-]/g, '');
  return clean ? `RX-${clean}` : '';
}

function legacyBaselineFor(member) {
  if (!member || typeof member !== 'object') return null;
  const b = member.legacyBaseline;
  if (!b || typeof b !== 'object') return null;
  if (!isFiniteNumber(b.totalFee) && !isFiniteNumber(b.amountPaid)) return null;
  return {
    feePaise: toPaise(b.totalFee),
    paidPaise: toPaise(b.amountPaid),
  };
}

function financialFromPeriodList(periodFinances, payments, adjustments, periodIdMatches, baseline = null) {
  // Reserved for legacy/member-level adjustments without a period.
  const memberLevelAdjustments = (Array.isArray(adjustments) ? adjustments : []).filter((adj) => isAdjustmentActive(adj) && !adj.periodId);
  const baselineFee = baseline ? baseline.feePaise : 0;
  const baselinePaid = baseline ? baseline.paidPaise : 0;
  let baselineDiscount = 0;
  let baselineWaiver = 0;
  for (const adj of memberLevelAdjustments) {
    const value = toPaise(adj.amount);
    if (adj.type === 'Discount') baselineDiscount += value;
    else baselineWaiver += value;
  }
  baselineDiscount = Math.min(baselineDiscount, baselineFee);
  baselineWaiver = Math.min(baselineWaiver, Math.max(0, baselineFee - baselineDiscount));
  const baselineNet = Math.max(0, baselineFee - baselineDiscount - baselineWaiver);
  const baselineDue = Math.max(0, baselineNet - baselinePaid);
  return {
    baselineFee,
    baselinePaid,
    baselineDiscount,
    baselineWaiver,
    baselineNet,
    baselineDue,
  };
}

/**
 * Canonical finance for a member across all non-cancelled membership periods,
 * payments and audited adjustments.
 */
function computeMemberFinance(member, periods = [], payments = [], adjustments = [], { today = todayInIst() } = {}) {
  const m = member && typeof member === 'object' ? member : {};
  const memberDocId = typeof m.id === 'string' ? m.id : '';
  const activePeriods = (Array.isArray(periods) ? periods : [])
    .filter((p) => p && typeof p === 'object' && p.lifecycleStatus !== 'Cancelled' && !(memberDocId && p.memberDocId && p.memberDocId !== memberDocId));
  const memberPayments = (Array.isArray(payments) ? payments : []).filter((p) => {
    if (!p || typeof p !== 'object') return false;
    if (memberDocId && p.memberDocId && p.memberDocId !== memberDocId) return false;
    return true;
  });

  // Legacy imported member with no period history: use stored member totals.
  if (activePeriods.length === 0) {
    const baseline = { feePaise: toPaise(m.totalFee), paidPaise: toPaise(m.amountPaid) };
    const base = financialFromPeriodList([], memberPayments, adjustments, null, baseline);
    const netFeePaise = base.baselineNet;
    const receivedPaise = base.baselinePaid;
    const duePaise = Math.max(0, netFeePaise - receivedPaise);
    const statusRaw = computePaymentStatusFromPaise(netFeePaise, receivedPaise);
    const inactive = isInactiveMember(m);
    const displayExpiry = isValidDateOnly(m.expiryDate) ? m.expiryDate : '';
    const displayStart = isValidDateOnly(m.startDate) ? m.startDate : '';
    const membershipStatus = inactive
      ? 'Inactive'
      : (isValidDateOnly(displayStart) && displayStart > today
        ? 'Upcoming'
        : deriveLifecycleStatus({ startDate: displayStart, expiryDate: displayExpiry, inactive: false, today }));
    return {
      member: m,
      memberDocId,
      periods: [],
      currentPeriod: null,
      currentPeriodFinance: null,
      upcomingPeriod: null,
      upcomingPeriodFinance: null,
      displayPeriod: null,
      displayPeriodFinance: null,
      totalFeePaise: base.baselineFee,
      totalFee: fromPaise(base.baselineFee),
      discountPaise: base.baselineDiscount,
      discount: fromPaise(base.baselineDiscount),
      waiverPaise: base.baselineWaiver,
      waiver: fromPaise(base.baselineWaiver),
      adjustmentsPaise: base.baselineDiscount + base.baselineWaiver,
      adjustments: fromPaise(base.baselineDiscount + base.baselineWaiver),
      netFeePaise,
      netFee: fromPaise(netFeePaise),
      receivedPaise,
      received: fromPaise(receivedPaise),
      amountPaidPaise: receivedPaise,
      amountPaid: fromPaise(receivedPaise),
      totalPaid: fromPaise(receivedPaise),
      totalPaidPaise: receivedPaise,
      duePaise,
      due: fromPaise(duePaise),
      pendingPaise: duePaise,
      pendingBalance: fromPaise(duePaise),
      pending: fromPaise(duePaise),
      outstanding: fromPaise(duePaise),
      paymentStatusRaw: statusRaw,
      paymentStatusKey: statusRaw,
      paymentStatus: PAYMENT_STATUS_LABELS[statusRaw],
      membershipStatus,
      status: membershipStatus,
      currentPlanName: m.plan || '',
      currentExpiryDate: displayExpiry,
      displayPlanName: m.plan || '',
      displayExpiryDate: displayExpiry,
      displayStartDate: displayStart,
      daysRemaining: displayExpiry ? diffCalendarDays(today, displayExpiry) : null,
      isSettled: duePaise === 0,
      isFullyPaid: duePaise === 0,
      hasPending: duePaise > 0,
      isInactive: inactive,
    };
  }

  const periodFinances = activePeriods.map((period) => computePeriodFinance(period, { payments: memberPayments, adjustments }))
    .sort((a, b) => String(b.period.expiryDate || '').localeCompare(String(a.period.expiryDate || ''))
      || String(b.period.startDate || '').localeCompare(String(a.period.startDate || ''))
      || String(b.id || '').localeCompare(String(a.id || '')));
  const baseline = legacyBaselineFor(m) || { feePaise: 0, paidPaise: 0 };
  // Member-level adjustments (no periodId) belong to the legacy baseline only if one exists.
  const baselineInfo = financialFromPeriodList(periodFinances, memberPayments, adjustments, null, baseline);

  const periodFeePaise = periodFinances.reduce((sum, pf) => sum + pf.feePaise, 0);
  const periodDiscountPaise = periodFinances.reduce((sum, pf) => sum + pf.discountPaise, 0);
  const periodWaiverPaise = periodFinances.reduce((sum, pf) => sum + pf.waiverPaise, 0);
  const periodNetFeePaise = periodFinances.reduce((sum, pf) => sum + pf.netFeePaise, 0);
  const periodReceivedPaise = periodFinances.reduce((sum, pf) => sum + pf.receivedPaise, 0);
  const periodDuePaise = periodFinances.reduce((sum, pf) => sum + pf.duePaise, 0);

  const totalFeePaise = periodFeePaise + baselineInfo.baselineFee;
  const discountPaise = periodDiscountPaise + baselineInfo.baselineDiscount;
  const waiverPaise = periodWaiverPaise + baselineInfo.baselineWaiver;
  const adjustmentsPaise = discountPaise + waiverPaise;
  const netFeePaise = periodNetFeePaise + baselineInfo.baselineNet;
  const receivedPaise = periodReceivedPaise + baselineInfo.baselinePaid;
  const duePaise = Math.max(0, netFeePaise - receivedPaise);
  const statusRaw = computePaymentStatusFromPaise(netFeePaise, receivedPaise);

  const byStartAsc = activePeriods.slice().sort((a, b) => String(a.startDate || '').localeCompare(String(b.startDate || ''))
    || String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
    || String(a.id || '').localeCompare(String(b.id || '')));
  const active = byStartAsc.filter((p) => isValidDateOnly(p.startDate) && isValidDateOnly(p.expiryDate) && p.startDate <= today && p.expiryDate >= today)
    .sort((a, b) => String(b.startDate || '').localeCompare(String(a.startDate || '')))[0] || null;
  const upcoming = byStartAsc.filter((p) => isValidDateOnly(p.startDate) && p.startDate > today)[0] || null;
  const latestByExpiry = byStartAsc.slice().sort((a, b) => String(b.expiryDate || '').localeCompare(String(a.expiryDate || ''))
    || String(b.startDate || '').localeCompare(String(a.startDate || '')))[0] || null;
  const financeById = new Map(periodFinances.map((pf) => [pf.id, pf]));
  const display = active || upcoming || latestByExpiry;
  const inactive = isInactiveMember(m);
  let membershipStatus;
  if (inactive) membershipStatus = 'Inactive';
  else if (active) membershipStatus = deriveLifecycleStatus({ startDate: active.startDate, expiryDate: active.expiryDate, inactive: false, today });
  else if (upcoming) membershipStatus = 'Upcoming';
  else membershipStatus = deriveLifecycleStatus({ startDate: m.startDate, expiryDate: display?.expiryDate || m.expiryDate, inactive: false, today });
  // A member-level start date in the future with no periods is Upcoming.
  if (membershipStatus === 'Inactive' && !inactive && !display && isValidDateOnly(m.startDate) && m.startDate > today) membershipStatus = 'Upcoming';

  return {
    member: m,
    memberDocId,
    periods: periodFinances,
    currentPeriod: active,
    currentPeriodFinance: active ? financeById.get(active.id) || null : null,
    upcomingPeriod: upcoming,
    upcomingPeriodFinance: upcoming ? financeById.get(upcoming.id) || null : null,
    displayPeriod: display,
    displayPeriodFinance: display ? financeById.get(display.id) || null : null,
    totalFeePaise,
    totalFee: fromPaise(totalFeePaise),
    discountPaise,
    discount: fromPaise(discountPaise),
    waiverPaise,
    waiver: fromPaise(waiverPaise),
    adjustmentsPaise,
    adjustments: fromPaise(adjustmentsPaise),
    netFeePaise,
    netFee: fromPaise(netFeePaise),
    receivedPaise,
    received: fromPaise(receivedPaise),
    amountPaidPaise: receivedPaise,
    amountPaid: fromPaise(receivedPaise),
    totalPaid: fromPaise(receivedPaise),
    totalPaidPaise: receivedPaise,
    duePaise,
    due: fromPaise(duePaise),
    pendingPaise: duePaise,
    pendingBalance: fromPaise(duePaise),
    pending: fromPaise(duePaise),
    outstanding: fromPaise(duePaise),
    paymentStatusRaw: statusRaw,
    paymentStatusKey: statusRaw,
    paymentStatus: PAYMENT_STATUS_LABELS[statusRaw],
    membershipStatus,
    status: membershipStatus,
    currentPlanName: (display && (display.planName || (display.planId && m.plan))) || m.plan || '',
    currentExpiryDate: (display && display.expiryDate) || m.expiryDate || '',
    displayPlanName: (display && (display.planName || m.plan)) || m.plan || '',
    displayExpiryDate: (display && display.expiryDate) || m.expiryDate || '',
    displayStartDate: (display && display.startDate) || m.startDate || '',
    daysRemaining: display && display.expiryDate ? diffCalendarDays(today, display.expiryDate) : (m.expiryDate ? diffCalendarDays(today, m.expiryDate) : null),
    isSettled: duePaise === 0,
    isFullyPaid: duePaise === 0,
    hasPending: duePaise > 0,
    isInactive: inactive,
  };
}

/**
 * Renewal constraints and overlap helpers.
 * - Renewal starts the day after the latest scheduled membership expires.
 * - Expired/legacy members default to today.
 * - Existing periods are never overlapped.
 */
function getRenewalConstraints({ member, periods = [], today = todayInIst() } = {}) {
  const m = member && typeof member === 'object' ? member : {};
  const activePeriods = (Array.isArray(periods) ? periods : [])
    .filter((p) => p && typeof p === 'object' && p.lifecycleStatus !== 'Cancelled' && isValidDateOnly(p.startDate) && isValidDateOnly(p.expiryDate));
  const sorted = activePeriods.slice().sort((a, b) => String(b.expiryDate || '').localeCompare(String(a.expiryDate || ''))
    || String(b.startDate || '').localeCompare(String(a.startDate || '')));
  const latestPeriod = sorted[0] || null;
  const latestPeriodExpiry = latestPeriod?.expiryDate || '';
  const memberExpiry = isValidDateOnly(m.expiryDate) ? m.expiryDate : '';
  const inactive = isInactiveMember(m);
  const currentActive = activePeriods.find((p) => p.startDate <= today && p.expiryDate >= today) || null;
  let afterLatest = today;
  if (latestPeriodExpiry && latestPeriodExpiry >= today) afterLatest = addDaysIso(latestPeriodExpiry, 1);
  else if (!latestPeriod && !inactive && memberExpiry && memberExpiry >= today) afterLatest = addDaysIso(memberExpiry, 1);
  if (!isValidDateOnly(afterLatest)) afterLatest = today;
  const minStartDate = afterLatest > today ? afterLatest : today;
  const currentExpiry = currentActive?.expiryDate
    || (latestPeriodExpiry && latestPeriodExpiry >= today ? latestPeriodExpiry : '')
    || (memberExpiry && !inactive ? memberExpiry : '');
  return {
    minStartDate,
    defaultStartDate: minStartDate,
    latestScheduledExpiry: latestPeriodExpiry || null,
    latestScheduledPeriodId: latestPeriod?.id || null,
    currentExpiryDate: currentExpiry || '',
    activePeriod: currentActive,
    latestPeriod,
    isCurrentActive: Boolean(currentExpiry && currentExpiry >= today && !inactive),
    inactive,
  };
}

function datesOverlap(aStart, aExpiry, bStart, bExpiry) {
  if (![aStart, aExpiry, bStart, bExpiry].every(isValidDateOnly)) return false;
  return aStart <= bExpiry && bStart <= aExpiry;
}

function findOverlappingPeriods(periods = [], { startDate, expiryDate, excludePeriodId = '' } = {}) {
  if (!isValidDateOnly(startDate) || !isValidDateOnly(expiryDate)) return [];
  return (Array.isArray(periods) ? periods : []).filter((p) => {
    if (!p || typeof p !== 'object' || p.lifecycleStatus === 'Cancelled') return false;
    if (excludePeriodId && p.id === excludePeriodId) return false;
    return datesOverlap(startDate, expiryDate, p.startDate, p.expiryDate);
  });
}

function validateRenewalStart({ startDate, durationDays, member, periods, today = todayInIst() } = {}) {
  if (!isValidDateOnly(startDate)) return { ok: false, code: 'INVALID_DATE', error: 'Select a valid renewal start date.', minStartDate: '' };
  const constraints = getRenewalConstraints({ member, periods, today });
  if (startDate < constraints.minStartDate) {
    return {
      ok: false,
      code: 'RENEWAL_START_BEFORE_EXPIRY',
      error: `The next membership period can start on or after ${formatDisplayDate(constraints.minStartDate)}.`,
      minStartDate: constraints.minStartDate,
      currentExpiryDate: constraints.currentExpiryDate,
      latestScheduledExpiry: constraints.latestScheduledExpiry,
    };
  }
  const expiryDate = calculateExpiryDate(startDate, durationDays);
  if (!expiryDate) return { ok: false, code: 'INVALID_DURATION', error: 'The selected plan has an invalid duration.', minStartDate: constraints.minStartDate };
  const overlaps = findOverlappingPeriods(periods, { startDate, expiryDate });
  if (overlaps.length) {
    return {
      ok: false,
      code: 'RENEWAL_OVERLAP',
      error: 'The selected renewal dates overlap an existing membership period.',
      minStartDate: constraints.minStartDate,
      overlaps,
    };
  }
  return { ok: true, startDate, expiryDate, minStartDate: constraints.minStartDate, constraints };
}

/** Suggest the canonical default renewal start date for a member. */
function suggestRenewalStart({ member, periods = [], today = todayInIst() } = {}) {
  return getRenewalConstraints({ member, periods, today }).defaultStartDate;
}

/** Actual revenue is the sum of real verified payment documents; discounts never count. */
function sumRevenuePaise(payments = [], { fromDate = '', toDate = '' } = {}) {
  return (Array.isArray(payments) ? payments : []).reduce((sum, payment) => {
    if (!isPaymentRevenue(payment)) return sum;
    const date = String(payment.date || '');
    if (fromDate && date < fromDate) return sum;
    if (toDate && date > toDate) return sum;
    return sum + toPaise(payment.amount);
  }, 0);
}

function sumRevenue(payments, options) {
  return fromPaise(sumRevenuePaise(payments, options));
}

/**
 * Build a fully joined ledger for UI views/tests.
 * Every member gets a canonical finance snapshot; periods get exact due/status.
 */
function buildFinancialLedger({ members = [], periods = [], payments = [], adjustments = [], today = todayInIst() } = {}) {
  const memberList = (Array.isArray(members) ? members : []).map((m) => ({ ...m }));
  const periodList = (Array.isArray(periods) ? periods : []).map((p) => ({ ...p })).filter((p) => p.lifecycleStatus !== 'Cancelled');
  const paymentList = (Array.isArray(payments) ? payments : []).map((p) => ({ ...p }));
  const adjustmentList = (Array.isArray(adjustments) ? adjustments : []).map((a) => ({ ...a }));
  const memberMap = new Map(memberList.map((m) => [m.id, m]));
  const periodMap = new Map(periodList.map((p) => [p.id, p]));
  const periodsByMember = new Map();
  for (const period of periodList) {
    const key = period.memberDocId || '';
    if (!periodsByMember.has(key)) periodsByMember.set(key, []);
    periodsByMember.get(key).push(period);
  }
  const paymentsByMember = new Map();
  for (const payment of paymentList) {
    const key = payment.memberDocId || '';
    if (!paymentsByMember.has(key)) paymentsByMember.set(key, []);
    paymentsByMember.get(key).push(payment);
  }
  const adjustmentsByMember = new Map();
  for (const adjustment of adjustmentList) {
    const key = adjustment.memberDocId || '';
    if (!adjustmentsByMember.has(key)) adjustmentsByMember.set(key, []);
    adjustmentsByMember.get(key).push(adjustment);
  }

  const enrichedMembers = memberList.map((member) => {
    const memberPeriods = periodsByMember.get(member.id) || [];
    const memberPayments = paymentsByMember.get(member.id) || [];
    const memberAdjustments = adjustmentsByMember.get(member.id) || [];
    const finance = computeMemberFinance(member, memberPeriods, memberPayments, memberAdjustments, { today });
    return { ...member, finance, membershipStatus: finance.membershipStatus, paymentStatus: finance.paymentStatus, paymentStatusRaw: finance.paymentStatusRaw };
  });
  const enrichedMemberMap = new Map(enrichedMembers.map((m) => [m.id, m]));

  const sortedPeriods = periodList.slice().sort((a, b) => String(b.startDate || '').localeCompare(String(a.startDate || ''))
    || String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    || String(b.id || '').localeCompare(String(a.id || '')));
  const enrichedPeriods = sortedPeriods.map((period) => {
    const member = enrichedMemberMap.get(period.memberDocId) || null;
    const memberPayments = paymentsByMember.get(period.memberDocId) || [];
    const memberAdjustments = adjustmentsByMember.get(period.memberDocId) || [];
    const finance = computePeriodFinance(period, { payments: memberPayments, adjustments: memberAdjustments });
    const memberPeriods = (periodsByMember.get(period.memberDocId) || []).slice().sort((a, b) => String(a.startDate || '').localeCompare(String(b.startDate || '')));
    const idx = memberPeriods.findIndex((p) => p.id === period.id);
    const nextPeriod = idx >= 0 ? memberPeriods.slice(idx + 1)[0] || null : null;
    return {
      ...period,
      member: member || null,
      currentMemberId: member?.memberId || period.memberId || '',
      currentMemberName: member?.name || '',
      finance,
      nextPeriod,
    };
  });

  const summary = {
    totalFeesPaise: enrichedMembers.reduce((sum, m) => sum + m.finance.totalFeePaise, 0),
    totalDiscountPaise: enrichedMembers.reduce((sum, m) => sum + m.finance.discountPaise, 0),
    totalWaiverPaise: enrichedMembers.reduce((sum, m) => sum + m.finance.waiverPaise, 0),
    totalAdjustmentsPaise: enrichedMembers.reduce((sum, m) => sum + m.finance.adjustmentsPaise, 0),
    netFeesPaise: enrichedMembers.reduce((sum, m) => sum + m.finance.netFeePaise, 0),
    totalReceivedPaise: enrichedMembers.reduce((sum, m) => sum + m.finance.receivedPaise, 0),
    pendingPaise: enrichedMembers.reduce((sum, m) => sum + m.finance.duePaise, 0),
    revenuePaise: sumRevenuePaise(paymentList),
    pendingMembers: enrichedMembers.filter((m) => m.finance.duePaise > 0).length,
    totalMembers: enrichedMembers.length,
  };
  summary.totalFees = fromPaise(summary.totalFeesPaise);
  summary.totalDiscount = fromPaise(summary.totalDiscountPaise);
  summary.totalWaiver = fromPaise(summary.totalWaiverPaise);
  summary.totalAdjustments = fromPaise(summary.totalAdjustmentsPaise);
  summary.netFees = fromPaise(summary.netFeesPaise);
  summary.totalReceived = fromPaise(summary.totalReceivedPaise);
  summary.pending = fromPaise(summary.pendingPaise);
  summary.revenue = fromPaise(summary.revenuePaise);

  const enrichedPeriodMap = new Map(enrichedPeriods.map((p) => [p.id, p]));

  return {
    members: enrichedMembers.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))),
    memberMap: enrichedMemberMap,
    periods: enrichedPeriods,
    periodMap: enrichedPeriodMap,
    payments: paymentList,
    adjustments: adjustmentList,
    summary,
  };
}

export {
  PAYMENT_STATUSES_RAW,
  PAYMENT_STATUS_LABELS,
  MEMBERSHIP_STATUSES,
  ADJUSTMENT_TYPES,
  toPaise,
  fromPaise,
  moneyValue,
  computePaymentStatusFromPaise,
  computePaymentStatus,
  paymentStatusKey,
  paymentStatusLabel,
  normalizeAdjustmentType,
  isAdjustmentActive,
  isInactiveMember,
  isPaymentRevenue,
  deriveLifecycleStatus,
  computePeriodFinance,
  computeMemberFinance,
  buildSettlementReceiptNumber,
  getRenewalConstraints,
  findOverlappingPeriods,
  validateRenewalStart,
  suggestRenewalStart,
  sumRevenuePaise,
  sumRevenue,
  buildFinancialLedger,
  roundMoney,
};
