import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as esm from '../js/membership.js';

const require = createRequire(import.meta.url);
const cjs = require('../netlify/lib/membership.js');

test('todayInIst returns the Asia/Kolkata calendar date around midnight', () => {
  // 18:29:59 UTC = 23:59:59 IST on 21 Dec 2026
  assert.equal(cjs.todayInIst(Date.parse('2026-12-21T18:29:59Z')), '2026-12-21');
  // 18:30:00 UTC = 00:00:00 IST on 22 Dec 2026
  assert.equal(cjs.todayInIst(Date.parse('2026-12-21T18:30:00Z')), '2026-12-22');
  // 00:00:00 UTC = 05:30 IST same day
  assert.equal(cjs.todayInIst(Date.parse('2026-01-01T00:00:00Z')), '2026-01-01');
  // 2025-12-31 18:30 UTC is already New Year in India
  assert.equal(cjs.todayInIst(Date.parse('2025-12-31T18:30:00Z')), '2026-01-01');
  // Accepts Date objects and timestamps
  assert.equal(cjs.todayInIst(new Date('2026-06-15T10:00:00Z')), '2026-06-15');
  assert.equal(cjs.todayInIst('invalid'), '');
});

test('date-only validation rejects malformed and non-existent calendar dates', () => {
  assert.equal(cjs.isValidDateOnly('2026-12-21'), true);
  assert.equal(cjs.isValidDateOnly('2024-02-29'), true);
  assert.equal(cjs.isValidDateOnly('2026-02-29'), false);
  assert.equal(cjs.isValidDateOnly('2026-13-01'), false);
  assert.equal(cjs.isValidDateOnly('2026-04-31'), false);
  assert.equal(cjs.isValidDateOnly('2026-00-10'), false);
  assert.equal(cjs.isValidDateOnly('2026-1-1'), false);
  assert.equal(cjs.isValidDateOnly('2026-12-21T00:00:00Z'), false);
  assert.equal(cjs.isValidDateOnly(''), false);
  assert.equal(cjs.isValidDateOnly(null), false);
  assert.equal(cjs.isValidDateOnly(20261221), false);
});

test('addDaysIso uses pure UTC calendar arithmetic across month, year and leap boundaries', () => {
  assert.equal(cjs.addDaysIso('2026-12-21', 0), '2026-12-21');
  assert.equal(cjs.addDaysIso('2026-12-21', 1), '2026-12-22');
  assert.equal(cjs.addDaysIso('2026-12-31', 1), '2027-01-01');
  assert.equal(cjs.addDaysIso('2027-01-01', -1), '2026-12-31');
  assert.equal(cjs.addDaysIso('2026-01-31', 1), '2026-02-01');
  assert.equal(cjs.addDaysIso('2024-02-28', 1), '2024-02-29');
  assert.equal(cjs.addDaysIso('2024-02-28', 2), '2024-03-01');
  assert.equal(cjs.addDaysIso('2023-02-28', 1), '2023-03-01');
  assert.equal(cjs.addDaysIso('2024-12-31', 1), '2025-01-01');
  assert.equal(cjs.addDaysIso('bad', 1), '');
  assert.equal(cjs.addDaysIso('2026-01-01', 1.5), '');
});

test('inclusive expiry for 1-day, 30-day, 3/6/12-month plans', () => {
  // Inclusive: a 1-day membership starts and expires on the same date.
  assert.equal(cjs.calculateExpiryDate('2026-12-21', 1), '2026-12-21');
  // 30-day plan from 1 Jan 2026 is valid through 30 Jan 2026 (not 31 Jan).
  assert.equal(cjs.calculateExpiryDate('2026-01-01', 30), '2026-01-30');
  // 3-month / 90-day plan.
  assert.equal(cjs.calculateExpiryDate('2026-01-01', 90), '2026-03-31');
  // 6-month / 180-day plan.
  assert.equal(cjs.calculateExpiryDate('2026-01-01', 180), '2026-06-29');
  // 12-month / 365-day plan in a non-leap year ends 31 Dec.
  assert.equal(cjs.calculateExpiryDate('2026-01-01', 365), '2026-12-31');
  // 365-day plan starting in a leap year ends 30 Dec (366 days in the year).
  assert.equal(cjs.calculateExpiryDate('2024-01-01', 365), '2024-12-30');
  // 366-day leap-year plan.
  assert.equal(cjs.calculateExpiryDate('2024-01-01', 366), '2024-12-31');
});

