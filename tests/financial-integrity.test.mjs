import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeFirestore } from './helpers/fake-firestore.mjs';

const require = createRequire(import.meta.url);
const { createMembershipService, MembershipError } = require('../netlify/lib/membership-service.js');
const { buildFinancialLedger, computePeriodFinance, computeMemberFinance } = require('../netlify/lib/finance.js');
const { CONFIRMED_PLANS } = require('../scripts/seed-membership-plans.js');
const { reconcileFinancials } = require('../scripts/reconcile-financials.js');
const recordAdjustmentFn = require('../netlify/functions/record-adjustment.js');

// 2026-12-21 15:30 IST
const NOW = Date.UTC(2026, 11, 21, 10, 0, 0);
const TODAY = '2026-12-21';

function confirmedPlanSeed() {
  const out = {};
  for (const plan of CONFIRMED_PLANS) {
    out[plan.id] = {
      name: plan.name,
      days: plan.days,
      price: plan.price,
      durationLabel: plan.name,
      active: true,
      order: plan.order,
    };
  }
  return out;
}

function setup({ seed = null, now = NOW } = {}) {
  const db = createFakeFirestore({ seed: seed || { plans: confirmedPlanSeed() } });
  let nowValue = now;
  let counter = 0;
  const service = createMembershipService({
    db,
    now: () => nowValue,
    randomHex: () => {
      counter += 1;
      return `cd${String(counter).padStart(4, '0')}`;
    },
  });
  return { db, service, setNow: (value) => { nowValue = value; } };
}

function memberInput(overrides = {}) {
  return {
    memberId: 'M0500',
    name: 'Integrity Member',
    phone: '9876550001',
    planId: 'plan-1-month',
    startDate: TODAY,
    amountPaid: 0,
    paymentMethod: 'Cash',
    paymentDate: TODAY,
    idempotencyKey: 'integrity_create_0001',
    ...overrides,
  };
}

