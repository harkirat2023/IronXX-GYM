import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as esmFinance from '../js/finance.js';

const require = createRequire(import.meta.url);
const cjsFinance = require('../netlify/lib/finance.js');
const { CONFIRMED_PLANS } = require('../scripts/seed-membership-plans.js');

const TODAY = '2026-12-21';

test('backend CommonJS and browser ESM finance engines expose identical APIs and results', () => {
  assert.deepEqual(Object.keys(esmFinance).sort(), Object.keys(cjsFinance).sort());
  for (const key of ['PAYMENT_STATUSES_RAW', 'PAYMENT_STATUS_LABELS', 'MEMBERSHIP_STATUSES', 'ADJUSTMENT_TYPES']) {
    assert.deepEqual(esmFinance[key], cjsFinance[key], key);
  }

  const period = {
    id: 'period_1', memberDocId: 'm1', memberId: 'M0001', planName: '1 Month',
    startDate: '2026-12-21', expiryDate: '2027-01-19', duration: 30,
    amount: 1500, amountPaid: 0, paymentStatus: 'Pending',
  };
  const payments = [
    { id: 'pay1', memberDocId: 'm1', periodId: 'period_1', amount: 500, method: 'Cash', date: '2026-12-21', receiptNo: 'R1' },
    { id: 'pay2', memberDocId: 'm1', periodId: 'period_1', amount: 300, method: 'UPI', date: '2026-12-22', receiptNo: 'R2', status: 'Verification Pending' },
  ];
  const adjustments = [
    { id: 'adj1', memberDocId: 'm1', periodId: 'period_1', type: 'Discount', amount: 200, reason: 'Offer', lifecycleStatus: 'Active', createdAt: '2026-12-21T10:00:00.000Z' },
    { id: 'adj2', memberDocId: 'm1', periodId: 'period_1', type: 'Waiver', amount: 100, reason: 'Goodwill', lifecycleStatus: 'Active', createdAt: '2026-12-21T11:00:00.000Z' },
  ];
  const member = { id: 'm1', memberId: 'M0001', name: 'A', plan: '1 Month', startDate: '2026-12-21', expiryDate: '2027-01-19' };

  for (const [name, lib] of [['cjs', cjsFinance], ['esm', esmFinance]]) {
    assert.equal(lib.toPaise(0.1 + 0.2), 30, name);
    assert.equal(lib.computePaymentStatus(1500, 0), 'Pending', name);
    assert.equal(lib.paymentStatusLabel('Partial'), 'Partially Paid', name);
    const pf = lib.computePeriodFinance(period, { payments, adjustments });
    assert.equal(pf.fee, 1500, name);
    assert.equal(pf.adjustments, 300, name);
    assert.equal(pf.netFee, 1200, name);
    assert.equal(pf.received, 500, name);
    assert.equal(pf.due, 700, name);
    assert.equal(pf.paymentStatusRaw, 'Partial', name);
    assert.equal(pf.paymentStatus, 'Partially Paid', name);
    assert.equal(pf.canGenerateReceipt, false, name);
    const ledger = lib.buildFinancialLedger({ members: [member], periods: [period], payments, adjustments, today: TODAY });
    assert.equal(ledger.members[0].finance.due, 700, name);
    assert.equal(ledger.periods[0].finance.due, 700, name);
    assert.equal(ledger.summary.pending, 700, name);
    assert.equal(ledger.summary.revenue, 500, name);
  }

  // Compare the full ledger output shape (excluding Maps) between both engines.
  const a = cjsFinance.buildFinancialLedger({ members: [member], periods: [period], payments, adjustments, today: TODAY });
  const b = esmFinance.buildFinancialLedger({ members: [member], periods: [period], payments, adjustments, today: TODAY });
  assert.deepEqual(a.members, b.members);
  assert.deepEqual(a.periods.map((p) => ({ ...p, member: p.member && p.member.id, nextPeriod: p.nextPeriod && p.nextPeriod.id })), b.periods.map((p) => ({ ...p, member: p.member && p.member.id, nextPeriod: p.nextPeriod && p.nextPeriod.id })));
  assert.deepEqual(a.summary, b.summary);
});

test('confirmed plan catalogue matches the approved durations and prices exactly', () => {
  assert.deepEqual(CONFIRMED_PLANS.map((p) => [p.id, p.days, p.price]), [
    ['plan-1-month', 30, 1500],
    ['plan-3-months', 90, 4000],
    ['plan-3-months-15-days', 105, 4000],
    ['plan-6-months', 180, 7500],
    ['plan-6-months-1-month-free', 210, 7500],
    ['plan-1-year', 365, 13000],
    ['plan-1-year-2-months', 425, 13000],
  ]);
});