test('inclusive expiry handles leap day and month-end starts', () => {
  // Leap-year February
  assert.equal(cjs.calculateExpiryDate('2024-02-29', 1), '2024-02-29');
  assert.equal(cjs.calculateExpiryDate('2024-02-29', 30), '2024-03-29');
  // Non-leap February
  assert.equal(cjs.calculateExpiryDate('2026-02-28', 1), '2026-02-28');
  assert.equal(cjs.calculateExpiryDate('2026-02-28', 30), '2026-03-29');
  // 30-day plan starting on 31 Jan: Feb has 28 days in 2026, so expiry is 1 Mar.
  assert.equal(cjs.calculateExpiryDate('2026-01-31', 30), '2026-03-01');
  // Same start in a leap year: 2024-02-29 is day 30.
  assert.equal(cjs.calculateExpiryDate('2024-01-31', 30), '2024-02-29');
  // Month-end crossing a year boundary.
  assert.equal(cjs.calculateExpiryDate('2026-12-31', 31), '2027-01-30');
  assert.equal(cjs.calculateExpiryDate('2026-12-31', 32), '2027-01-31');
});

test('invalid dates or durations are rejected by calculateExpiryDate', () => {
  for (const [start, days] of [
    ['2026-02-29', 30],
    ['not-a-date', 30],
    ['2026-01-01', 0],
    ['2026-01-01', -5],
    ['2026-01-01', 1.5],
    ['2026-01-01', '30'],
    ['2026-01-01', NaN],
    ['2026-01-01', 3651],
    ['', 30],
  ]) {
    assert.equal(cjs.calculateExpiryDate(start, days), '', `${start} / ${days}`);
  }
  assert.equal(cjs.calculateExpiryDate('2026-01-01', 3650), cjs.addDaysIso('2026-01-01', 3649));
});

test('daysRemaining and diffCalendarDays count inclusive calendar days', () => {
  assert.equal(cjs.diffCalendarDays('2026-12-21', '2026-12-21'), 0);
  assert.equal(cjs.diffCalendarDays('2026-12-21', '2026-12-31'), 10);
  assert.equal(cjs.diffCalendarDays('2026-12-31', '2027-01-01'), 1);
  assert.equal(cjs.diffCalendarDays('2024-02-28', '2024-03-01'), 2);
  assert.equal(cjs.diffCalendarDays('bad', '2026-01-01'), null);
  assert.equal(cjs.daysRemaining('2026-12-21', '2026-12-21'), 0);
  assert.equal(cjs.daysRemaining('2026-12-20', '2026-12-21'), -1);
  assert.equal(cjs.daysRemaining('2026-12-28', '2026-12-21'), 7);
});

test('live membership status boundaries: 0..7 days left is Expiring Soon, expiry day is still valid', () => {
  const today = '2026-12-21';
  const derive = (expiryDate, extra = {}) => cjs.deriveMembershipStatus({ expiryDate, today, ...extra });

  assert.equal(derive('2026-12-20'), 'Expired'); // expired yesterday
  assert.equal(derive('2020-01-01'), 'Expired'); // long expired
  assert.equal(derive('2026-12-21'), 'Expiring Soon'); // expires today = still valid (inclusive)
  assert.equal(derive('2026-12-22'), 'Expiring Soon'); // 1 day left
  assert.equal(derive('2026-12-27'), 'Expiring Soon'); // 6 days left
  assert.equal(derive('2026-12-28'), 'Expiring Soon'); // 7 days left
  assert.equal(derive('2026-12-29'), 'Active'); // 8 days left
  assert.equal(derive('2027-01-20'), 'Active'); // 30-day membership started today

  // Inactive flag overrides dates entirely
  assert.equal(derive('2027-06-01', { inactive: true }), 'Inactive');
  assert.equal(derive('2026-12-20', { inactive: true }), 'Inactive');
  // Missing/invalid expiry is Inactive (legacy record without dates)
  assert.equal(derive(''), 'Inactive');
  assert.equal(derive(null), 'Inactive');
  assert.equal(derive('2026-02-30'), 'Inactive');
});