async function expectError(promise, statusCode, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'MembershipError', `expected MembershipError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.statusCode, statusCode, `status for ${code}: ${err.message}`);
    assert.equal(err.code, code);
    return true;
  });
}

function ledgerFor(db) {
  const store = db.dump();
  const toList = (col) => Object.entries(store[col] || {}).map(([id, data]) => ({ id, ...data }));
  return buildFinancialLedger({
    members: toList('members'),
    periods: toList('membershipPeriods'),
    payments: toList('payments'),
    adjustments: toList('membershipAdjustments'),
    today: TODAY,
  });
}

test('applyAdjustment writes audited discount and waiver records, is idempotent, and never creates revenue', async () => {
  const { db, service } = setup();
  const created = await service.createMember(memberInput({ memberId: 'M0501', amountPaid: 0, idempotencyKey: 'adj_create_0001' }));
  const periodId = created.periodId;

  const discount = await service.applyAdjustment({
    memberDocId: created.memberDocId,
    periodId,
    type: 'Discount',
    amount: 200,
    reason: 'Festival offer',
    idempotencyKey: 'adj_key_0001',
  });
  assert.equal(discount.ok, true);
  assert.equal(discount.idempotentReplay, false);
  assert.equal(discount.adjustment.type, 'Discount');
  assert.equal(discount.adjustment.amount, 200);
  assert.equal(discount.adjustment.reason, 'Festival offer');
  assert.equal(discount.adjustment.lifecycleStatus, 'Active');
  assert.equal(discount.adjustment.createdByUid, null);
  assert.equal(discount.periodFinance.fee, 1500);
  assert.equal(discount.periodFinance.netFee, 1300);
  assert.equal(discount.periodFinance.due, 1300);
  assert.equal(discount.periodFinance.received, 0);
  assert.equal(discount.periodFinance.paymentStatusRaw, 'Pending');
  assert.equal(discount.periodFinance.receiptNumber, null);

  let store = db.dump();
  assert.equal(Object.keys(store.membershipAdjustments).length, 1);
  assert.equal(db.count('payments'), 0, 'adjustments never create payment documents');
  assert.equal(store.membershipPeriods[periodId].paymentStatus, 'Pending');
  assert.equal(store.members[created.memberDocId].totalFee, 1500);
  assert.equal(store.members[created.memberDocId].pendingBalance, 1300);

  // Idempotent replay returns the original audit record and writes nothing new.
  const snapshot = db.dump();
  const replay = await service.applyAdjustment({
    memberDocId: created.memberDocId,
    periodId,
    type: 'Discount',
    amount: 200,
    reason: 'Festival offer',
    idempotencyKey: 'adj_key_0001',
  });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.adjustmentId, discount.adjustmentId);
  assert.deepEqual(db.dump(), snapshot);

  // A waiver settles the remaining balance without money and issues only a
  // stable waiver settlement statement number.
  const waiver = await service.applyAdjustment({
    memberDocId: created.memberDocId,
    periodId,
    type: 'Waiver',
    amount: 1300,
    reason: 'Goodwill waiver',
    idempotencyKey: 'adj_key_0002',
  });
  assert.equal(waiver.periodFinance.netFee, 0);
  assert.equal(waiver.periodFinance.received, 0);
  assert.equal(waiver.periodFinance.due, 0);
  assert.equal(waiver.periodFinance.isSettled, true);
  assert.equal(waiver.periodFinance.isWaiverSettlement, true);
  assert.equal(waiver.periodFinance.paymentStatusRaw, 'Paid');
  assert.equal(waiver.periodFinance.receiptNumber, `RX-${periodId}`);
  store = db.dump();
  assert.equal(db.count('payments'), 0);
  assert.equal(store.members[created.memberDocId].pendingBalance, 0);

  // Once settled, no further adjustment is allowed.
  await expectError(service.applyAdjustment({
    memberDocId: created.memberDocId,
    periodId,
    type: 'Discount',
    amount: 1,
    reason: 'Too late',
    idempotencyKey: 'adj_key_0003',
  }), 400, 'PERIOD_SETTLED');

  const ledger = ledgerFor(db);
  assert.equal(ledger.summary.revenue, 0, 'discounts and waivers are never revenue');
  assert.equal(ledger.summary.totalReceived, 0);
  assert.equal(ledger.summary.totalDiscount, 200);
  assert.equal(ledger.summary.totalWaiver, 1300);
  assert.equal(ledger.summary.pending, 0);
});

test('applyAdjustment validates reason, type, balance caps, period ownership and rolls back on failure', async () => {
  const { db, service } = setup();
  const created = await service.createMember(memberInput({ memberId: 'M0502', amountPaid: 0, idempotencyKey: 'adj_create_0002' }));
  const other = await service.createMember(memberInput({ memberId: 'M0503', amountPaid: 0, idempotencyKey: 'adj_create_0003' }));
  const base = {
    memberDocId: created.memberDocId,
    periodId: created.periodId,
    type: 'Discount',
    amount: 100,
    reason: 'Valid reason',
    idempotencyKey: 'adj_bad_valid_1',
  };
  const before = db.dump();

  const cases = [
    [null, 400, 'INVALID_INPUT'],
    [{ ...base, revision: 1, reason: '' }, 400, 'INVALID_REASON'],
    [{ ...base, revision: 1, reason: '   ' }, 400, 'INVALID_REASON'],
    [{ ...base, revision: 1, type: 'Cashback' }, 400, 'INVALID_ADJUSTMENT_TYPE'],
    [{ ...base, revision: 1, amount: 0 }, 400, 'INVALID_AMOUNT'],
    [{ ...base, revision: 1, amount: -5 }, 400, 'INVALID_AMOUNT'],
    [{ ...base, revision: 1, amount: 1500.01 }, 400, 'ADJUSTMENT_EXCEEDS_BALANCE'],
    [{ ...base, revision: 1, periodId: other.periodId }, 404, 'PERIOD_NOT_FOUND'],
    [{ ...base, revision: 1, memberDocId: 'missing-member' }, 404, 'MEMBER_NOT_FOUND'],
    [{ ...base, revision: 1, idempotencyKey: 'short' }, 400, 'INVALID_IDEMPOTENCY_KEY'],
  ];
  for (const [input, status, code] of cases) {
    await expectError(service.applyAdjustment(input), status, code);
  }
  assert.deepEqual(db.dump(), before);

  // A first discount near the balance cap prevents an oversized second one,
  // and the rejected transaction leaves the first adjustment intact.
  await service.applyAdjustment({ ...base, amount: 1000, idempotencyKey: 'adj_cap_0001' });
  const afterFirst = db.dump();
  await expectError(service.applyAdjustment({
    ...base,
    amount: 501,
    idempotencyKey: 'adj_cap_0002',
  }), 400, 'ADJUSTMENT_EXCEEDS_BALANCE');
  assert.deepEqual(db.dump(), afterFirst);
  const cap = await service.applyAdjustment({
    ...base,
    amount: 500,
    idempotencyKey: 'adj_cap_0003',
  });
  assert.equal(cap.periodFinance.due, 0);
  assert.equal(cap.periodFinance.paymentStatusRaw, 'Paid');
});

test('recordPayment requires an exact outstanding period once periods exist and allocates only to that period', async () => {
  const { db, service } = setup();
  const created = await service.createMember(memberInput({ memberId: 'M0510', amountPaid: 0, idempotencyKey: 'alloc_create_0001' }));
  const renewal = await service.renewMembership({
    memberDocId: created.memberDocId,
    planId: 'plan-3-months',
    startDate: '2027-01-20',
    amountPaid: 0,
    paymentMethod: 'Cash',
    idempotencyKey: 'alloc_renew_0001',
  });
  assert.equal(renewal.period.expiryDate, '2027-04-19');
  assert.equal(renewal.paymentId, null);

  // Missing period ID is rejected (no implicit allocation to the current period).
  await expectError(service.recordPayment({
    memberDocId: created.memberDocId,
    amount: 500,
    method: 'Cash',
    date: TODAY,
    idempotencyKey: 'alloc_pay_missing',
  }), 400, 'PERIOD_REQUIRED');

  // Paying the first period updates only that period.
  const firstPay = await service.recordPayment({
    memberDocId: created.memberDocId,
    periodId: created.periodId,
    amount: 1500,
    method: 'UPI',
    date: TODAY,
    idempotencyKey: 'alloc_pay_0001',
  });
  assert.equal(firstPay.payment.periodId, created.periodId);
  assert.equal(firstPay.period.amountPaid, 1500);
  assert.equal(firstPay.period.paymentStatus, 'Paid');
  let store = db.dump();
  assert.equal(store.membershipPeriods[renewal.periodId].amountPaid, 0);
  assert.equal(store.membershipPeriods[renewal.periodId].paymentStatus, 'Pending');
  assert.equal(store.members[created.memberDocId].pendingBalance, 4000);

  // Overpayment against one period is rejected without writing.
  const beforeOverpay = db.dump();
  await expectError(service.recordPayment({
    memberDocId: created.memberDocId,
    periodId: renewal.periodId,
    amount: 4000.01,
    method: 'Cash',
    date: TODAY,
    idempotencyKey: 'alloc_pay_0002',
  }), 400, 'PAYMENT_EXCEEDS_BALANCE');
  assert.deepEqual(db.dump(), beforeOverpay);

  // A cycle-pending / unverified UPI payment attached to the period is not
  // revenue and does not reduce the outstanding balance.
  await db.collection('payments').doc('unverified_upi').set({
    memberDocId: created.memberDocId,
    memberId: 'M0510',
    memberName: 'Integrity Member',
    periodId: renewal.periodId,
    amount: 4000,
    method: 'UPI',
    date: TODAY,
    status: 'Verification Pending',
    receiptNo: 'R-PENDING-1',
  });
  const storedPeriod = db.dump().membershipPeriods[renewal.periodId];
  const pendingFinance = computePeriodFinance(storedPeriod, {
    payments: [{ id: 'unverified_upi', ...db.dump().payments.unverified_upi }],
    adjustments: [],
  });
  assert.equal(pendingFinance.received, 0);
  assert.equal(pendingFinance.due, 4000);

  const beforeSecondPay = db.dump();
  await expectError(service.recordPayment({
    memberDocId: created.memberDocId,
    periodId: renewal.periodId,
    amount: 4001,
    method: 'Cash',
    date: TODAY,
    idempotencyKey: 'alloc_pay_0003',
  }), 400, 'PAYMENT_EXCEEDS_BALANCE');
  assert.deepEqual(db.dump(), beforeSecondPay);

  const secondPay = await service.recordPayment({
    memberDocId: created.memberDocId,
    periodId: renewal.periodId,
    amount: 4000,
    method: 'Cash',
    date: TODAY,
    idempotencyKey: 'alloc_pay_0004',
  });
  assert.equal(secondPay.period.paymentStatus, 'Paid');
  const ledger = ledgerFor(db);
  assert.equal(ledger.summary.pending, 0);
  assert.equal(ledger.summary.totalReceived, 5500);
  assert.equal(ledger.summary.revenue, 5500, 'unverified UPI is excluded from revenue');
  assert.equal(ledger.periodMap.get(renewal.periodId).finance.received, 4000);
  assert.equal(ledger.periodMap.get(renewal.periodId).finance.receiptNumber, `RX-${renewal.periodId}`);
  assert.equal(ledger.periodMap.get(created.periodId).finance.receiptNumber, `RX-${created.periodId}`);
  assert.equal(ledger.periodMap.get(created.periodId).finance.receiptType, 'settlement');
  assert.doesNotMatch(ledger.periodMap.get(created.periodId).finance.receiptNumber, /^R-/);
});

test('first renewal of a legacy member preserves the agreed baseline and accepts explicit legacy balance payments', async () => {
  const { db, service } = setup({
    seed: {
      plans: confirmedPlanSeed(),
      members: {
        legacy1: {
          memberId: 'M0001',
          name: 'Legacy Member',
          phone: '9876500001',
          plan: '1 Month',
          startDate: '2026-10-01',
          expiryDate: '2026-10-30',
          totalFee: 1499,
          amountPaid: 999,
          pendingBalance: 500,
          joiningDate: '2026-10-01',
        },
      },
    },
  });

  const renewal = await service.renewMembership({
    memberDocId: 'legacy1',
    planId: 'plan-1-month',
    startDate: TODAY,
    amountPaid: 0,
    paymentMethod: 'Cash',
    idempotencyKey: 'legacy_renew_0001',
  });
  assert.equal(renewal.period.amount, 1500);
  assert.equal(renewal.period.amountPaid, 0);
  assert.equal(renewal.period.expiryDate, '2027-01-19');
  let store = db.dump();
  assert.deepEqual(store.members.legacy1.legacyBaseline, { totalFee: 1499, amountPaid: 999 });
  assert.equal(store.members.legacy1.totalFee, 2999);
  assert.equal(store.members.legacy1.amountPaid, 999);
  assert.equal(store.members.legacy1.pendingBalance, 2000);
  assert.equal(db.count('membershipPeriods'), 1);

  // Without the explicit legacy target, payment must select the exact period.
  await expectError(service.recordPayment({
    memberDocId: 'legacy1',
    amount: 500,
    method: 'Cash',
    date: TODAY,
    idempotencyKey: 'legacy_pay_missing',
  }), 400, 'PERIOD_REQUIRED');

  const baselinePay = await service.recordPayment({
    memberDocId: 'legacy1',
    legacyBaseline: true,
    amount: 500,
    method: 'Cash',
    date: TODAY,
    notes: 'Old dues',
    idempotencyKey: 'legacy_pay_0001',
  });
  assert.equal(baselinePay.payment.periodId, null);
  assert.equal(baselinePay.payment.paymentType, 'Legacy Balance Payment');
  assert.equal(baselinePay.payment.amount, 500);
  store = db.dump();
  assert.deepEqual(store.members.legacy1.legacyBaseline, { totalFee: 1499, amountPaid: 1499 });
  assert.equal(store.members.legacy1.amountPaid, 1499);
  assert.equal(store.members.legacy1.pendingBalance, 1500);
  assert.equal(store.membershipPeriods[renewal.periodId].amountPaid, 0);
  assert.equal(store.membershipPeriods[renewal.periodId].paymentStatus, 'Pending');

  // Baseline is settled: a further explicit baseline payment is rejected.
  await expectError(service.recordPayment({
    memberDocId: 'legacy1',
    legacyBaseline: true,
    amount: 1,
    method: 'Cash',
    date: TODAY,
    idempotencyKey: 'legacy_pay_0002',
  }), 400, 'PAYMENT_EXCEEDS_BALANCE');
  await expectError(service.recordPayment({
    memberDocId: 'legacy1',
    legacyBaseline: true,
    periodId: renewal.periodId,
    amount: 100,
    method: 'Cash',
    date: TODAY,
    idempotencyKey: 'legacy_pay_0003',
  }), 400, 'INVALID_INPUT');

  const periodPay = await service.recordPayment({
    memberDocId: 'legacy1',
    periodId: renewal.periodId,
    amount: 1500,
    method: 'UPI',
    date: TODAY,
    idempotencyKey: 'legacy_pay_0004',
  });
  assert.equal(periodPay.period.paymentStatus, 'Paid');
  store = db.dump();
  assert.equal(store.members.legacy1.pendingBalance, 0);
  assert.equal(store.members.legacy1.totalFee, 2999);
  assert.equal(store.members.legacy1.amountPaid, 2999);

  const ledger = ledgerFor(db);
  assert.equal(ledger.summary.totalFees, 2999);
  assert.equal(ledger.summary.totalReceived, 2999);
  assert.equal(ledger.summary.revenue, 2000, 'legacy preserved amountPaid is not new revenue');
  assert.equal(ledger.summary.pending, 0);
});

test('renewals reject overlapping scheduled periods and duplicate keys cannot create duplicate periods', async () => {
  const { db, service } = setup();
  const created = await service.createMember(memberInput({ memberId: 'M0520', amountPaid: 0, idempotencyKey: 'overlap_create_0001' }));

  const first = await service.renewMembership({
    memberDocId: created.memberDocId,
    planId: 'plan-1-month',
    startDate: '2027-01-20',
    amountPaid: 0,
    idempotencyKey: 'overlap_renew_0001',
  });
  assert.equal(first.period.expiryDate, '2027-02-18');
  const before = db.dump();

  await expectError(service.renewMembership({
    memberDocId: created.memberDocId,
    planId: 'plan-1-month',
    startDate: '2027-02-18',
    amountPaid: 0,
    idempotencyKey: 'overlap_renew_0002',
  }), 400, 'RENEWAL_START_BEFORE_EXPIRY');
  assert.deepEqual(db.dump(), before);

  // Replay of the first key returns the stored result with no extra period.
  const replay = await service.renewMembership({
    memberDocId: created.memberDocId,
    planId: 'plan-1-month',
    startDate: '2027-01-20',
    amountPaid: 0,
    idempotencyKey: 'overlap_renew_0001',
  });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.periodId, first.periodId);
  assert.deepEqual(db.dump(), before);

  // Defensive overlap guard: an inactive member may pick any date from today,
  // so a date that falls inside an existing scheduled period must be rejected
  // by the transaction's overlap check with no writes.
  const beforeOverlap = db.dump();
  const originalMember = beforeOverlap.members[created.memberDocId];
  await db.collection('members').doc(created.memberDocId).set({
    ...originalMember,
    inactive: true,
    expiryDate: '2026-10-01',
    latestScheduledExpiry: null,
    latestScheduledPeriodId: null,
  });
  const inactiveSnapshot = db.dump();
  await expectError(service.renewMembership({
    memberDocId: created.memberDocId,
    planId: 'plan-1-month',
    startDate: '2027-02-18',
    amountPaid: 0,
    idempotencyKey: 'overlap_renew_0003',
  }), 400, 'RENEWAL_OVERLAP');
  assert.deepEqual(db.dump(), inactiveSnapshot);
  await db.collection('members').doc(created.memberDocId).set(originalMember);
  assert.deepEqual(db.dump(), beforeOverlap);
});

test('editing Member ID keeps immutable doc/period/payment history while displaying the current Member ID', async () => {
  const { db, service } = setup();
  const created = await service.createMember(memberInput({
    memberId: 'M0530',
    amountPaid: 500,
    idempotencyKey: 'rename_create_0001',
  }));
  const renaming = await service.updateMemberId({
    memberDocId: created.memberDocId,
    memberId: 'M0999',
    idempotencyKey: 'rename_key_0001',
  });
  assert.equal(renaming.previousMemberId, 'M0530');
  assert.equal(renaming.memberId, 'M0999');

  let store = db.dump();
  assert.equal(store.members[created.memberDocId].memberId, 'M0999');
  assert.equal(store.memberIdIndex.M0530, undefined);
  assert.equal(store.memberIdIndex.M0999.memberDocId, created.memberDocId);
  assert.equal(store.membershipPeriods[created.periodId].memberId, 'M0530', 'period snapshot is immutable');
  assert.equal(store.payments[created.paymentId].memberId, 'M0530', 'payment snapshot is immutable');

  const ledger = ledgerFor(db);
  assert.equal(ledger.memberMap.get(created.memberDocId).memberId, 'M0999');
  assert.equal(ledger.periodMap.get(created.periodId).currentMemberId, 'M0999');
  assert.equal(ledger.periodMap.get(created.periodId).memberId, 'M0530');
  assert.equal(ledger.periodMap.get(created.periodId).currentMemberName, 'Integrity Member');

  // New payments capture the current Member ID.
  const payment = await service.recordPayment({
    memberDocId: created.memberDocId,
    periodId: created.periodId,
    amount: 1000,
    method: 'Cash',
    date: TODAY,
    idempotencyKey: 'rename_pay_0001',
  });
  store = db.dump();
  assert.equal(store.payments[payment.paymentId].memberId, 'M0999');
  assert.equal(store.membershipPeriods[created.periodId].memberId, 'M0530');
  assert.equal(store.members[created.memberDocId].memberId, 'M0999');

  // Renaming onto an existing Member ID is rejected atomically.
  await service.createMember(memberInput({ memberId: 'M0531', amountPaid: 0, idempotencyKey: 'rename_create_0002' }));
  const beforeDuplicate = db.dump();
  await expectError(service.updateMemberId({
    memberDocId: created.memberDocId,
    memberId: 'M0531',
    idempotencyKey: 'rename_key_0002',
  }), 409, 'MEMBER_ID_EXISTS');
  assert.deepEqual(db.dump(), beforeDuplicate);
});

test('reconciliation is dry-run by default, reports drift, and --apply only fixes plan price and member summary fields', async () => {
  const newPeriod = {
    memberDocId: 'legacy1',
    memberId: 'M0001',
    planName: '1 Month',
    startDate: '2026-12-21',
    expiryDate: '2027-01-19',
    duration: 30,
    amount: 1500,
    amountPaid: 0,
    paymentStatus: 'Paid', // intentionally drifted
    paymentIds: [],
  };
  const legacyPayment = {
    memberDocId: 'legacy1',
    memberId: 'M0001',
    memberName: 'Legacy Member',
    periodId: null,
    amount: 1499,
    method: 'Cash',
    date: '2026-10-01',
    receiptNo: 'R-LEGACY-1',
    paymentType: 'New Membership',
  };
  const db = createFakeFirestore({
    seed: {
      plans: {
        'plan-1-month': { name: '1 Month', days: 30, price: 1499, active: true },
        'plan-3-months': { name: '3 Months', days: 90, price: 4000, active: true },
      },
      members: {
        legacy1: {
          memberId: 'M0001',
          name: 'Legacy Member',
          phone: '9876500001',
          plan: '1 Month',
          startDate: '2026-12-21',
          expiryDate: '2027-01-19',
          totalFee: 5499,
          amountPaid: 1499,
          pendingBalance: 4000,
          legacyBaseline: { totalFee: 1499, amountPaid: 1499 },
        },
      },
      membershipPeriods: { newPeriod },
      payments: { legacyPay: legacyPayment },
      membershipAdjustments: {},
    },
  });
  const before = db.dump();

  const dry = await reconcileFinancials({ db, apply: false, now: new Date(NOW) });
  assert.equal(dry.mode, 'dry-run');
  assert.equal(dry.writesPerformed, false);
  assert.deepEqual(db.dump(), before, 'dry-run must never write');

  const planChange = dry.planChanges.find((c) => c.id === 'plan-1-month');
  assert.equal(planChange.action, 'would-update-price');
  assert.equal(planChange.fromPrice, 1499);
  assert.equal(planChange.toPrice, 1500);
  assert.equal(dry.planChanges.find((c) => c.id === 'plan-3-months'), undefined);
  assert.equal(dry.planChanges.find((c) => c.id === 'plan-6-months').action, 'missing-plan-not-created');

  const summaryChange = dry.memberSummaryChanges.find((c) => c.memberDocId === 'legacy1');
  assert.equal(summaryChange.action, 'would-update-member-summary');
  assert.deepEqual(summaryChange.changes, {
    totalFee: { from: 5499, to: 2999 },
    pendingBalance: { from: 4000, to: 1500 },
  });
  const drift = dry.periodDriftWarnings.find((w) => w.periodId === 'newPeriod');
  assert.equal(drift.stored.paymentStatus, 'Paid');
  assert.equal(drift.canonical.paymentStatus, 'Pending');

  const applied = await reconcileFinancials({ db, apply: true, now: new Date(NOW) });
  assert.equal(applied.mode, 'apply');
  assert.equal(applied.writesPerformed, true);
  const after = db.dump();
  assert.equal(after.plans['plan-1-month'].price, 1500);
  assert.equal(after.plans['plan-3-months'].price, 4000);
  assert.equal(after.plans['plan-6-months'], undefined, 'missing plans are never created');
  assert.equal(after.members.legacy1.totalFee, 2999);
  assert.equal(after.members.legacy1.amountPaid, 1499);
  assert.equal(after.members.legacy1.pendingBalance, 1500);
  assert.deepEqual(after.membershipPeriods.newPeriod, newPeriod, 'historical period untouched');
  assert.deepEqual(after.payments.legacyPay, legacyPayment, 'legacy ₹1499 payment untouched');
  assert.equal(Object.keys(after.membershipPeriods).length, 1);
  assert.equal(Object.keys(after.payments).length, 1);
});

test('record-adjustment endpoint is owner-only and records the authenticated owner uid', async () => {
  const db = createFakeFirestore({ seed: { plans: confirmedPlanSeed() } });
  const service = createMembershipService({ db, now: () => NOW });
  const created = await service.createMember(memberInput({ memberId: 'M0540', amountPaid: 0, idempotencyKey: 'handler_create_0001' }));
  const OWNER_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJvd25lciI6dHJ1ZX0.signaturevalue123456';
  const STAFF_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJvd25lciI6ZmFsc2V9.signaturevalue654321';
  const handler = recordAdjustmentFn.createHandler({
    getAuth: () => ({}),
    getDb: () => db,
    verifyIdToken: async (_auth, token) => {
      if (token === OWNER_TOKEN) return { owner: true, user_id: 'owner-uid-1' };
      if (token === STAFF_TOKEN) return { owner: false, user_id: 'staff-uid' };
      throw new Error('invalid');
    },
  });
  const event = (token, body) => ({
    httpMethod: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const body = {
    memberDocId: created.memberDocId,
    periodId: created.periodId,
    type: 'Discount',
    amount: 100,
    reason: 'Owner approved',
    idempotencyKey: 'handler_adj_0001',
  };

  const forbidden = await handler(event(STAFF_TOKEN, body));
  assert.equal(forbidden.statusCode, 403);
  assert.equal(db.count('membershipAdjustments'), 0);

  const ok = await handler(event(OWNER_TOKEN, body));
  assert.equal(ok.statusCode, 200);
  const parsed = JSON.parse(ok.body);
  assert.equal(parsed.ok, true);
  assert.equal(db.dump().membershipAdjustments[parsed.adjustmentId].createdByUid, 'owner-uid-1');
});