test('money uses integer paise and keeps persisted payment status keys backward compatible', () => {
  const f = cjsFinance;
  assert.equal(f.toPaise(1499), 149900);
  assert.equal(f.toPaise('1499.00'), 149900);
  assert.equal(f.toPaise(100.005), 10001);
  assert.equal(f.toPaise('bad'), 0);
  assert.equal(f.toPaise(NaN), 0);
  assert.equal(f.fromPaise(149900), 1499);
  assert.equal(f.fromPaise(NaN), 0);

  assert.deepEqual(f.PAYMENT_STATUSES_RAW, ['Paid', 'Partial', 'Pending']);
  assert.deepEqual(f.PAYMENT_STATUS_LABELS, {
    Paid: 'Fully Paid',
    Partial: 'Partially Paid',
    Pending: 'Pending',
  });
  assert.equal(f.paymentStatusKey('Paid'), 'Paid');
  assert.equal(f.paymentStatusKey('Partial'), 'Partial');
  assert.equal(f.paymentStatusKey('Pending'), 'Pending');
  assert.equal(f.paymentStatusKey('Fully Paid'), 'Paid');
  assert.equal(f.paymentStatusKey('Partially Paid'), 'Partial');
  assert.equal(f.paymentStatusKey('unpaid'), 'Pending');
  assert.equal(f.paymentStatusLabel('Paid'), 'Fully Paid');
  assert.equal(f.paymentStatusLabel('Partial'), 'Partially Paid');
  assert.equal(f.paymentStatusLabel('Pending'), 'Pending');
  assert.equal(f.computePaymentStatus(1500, 0), 'Pending');
  assert.equal(f.computePaymentStatus(1500, 0.01), 'Partial');
  assert.equal(f.computePaymentStatus(1500, 1500), 'Paid');
  assert.equal(f.computePaymentStatus(1500, 2000), 'Paid');
  assert.equal(f.computePaymentStatus(0, 0), 'Paid');
});

test('lifecycle status covers Active, Expiring Soon, Expired, Upcoming and Inactive', () => {
  const f = cjsFinance;
  assert.equal(f.deriveLifecycleStatus({ startDate: '2026-12-21', expiryDate: '2027-01-19', today: TODAY }), 'Active');
  assert.equal(f.deriveLifecycleStatus({ startDate: '2026-12-21', expiryDate: '2026-12-28', today: TODAY }), 'Expiring Soon');
  assert.equal(f.deriveLifecycleStatus({ startDate: '2026-12-21', expiryDate: '2026-12-21', today: TODAY }), 'Expiring Soon');
  assert.equal(f.deriveLifecycleStatus({ startDate: '2026-12-21', expiryDate: '2026-12-20', today: TODAY }), 'Expired');
  assert.equal(f.deriveLifecycleStatus({ startDate: '2026-12-22', expiryDate: '2027-01-20', today: TODAY }), 'Upcoming');
  assert.equal(f.deriveLifecycleStatus({ startDate: '2026-12-21', expiryDate: '2027-01-19', inactive: true, today: TODAY }), 'Inactive');
});