test('member-level status respects legacy inactive flags and falls back to expiry dates', () => {
  const today = '2026-12-21';
  const base = { startDate: '2026-12-01', expiryDate: '2027-01-15' };
  assert.equal(cjs.deriveMemberStatus(base, today), 'Active');
  assert.equal(cjs.deriveMemberStatus({ ...base, inactive: true }, today), 'Inactive');
  assert.equal(cjs.deriveMemberStatus({ ...base, active: false }, today), 'Inactive');
  assert.equal(cjs.deriveMemberStatus({ ...base, status: 'Inactive' }, today), 'Inactive');
  assert.equal(cjs.deriveMemberStatus({ ...base, membershipStatus: 'Inactive' }, today), 'Inactive');
  assert.equal(cjs.deriveMemberStatus({ ...base, expiryDate: '2026-12-21' }, today), 'Expiring Soon');
  assert.equal(cjs.deriveMemberStatus({ ...base, expiryDate: '2026-12-15' }, today), 'Expired');
  assert.equal(cjs.deriveMemberStatus({ name: 'Legacy' }, today), 'Inactive');
  assert.equal(cjs.deriveMemberStatus(null, today), 'Inactive');
});

test('roundMoney and computePaymentStatus handle zero, partial and over-payment', () => {
  assert.equal(cjs.roundMoney(12.345), 12.35);
  assert.equal(cjs.roundMoney('1000.5'), 1000.5);
  assert.equal(Number.isNaN(cjs.roundMoney('abc')), true);
  assert.equal(cjs.computePaymentStatus(1000, 0), 'Pending');
  assert.equal(cjs.computePaymentStatus(0, 0), 'Paid');
  assert.equal(cjs.computePaymentStatus(1000, 0.01), 'Partial');
  assert.equal(cjs.computePaymentStatus(1000, 500), 'Partial');
  assert.equal(cjs.computePaymentStatus(1000, 999.99), 'Partial');
  assert.equal(cjs.computePaymentStatus(1000, 1000), 'Paid');
  assert.equal(cjs.computePaymentStatus(1000, 1200), 'Paid');
});