test('period finance counts verified linked payments only, applies audited adjustments and falls back only for legacy periods', () => {
  const f = cjsFinance;
  const base = { id: 'p1', amount: 1500, amountPaid: 500 };

  // No linked payment documents: legacy amountPaid is the received fallback.
  let pf = f.computePeriodFinance(base, { payments: [], adjustments: [] });
  assert.equal(pf.received, 500);
  assert.equal(pf.due, 1000);
  assert.equal(pf.paymentStatusRaw, 'Partial');

  // A linked payment document switches to document-based accounting, so the
  // legacy amountPaid is not double counted and unverified payments are ignored.
  const pending = { id: 'u1', periodId: 'p1', amount: 300, status: 'Verification Pending' };
  pf = f.computePeriodFinance(base, { payments: [pending], adjustments: [] });
  assert.equal(pf.received, 0, 'unverified UPI is not revenue');
  assert.equal(pf.due, 1500);
  assert.equal(f.isPaymentRevenue(pending), false);
  assert.equal(f.isPaymentRevenue({ amount: 300, verified: false }), false);
  assert.equal(f.isPaymentRevenue({ amount: 300, status: 'Rejected' }), false);
  assert.equal(f.isPaymentRevenue({ amount: 300, status: 'Cancelled' }), false);

  const verified = { id: 'v1', periodId: 'p1', amount: 400, method: 'Cash', date: '2026-12-21' };
  const reversed = { id: 'r1', periodId: 'p1', amount: 900, status: 'Reversed' };
  const adjustments = [
    { id: 'a1', periodId: 'p1', type: 'Discount', amount: 200, lifecycleStatus: 'Active' },
    { id: 'a2', periodId: 'p1', type: 'Waiver', amount: 100, lifecycleStatus: 'Active' },
    { id: 'a3', periodId: 'p1', type: 'Discount', amount: 999, lifecycleStatus: 'Cancelled' },
  ];
  pf = f.computePeriodFinance(base, { payments: [pending, verified, reversed], adjustments });
  assert.equal(pf.received, 400);
  assert.equal(pf.discount, 200);
  assert.equal(pf.waiver, 100);
  assert.equal(pf.netFee, 1200);
  assert.equal(pf.due, 800);
  assert.equal(pf.paymentStatusRaw, 'Partial');
  assert.equal(pf.canGenerateReceipt, false);
  assert.equal(pf.receiptNumber, null);
  assert.equal(pf.receiptType, null);

  // Adjustments can never make net fee negative or exceed the original fee.
  pf = f.computePeriodFinance({ id: 'p2', amount: 1500 }, {
    payments: [],
    adjustments: [
      { id: 'a1', periodId: 'p2', type: 'Discount', amount: 2000, lifecycleStatus: 'Active' },
      { id: 'a2', periodId: 'p2', type: 'Waiver', amount: 500, lifecycleStatus: 'Active' },
    ],
  });
  assert.equal(pf.discount, 1500);
  assert.equal(pf.waiver, 0);
  assert.equal(pf.netFee, 0);
  assert.equal(pf.due, 0);
  assert.equal(pf.isSettled, true);
  assert.equal(pf.isWaiverSettlement, true);
  assert.equal(pf.receiptNumber, 'RX-p2');
  assert.equal(pf.receiptType, 'waiver');
  assert.equal(pf.canGenerateReceipt, true);
});

test('settled receipts use a stable period receipt number and include every linked payment', () => {
  const f = cjsFinance;
  const period = { id: 'period/abc 1', amount: 1500 };
  const payments = [
    { id: 'p2', periodId: period.id, amount: 500, date: '2026-12-22', method: 'UPI' },
    { id: 'p1', periodId: period.id, amount: 1000, date: '2026-12-21', method: 'Cash' },
  ];
  const pf = f.computePeriodFinance(period, { payments, adjustments: [] });
  assert.equal(pf.received, 1500);
  assert.equal(pf.due, 0);
  assert.equal(pf.paymentStatusRaw, 'Paid');
  assert.equal(pf.isSettled, true);
  assert.equal(pf.isWaiverSettlement, false);
  assert.equal(pf.canGenerateReceipt, true);
  assert.equal(pf.receiptNumber, f.buildSettlementReceiptNumber(period.id));
  assert.equal(pf.receiptNumber, 'RX-periodabc1');
  assert.deepEqual(pf.payments.map((p) => p.id), ['p1', 'p2']);
  assert.equal(pf.receiptType, 'settlement');
  assert.equal(f.buildSettlementReceiptNumber(''), '');
  // Stable across recomputation and independent of payment ordering.
  assert.equal(f.computePeriodFinance(period, { payments: [...payments].reverse(), adjustments: [] }).receiptNumber, pf.receiptNumber);
});

test('member finance totals combine periods, preserved legacy baseline and adjustments without negative balances', () => {
  const f = cjsFinance;
  const member = {
    id: 'm1', memberId: 'M0001', name: 'Legacy', plan: '1 Month',
    startDate: '2026-11-01', expiryDate: '2026-11-30',
    legacyBaseline: { totalFee: 1499, amountPaid: 999 },
  };
  const periods = [
    {
      id: 'p2', memberDocId: 'm1', planName: '3 Months', startDate: '2026-12-21', expiryDate: '2027-03-20', amount: 4000, amountPaid: 0,
    },
  ];
  const payments = [
    { id: 'old', memberDocId: 'm1', memberId: 'M0001', amount: 999 },
  ];
  const adjustments = [
    { id: 'adj', memberDocId: 'm1', periodId: 'p2', type: 'Discount', amount: 500, lifecycleStatus: 'Active' },
  ];
  const mf = f.computeMemberFinance(member, periods, payments, adjustments, { today: TODAY });
  assert.equal(mf.totalFee, 5499);
  assert.equal(mf.discount, 500);
  assert.equal(mf.netFee, 4999);
  assert.equal(mf.received, 999, 'legacy baseline received is not double counted from old unlinked records');
  assert.equal(mf.due, 4000);
  assert.equal(mf.paymentStatusRaw, 'Partial');
  assert.equal(mf.membershipStatus, 'Active');

  // Confirm exact cents survive totals.
  const cents = f.computePeriodFinance({ id: 'c', amount: 100.1 }, {
    payments: [{ id: 'cp', periodId: 'c', amount: 33.35 }],
    adjustments: [{ id: 'ca', periodId: 'c', type: 'Discount', amount: 0.25, lifecycleStatus: 'Active' }],
  });
  assert.equal(cents.netFeePaise, 9985);
  assert.equal(cents.receivedPaise, 3335);
  assert.equal(cents.duePaise, 6650);
  assert.equal(cents.due, 66.5);

  // Revenue excludes adjustments and unverified payment records.
  const revenue = f.sumRevenuePaise([
    { amount: 1500, date: '2026-12-21' },
    { amount: 400, date: '2026-12-22', status: 'Verification Pending' },
    { amount: 300, date: '2026-12-22', verified: false },
    { amount: 100, date: '2026-12-23', status: 'Reversed' },
  ]);
  assert.equal(revenue, 150000);
  assert.equal(f.sumRevenue([{ amount: 1500, date: '2026-12-21' }, { amount: 200, date: '2027-01-01' }], { fromDate: '2026-12-01', toDate: '2026-12-31' }), 1500);
});

test('renewal constraints start after the latest scheduled period and never overlap existing periods', () => {
  const f = cjsFinance;
  const periods = [
    { id: 'p1', startDate: '2026-12-21', expiryDate: '2027-01-19' },
  ];
  const member = { id: 'm1', expiryDate: '2027-01-19' };

  let constraints = f.getRenewalConstraints({ member, periods, today: TODAY });
  assert.equal(constraints.minStartDate, '2027-01-20');
  assert.equal(constraints.defaultStartDate, '2027-01-20');
  assert.equal(constraints.currentExpiryDate, '2027-01-19');
  assert.equal(constraints.isCurrentActive, true);

  // A scheduled renewal pushes the next allowed start after its expiry.
  periods.push({ id: 'p2', startDate: '2027-01-20', expiryDate: '2027-04-19' });
  constraints = f.getRenewalConstraints({ member, periods, today: TODAY });
  assert.equal(constraints.minStartDate, '2027-04-20');
  assert.equal(constraints.latestScheduledExpiry, '2027-04-19');
  assert.equal(constraints.latestScheduledPeriodId, 'p2');

  // Expired and inactive members default to today.
  assert.equal(f.getRenewalConstraints({ member: { expiryDate: '2026-12-20' }, periods: [], today: TODAY }).minStartDate, TODAY);
  assert.equal(f.getRenewalConstraints({ member: { expiryDate: '2027-06-01', inactive: true }, periods: [], today: TODAY }).minStartDate, TODAY);

  // Validation: inclusive expiry = start + duration - 1, and min start enforced.
  const bad = f.validateRenewalStart({ startDate: '2027-01-19', durationDays: 90, member, periods: [periods[0]], today: TODAY });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'RENEWAL_START_BEFORE_EXPIRY');
  assert.equal(bad.minStartDate, '2027-01-20');
  const good = f.validateRenewalStart({ startDate: '2027-01-20', durationDays: 90, member, periods: [periods[0]], today: TODAY });
  assert.equal(good.ok, true);
  assert.equal(good.expiryDate, '2027-04-19');

  assert.equal(f.validateRenewalStart({ startDate: 'bad', durationDays: 30, member, periods: [], today: TODAY }).code, 'INVALID_DATE');
  assert.equal(f.validateRenewalStart({ startDate: TODAY, durationDays: 0, member: { expiryDate: '2026-12-01' }, periods: [], today: TODAY }).code, 'INVALID_DURATION');

  assert.deepEqual(f.findOverlappingPeriods(periods, { startDate: '2027-04-19', expiryDate: '2027-05-18' }).map((p) => p.id), ['p2']);
  assert.deepEqual(f.findOverlappingPeriods(periods, { startDate: '2027-04-20', expiryDate: '2027-05-19' }), []);
  assert.equal(f.findOverlappingPeriods([{ id: 'x', startDate: '2027-01-01', expiryDate: '2027-01-31', lifecycleStatus: 'Cancelled' }], { startDate: '2027-01-01', expiryDate: '2027-01-10' }).length, 0);

  // A candidate before a scheduled future period is rejected before overlap evaluation,
  // even for inactive members.
  const beforeScheduled = f.validateRenewalStart({
    startDate: '2027-01-10',
    durationDays: 30,
    member: { inactive: true },
    periods: [{ id: 'future', startDate: '2027-01-20', expiryDate: '2027-02-18' }],
    today: TODAY,
  });
  assert.equal(beforeScheduled.ok, false);
  assert.equal(beforeScheduled.code, 'RENEWAL_START_BEFORE_EXPIRY');
  assert.equal(beforeScheduled.minStartDate, '2027-02-19');

  // Overlap detection itself catches any inclusive-date conflict (used transactionally
  // by the backend against freshly read periods).
  const overlapPeriods = [
    { id: 'a', startDate: '2027-01-20', expiryDate: '2027-02-18' },
    { id: 'b', startDate: '2027-03-01', expiryDate: '2027-03-30' },
  ];
  assert.deepEqual(f.findOverlappingPeriods(overlapPeriods, { startDate: '2027-02-18', expiryDate: '2027-03-19' }).map((p) => p.id), ['a', 'b']);
  assert.deepEqual(f.findOverlappingPeriods(overlapPeriods, { startDate: '2027-02-19', expiryDate: '2027-02-28' }), []);
  assert.deepEqual(f.findOverlappingPeriods(overlapPeriods, { startDate: '2027-01-21', expiryDate: '2027-02-18', excludePeriodId: 'a' }), []);
});