test('normalizePlanForMembership validates plan id, name, duration and price', () => {
  const valid = cjs.normalizePlanForMembership('plan30', {
    name: '  Monthly   Plan  ',
    days: 30,
    price: '1000',
    durationLabel: ' 1 Month ',
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.plan, {
    id: 'plan30',
    name: 'Monthly Plan',
    duration: 30,
    price: 1000,
    durationLabel: '1 Month',
  });

  const free = cjs.normalizePlanForMembership('free', { name: 'Trial', days: '7', price: 0 });
  assert.equal(free.ok, true);
  assert.equal(free.plan.duration, 7);
  assert.equal(free.plan.price, 0);
  assert.equal(free.plan.durationLabel, '');

  assert.equal(cjs.normalizePlanForMembership('', { name: 'X', days: 30, price: 100 }).code, 'PLAN_REQUIRED');
  assert.equal(cjs.normalizePlanForMembership('p', null).code, 'INVALID_PLAN');
  assert.equal(cjs.normalizePlanForMembership('p', { name: '  ', days: 30, price: 100 }).code, 'INVALID_PLAN');
  assert.equal(cjs.normalizePlanForMembership('p', { name: 'X', days: 0, price: 100 }).code, 'INVALID_DURATION');
  assert.equal(cjs.normalizePlanForMembership('p', { name: 'X', days: 1.5, price: 100 }).code, 'INVALID_DURATION');
  assert.equal(cjs.normalizePlanForMembership('p', { name: 'X', days: 3651, price: 100 }).code, 'INVALID_DURATION');
  assert.equal(cjs.normalizePlanForMembership('p', { name: 'X', days: 'thirty', price: 100 }).code, 'INVALID_DURATION');
  assert.equal(cjs.normalizePlanForMembership('p', { name: 'X', days: 30, price: -1 }).code, 'INVALID_PRICE');
  assert.equal(cjs.normalizePlanForMembership('p', { name: 'X', days: 30, price: 'abc' }).code, 'INVALID_PRICE');
  assert.equal(cjs.normalizePlanForMembership('p', { name: 'X', days: 30, price: 10000001 }).code, 'INVALID_PRICE');

  // Long values are truncated to schema limits.
  const long = cjs.normalizePlanForMembership('p', { name: 'N'.repeat(120), days: 30, price: 1, durationLabel: 'L'.repeat(100) });
  assert.equal(long.plan.name.length, 80);
  assert.equal(long.plan.durationLabel.length, 40);
});

test('suggestRenewalStartDate recommends the day after an active/expiring membership', () => {
  const today = '2026-12-21';
  assert.equal(cjs.suggestRenewalStartDate('2027-01-15', today), '2027-01-16');
  assert.equal(cjs.suggestRenewalStartDate('2026-12-21', today), '2026-12-22'); // still valid today
  assert.equal(cjs.suggestRenewalStartDate('2026-12-20', today), today); // expired
  assert.equal(cjs.suggestRenewalStartDate('2026-12-31', today), '2027-01-01');
  assert.equal(cjs.suggestRenewalStartDate('', today), today);
  assert.equal(cjs.suggestRenewalStartDate('bad', today), today);
  assert.equal(cjs.suggestRenewalStartDate('2027-01-15', 'bad'), '');
});

test('formatDisplayDate formats YYYY-MM-DD as DD-MM-YYYY', () => {
  assert.equal(cjs.formatDisplayDate('2026-12-21'), '21-12-2026');
  assert.equal(cjs.formatDisplayDate('bad'), '');
  assert.equal(cjs.formatDisplayDate(null), '');
});

test('buildMembershipPeriod produces the additive schema snapshot', () => {
  const plan = { id: 'p30', name: 'Monthly', duration: 30, price: 1000, durationLabel: '1 Month' };
  const period = cjs.buildMembershipPeriod({
    memberDocId: 'm1',
    memberId: 'M0001',
    plan,
    startDate: '2026-12-21',
    expiryDate: '2027-01-19',
    amount: 1000,
    amountPaid: 400,
    renewedFromPeriodId: 'oldPeriod',
    paymentIds: ['pay1'],
    createdAt: '2026-12-21T10:00:00.000Z',
    today: '2026-12-21',
  });
  assert.deepEqual(period, {
    memberDocId: 'm1',
    memberId: 'M0001',
    planId: 'p30',
    planName: 'Monthly',
    duration: 30,
    durationLabel: '1 Month',
    startDate: '2026-12-21',
    expiryDate: '2027-01-19',
    amount: 1000,
    amountPaid: 400,
    paymentStatus: 'Partial',
    membershipStatus: 'Active',
    paymentIds: ['pay1'],
    renewedFromPeriodId: 'oldPeriod',
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:00.000Z',
  });

  const noLabel = cjs.buildMembershipPeriod({
    memberDocId: 'm1',
    memberId: 'M0001',
    plan: { ...plan, durationLabel: '' },
    startDate: '2026-12-21',
    expiryDate: '2027-01-19',
    amount: 0,
    amountPaid: 0,
    createdAt: '2026-12-21T10:00:00.000Z',
    today: '2026-12-21',
  });
  assert.equal('durationLabel' in noLabel, false);
  assert.equal(noLabel.renewedFromPeriodId, null);
  assert.equal(noLabel.paymentStatus, 'Paid');
  assert.deepEqual(noLabel.paymentIds, []);
});

test('browser ES module mirrors backend membership rules (parity)', () => {
  assert.equal(esm.IST_TZ, cjs.IST_TZ);
  assert.equal(esm.EXPIRING_SOON_DAYS, cjs.EXPIRING_SOON_DAYS);
  assert.equal(esm.MIN_PLAN_DAYS, cjs.MIN_PLAN_DAYS);
  assert.equal(esm.MAX_PLAN_DAYS, cjs.MAX_PLAN_DAYS);

  const instants = [
    '2026-12-21T18:29:59Z',
    '2026-12-21T18:30:00Z',
    '2026-01-01T00:00:00Z',
    '2024-02-29T12:00:00Z',
  ];
  for (const instant of instants) {
    assert.equal(esm.todayInIst(Date.parse(instant)), cjs.todayInIst(Date.parse(instant)), instant);
  }

  const dates = ['2026-01-01', '2026-01-31', '2026-12-31', '2024-02-28', '2024-02-29', '2023-02-28', '2027-01-01'];
  for (const date of dates) {
    for (const days of [-2, -1, 0, 1, 29, 30, 89, 364, 3650]) {
      assert.equal(esm.addDaysIso(date, days), cjs.addDaysIso(date, days), `${date}+${days}`);
    }
    for (const dur of [1, 7, 30, 90, 180, 365, 366]) {
      assert.equal(esm.calculateExpiryDate(date, dur), cjs.calculateExpiryDate(date, dur), `${date}/${dur}`);
    }
  }

  for (const expiry of ['2026-12-20', '2026-12-21', '2026-12-28', '2026-12-29', '2027-03-01', '', 'bad']) {
    for (const inactive of [false, true]) {
      assert.equal(
        esm.deriveMembershipStatus({ startDate: '2026-12-01', expiryDate: expiry, inactive, today: '2026-12-21' }),
        cjs.deriveMembershipStatus({ startDate: '2026-12-01', expiryDate: expiry, inactive, today: '2026-12-21' }),
        `${expiry}/${inactive}`,
      );
    }
    assert.equal(esm.suggestRenewalStartDate(expiry, '2026-12-21'), cjs.suggestRenewalStartDate(expiry, '2026-12-21'), expiry);
    assert.equal(esm.daysRemaining(expiry, '2026-12-21'), cjs.daysRemaining(expiry, '2026-12-21'), expiry);
    assert.equal(esm.formatDisplayDate(expiry), cjs.formatDisplayDate(expiry), expiry);
  }

  for (const [amount, paid] of [[100, 0], [100, 50], [100, 100], [0, 0], [100, 150]]) {
    assert.equal(esm.computePaymentStatus(amount, paid), cjs.computePaymentStatus(amount, paid), `${amount}/${paid}`);
  }
  for (const value of [12.345, 100, '99.5', 'abc']) {
    assert.equal(Number.isNaN(esm.roundMoney(value)), Number.isNaN(cjs.roundMoney(value)), String(value));
    if (!Number.isNaN(cjs.roundMoney(value))) assert.equal(esm.roundMoney(value), cjs.roundMoney(value));
  }

  const planCases = [
    { name: 'Monthly', days: 30, price: 1000, durationLabel: '1 Month' },
    { name: ' ', days: 30, price: 100 },
    { name: 'X', days: 0, price: 100 },
    { name: 'X', days: 30, price: -5 },
    { name: 'Trial', days: '7', price: '0' },
  ];
  for (const data of planCases) {
    const a = esm.normalizePlanForMembership('p', data);
    const b = cjs.normalizePlanForMembership('p', data);
    assert.equal(a.ok, b.ok, JSON.stringify(data));
    assert.equal(a.code, b.code, JSON.stringify(data));
    if (a.ok && b.ok) assert.deepEqual(a.plan, b.plan, JSON.stringify(data));
  }
});