test('joined ledger exposes canonical member, period and summary snapshots with immutable historical member IDs', () => {
  const f = cjsFinance;
  const members = [
    { id: 'm1', memberId: 'M0100', name: 'Priya', phone: '9876500001', plan: '3 Months', startDate: '2026-09-23', expiryDate: '2026-12-21' },
    { id: 'm2', memberId: 'M0101', name: 'Rahul', phone: '9876500002', plan: '1 Month', startDate: '2027-01-01', expiryDate: '2027-01-30' },
  ];
  const periods = [
    { id: 'p1', memberDocId: 'm1', memberId: 'M0001', planName: '3 Months', startDate: '2026-09-23', expiryDate: '2026-12-21', duration: 90, amount: 4000, amountPaid: 1000 },
    { id: 'p2', memberDocId: 'm1', memberId: 'M0001', planName: '3 Months', startDate: '2026-12-22', expiryDate: '2027-03-21', duration: 90, amount: 4000, amountPaid: 0 },
    { id: 'p3', memberDocId: 'm2', memberId: 'M0101', planName: '1 Month', startDate: '2027-01-01', expiryDate: '2027-01-30', duration: 30, amount: 1500, amountPaid: 0 },
  ];
  const payments = [
    { id: 'pay1', memberDocId: 'm1', memberId: 'M0001', memberName: 'Priya', periodId: 'p1', amount: 1000, method: 'Cash', date: '2026-09-23' },
    { id: 'pay2', memberDocId: 'm1', memberId: 'M0001', memberName: 'Priya', periodId: 'p2', amount: 500, method: 'UPI', date: '2026-12-22' },
  ];
  const ledger = f.buildFinancialLedger({ members, periods, payments, adjustments: [], today: TODAY });

  const m1 = ledger.memberMap.get('m1');
  assert.equal(m1.finance.totalFee, 8000);
  assert.equal(m1.finance.received, 1500);
  assert.equal(m1.finance.due, 6500);
  assert.equal(m1.finance.paymentStatus, 'Partially Paid');
  assert.equal(m1.finance.membershipStatus, 'Expiring Soon');
  const p1 = ledger.periodMap.get('p1');
  assert.equal(ledger.periodMap.get('p1').currentMemberId, 'M0100');
  assert.equal(p1.memberId, 'M0001', 'historical period snapshot stays immutable');
  const p2Enriched = ledger.periods.find((p) => p.id === 'p2');
  assert.equal(p2Enriched.finance.received, 500);
  assert.equal(p2Enriched.finance.due, 3500);
  assert.equal(p2Enriched.nextPeriod, null);
  assert.equal(ledger.periods.find((p) => p.id === 'p1').nextPeriod.id, 'p2');
  assert.equal(ledger.memberMap.get('m2').finance.membershipStatus, 'Upcoming');
  assert.equal(ledger.summary.totalMembers, 2);
  assert.equal(ledger.summary.totalFees, 9500);
  assert.equal(ledger.summary.netFees, 9500);
  assert.equal(ledger.summary.totalReceived, 1500);
  assert.equal(ledger.summary.pending, 8000);
  assert.equal(ledger.summary.pendingMembers, 2);
  assert.equal(ledger.summary.revenue, 1500);
  assert.deepEqual(ledger.payments.map((p) => p.id), ['pay1', 'pay2']);
});
