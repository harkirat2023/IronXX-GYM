import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeFirestore } from './helpers/fake-firestore.mjs';

const require = createRequire(import.meta.url);
const { createMembershipService } = require('../netlify/lib/membership-service.js');
const { buildFinancialLedger } = require('../netlify/lib/finance.js');
const { CONFIRMED_PLANS } = require('../scripts/seed-membership-plans.js');
const { reconcileFinancials } = require('../scripts/reconcile-financials.js');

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

function toList(store, collection) {
  return Object.entries(store[collection] || {}).map(([id, data]) => ({ id, ...data }));
}

function ledgerFor(db) {
  const store = db.dump();
  return buildFinancialLedger({
    members: toList(store, 'members'),
    periods: toList(store, 'membershipPeriods'),
    payments: toList(store, 'payments'),
    adjustments: toList(store, 'membershipAdjustments'),
    today: TODAY,
  });
}

async function expectError(promise, statusCode, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'MembershipError');
    assert.equal(err.statusCode, statusCode);
    assert.equal(err.code, code);
    return true;
  });
}

test('TASK 16 isolated acceptance scenario: canonical finance lifecycle from creation to waiver settlement with legacy preservation', async () => {
  const legacyPayment = {
    memberDocId: 'legacy1',
    memberId: 'M0001',
    memberName: 'Legacy Member',
    periodId: null,
    planName: '1 Month',
    startDate: '2026-10-01',
    expiryDate: '2026-10-30',
    amount: 1499,
    method: 'Cash',
    date: '2026-10-01',
    receiptNo: 'R-LEGACY-1499',
    paymentType: 'New Membership',
  };
  const legacyMember = {
    memberId: 'M0001',
    name: 'Legacy Member',
    phone: '9876500001',
    plan: '1 Month',
    startDate: '2026-10-01',
    expiryDate: '2026-10-30',
    joiningDate: '2026-10-01',
    totalFee: 1499,
    amountPaid: 1499,
    pendingBalance: 0,
  };
  const db = createFakeFirestore({
    seed: {
      plans: confirmedPlanSeed(),
      members: { legacy1: legacyMember },
      payments: { legacy_pay_1499: legacyPayment },
    },
  });
  let counter = 0;
  const service = createMembershipService({
    db,
    now: () => NOW,
    randomHex: () => {
      counter += 1;
      return `ef${String(counter).padStart(4, '0')}`;
    },
  });

  // 1. Create a new member on the confirmed 1 Month plan with no payment yet.
  const createKey = 'accept_create_0001';
  const created = await service.createMember({
    memberId: 'M0100',
    name: 'Acceptance Member',
    phone: '9876550100',
    planId: 'plan-1-month',
    startDate: TODAY,
    amountPaid: 0,
    paymentMethod: 'Cash',
    paymentDate: TODAY,
    idempotencyKey: createKey,
  });
  const memberDocId = created.memberDocId;
  const p1 = created.periodId;
  let store = db.dump();
  assert.equal(store.membershipPeriods[p1].amount, 1500, 'confirmed 1 Month price is ₹1,500');
  assert.equal(store.membershipPeriods[p1].expiryDate, '2027-01-19', 'inclusive 30-day expiry');
  assert.equal(store.membershipPeriods[p1].amountPaid, 0);
  assert.equal(store.membershipPeriods[p1].paymentStatus, 'Pending');
  assert.equal(store.members[memberDocId].memberId, 'M0100');
  assert.equal(store.members[memberDocId].membershipStatus, 'Active');
  assert.equal(db.count('payments'), 1, 'only the preserved legacy payment exists');
  assert.equal(store.memberIdIndex.M0100.memberDocId, memberDocId);

  let ledger = ledgerFor(db);
  assert.equal(ledger.members.length, 2, 'every member appears immediately after creation');
  assert.equal(ledger.periods.length, 1, 'one financial row exists for the unpaid period');
  let member = ledger.memberMap.get(memberDocId);
  assert.equal(member.finance.totalFee, 1500);
  assert.equal(member.finance.due, 1500);
  assert.equal(member.finance.paymentStatus, 'Pending');
  assert.equal(member.finance.membershipStatus, 'Active');
  assert.equal(ledger.periodMap.get(p1).finance.canGenerateReceipt, false);

  // Replaying the create key does not duplicate the member/period.
  const createReplay = await service.createMember({
    memberId: 'M0100', name: 'Acceptance Member', phone: '9876550100',
    planId: 'plan-1-month', startDate: TODAY, amountPaid: 0, paymentMethod: 'Cash',
    paymentDate: TODAY, idempotencyKey: createKey,
  });
  assert.equal(createReplay.idempotentReplay, true);
  assert.equal(db.count('members'), 2);
  assert.equal(db.count('membershipPeriods'), 1);

  // 2. First partial payment: raw persisted status stays Partial, UI label is Partially Paid.
  const pay1 = await service.recordPayment({
    memberDocId, periodId: p1, amount: 500, method: 'Cash', date: TODAY,
    notes: 'First installment', idempotencyKey: 'accept_pay_0001',
  });
  store = db.dump();
  assert.equal(store.membershipPeriods[p1].paymentStatus, 'Partial');
  assert.equal(store.membershipPeriods[p1].amountPaid, 500);
  assert.match(pay1.receiptNo, /^R/);
  ledger = ledgerFor(db);
  assert.equal(ledger.periodMap.get(p1).finance.paymentStatusRaw, 'Partial');
  assert.equal(ledger.periodMap.get(p1).finance.paymentStatus, 'Partially Paid');
  assert.equal(ledger.periodMap.get(p1).finance.canGenerateReceipt, false, 'no receipt before full settlement');
  assert.equal(ledger.summary.revenue, 1499 + 500);

  // 3. Renew onto the confirmed 3 Months plan starting the day after expiry, unpaid.
  const renew = await service.renewMembership({
    memberDocId,
    planId: 'plan-3-months',
    startDate: '2027-01-20',
    amountPaid: 0,
    paymentMethod: 'Cash',
    idempotencyKey: 'accept_renew_0001',
  });
  const p2 = renew.periodId;
  assert.equal(renew.paymentId, null, 'zero-payment renewal creates no payment document');
  assert.equal(renew.period.amount, 4000);
  assert.equal(renew.period.startDate, '2027-01-20');
  assert.equal(renew.period.expiryDate, '2027-04-19');
  assert.equal(renew.period.membershipStatus, 'Upcoming');
  store = db.dump();
  assert.equal(store.membershipPeriods[p2].paymentStatus, 'Pending');
  assert.equal(db.count('membershipPeriods'), 2);

  // Overlapping renewal is rejected without writes.
  const beforeOverlap = db.dump();
  await expectError(service.renewMembership({
    memberDocId, planId: 'plan-1-month', startDate: '2027-01-19', amountPaid: 0,
    idempotencyKey: 'accept_renew_overlap',
  }), 400, 'RENEWAL_START_BEFORE_EXPIRY');
  assert.deepEqual(db.dump(), beforeOverlap);

  // 4. Audited discount + two more payments settle period 1 as a consolidated receipt.
  const discount1 = await service.applyAdjustment({
    memberDocId, periodId: p1, type: 'Discount', amount: 100,
    reason: 'Repeat member offer', idempotencyKey: 'accept_adj_0001',
  });
  assert.equal(discount1.periodFinance.netFee, 1400);
  assert.equal(discount1.periodFinance.due, 900);
  await service.recordPayment({
    memberDocId, periodId: p1, amount: 400, method: 'UPI', date: TODAY,
    notes: 'Second installment', idempotencyKey: 'accept_pay_0002',
  });
  await service.recordPayment({
    memberDocId, periodId: p1, amount: 500, method: 'Card', date: TODAY,
    notes: 'Final installment', idempotencyKey: 'accept_pay_0003',
  });
  ledger = ledgerFor(db);
  const p1Fin = ledger.periodMap.get(p1).finance;
  assert.equal(p1Fin.netFee, 1400);
  assert.equal(p1Fin.received, 1400);
  assert.equal(p1Fin.due, 0);
  assert.equal(p1Fin.paymentStatusRaw, 'Paid');
  assert.equal(p1Fin.paymentStatus, 'Fully Paid');
  assert.equal(p1Fin.isSettled, true);
  assert.equal(p1Fin.isWaiverSettlement, false);
  assert.equal(p1Fin.receiptType, 'settlement');
  assert.equal(p1Fin.canGenerateReceipt, true);
  assert.equal(p1Fin.receiptNumber, `RX-${p1}`);
  assert.deepEqual(p1Fin.payments.map((p) => p.amount).sort((a, b) => a - b), [400, 500, 500]);
  assert.equal(ledger.summary.revenue, 1499 + 1400);
  assert.equal(ledger.summary.totalDiscount, 100);

  // 5. Member ID edit keeps the document ID and historical snapshots immutable.
  const renamed = await service.updateMemberId({
    memberDocId, memberId: 'M0777', idempotencyKey: 'accept_rename_0001',
  });
  assert.equal(renamed.previousMemberId, 'M0100');
  store = db.dump();
  assert.equal(store.members[memberDocId].memberId, 'M0777');
  assert.equal(store.memberIdIndex.M0100, undefined);
  assert.equal(store.memberIdIndex.M0777.memberDocId, memberDocId);
  assert.equal(store.membershipPeriods[p1].memberId, 'M0100');
  assert.equal(store.membershipPeriods[p2].memberId, 'M0100');
  for (const payment of Object.values(store.payments)) {
    if (payment.memberDocId === memberDocId) assert.equal(payment.memberId, 'M0100');
  }
  ledger = ledgerFor(db);
  assert.equal(ledger.memberMap.get(memberDocId).memberId, 'M0777');
  assert.equal(ledger.periodMap.get(p1).currentMemberId, 'M0777');
  assert.equal(ledger.periodMap.get(p1).memberId, 'M0100');

  // 6. Period 2 receives a payment under the renamed ID plus discount/waiver, then settles.
  await service.applyAdjustment({
    memberDocId, periodId: p2, type: 'Discount', amount: 500,
    reason: 'Renewal promotion', idempotencyKey: 'accept_adj_0002',
  });
  const renamedPayment = await service.recordPayment({
    memberDocId, periodId: p2, amount: 1000, method: 'UPI', date: TODAY,
    notes: 'Renewal part payment', idempotencyKey: 'accept_pay_0004',
  });
  store = db.dump();
  assert.equal(store.payments[renamedPayment.paymentId].memberId, 'M0777', 'new payments capture the current Member ID');
  assert.equal(store.membershipPeriods[p2].paymentStatus, 'Partial');
  assert.equal(store.membershipPeriods[p2].amountPaid, 1000);

  // 7. Add a future 1 Month period with no payment, then settle it by waiver only.
  const renew3 = await service.renewMembership({
    memberDocId,
    planId: 'plan-1-month',
    startDate: '2027-04-20',
    amountPaid: 0,
    paymentMethod: 'Cash',
    idempotencyKey: 'accept_renew_0002',
  });
  const p3 = renew3.periodId;
  assert.equal(renew3.period.expiryDate, '2027-05-19');
  assert.equal(renew3.period.amount, 1500);

  // An imported but unverified UPI record on period 3 is never revenue and does not reduce dues.
  await db.collection('payments').doc('unverified_upi_p3').set({
    memberDocId,
    memberId: 'M0777',
    memberName: 'Acceptance Member',
    periodId: p3,
    amount: 999,
    method: 'UPI',
    date: TODAY,
    status: 'Verification Pending',
    receiptNo: 'R-PENDING-999',
  });
  ledger = ledgerFor(db);
  assert.equal(ledger.periodMap.get(p3).finance.received, 0);
  assert.equal(ledger.periodMap.get(p3).finance.due, 1500);
  assert.equal(ledger.summary.revenue, 1499 + 1400 + 1000, 'unverified UPI is excluded');
  assert.equal(ledger.summary.pending, 1500 + 2500);

  // Waiver settles period 2 (money was received, so it is a consolidated settlement).
  const waiver2 = await service.applyAdjustment({
    memberDocId, periodId: p2, type: 'Waiver', amount: 2500,
    reason: 'Management approved goodwill', idempotencyKey: 'accept_adj_0003',
  });
  assert.equal(waiver2.periodFinance.netFee, 1000);
  assert.equal(waiver2.periodFinance.received, 1000);
  assert.equal(waiver2.periodFinance.due, 0);
  assert.equal(waiver2.periodFinance.isSettled, true);
  assert.equal(waiver2.periodFinance.isWaiverSettlement, false);
  assert.equal(waiver2.periodFinance.receiptNumber, `RX-${p2}`);
  ledger = ledgerFor(db);
  assert.equal(ledger.periodMap.get(p2).finance.receiptType, 'settlement');
  assert.equal(ledger.periodMap.get(p2).finance.canGenerateReceipt, true);
  assert.equal(ledger.periodMap.get(p2).finance.payments.length, 1);

  // Waiver-only settlement creates a statement number without any payment document.
  const paymentCountBeforeWaiver = db.count('payments');
  const waiver3 = await service.applyAdjustment({
    memberDocId, periodId: p3, type: 'Waiver', amount: 1500,
    reason: 'Scholarship waiver', idempotencyKey: 'accept_adj_0004',
  });
  assert.equal(waiver3.periodFinance.netFee, 0);
  assert.equal(waiver3.periodFinance.received, 0);
  assert.equal(waiver3.periodFinance.due, 0);
  assert.equal(waiver3.periodFinance.isSettled, true);
  assert.equal(waiver3.periodFinance.isWaiverSettlement, true);
  assert.equal(waiver3.periodFinance.receiptNumber, `RX-${p3}`);
  ledger = ledgerFor(db);
  assert.equal(ledger.periodMap.get(p3).finance.canGenerateReceipt, true);
  assert.equal(ledger.periodMap.get(p3).finance.receiptType, 'waiver');
  assert.equal(ledger.periodMap.get(p3).finance.payments.length, 0, 'unverified record is not itemized as received');
  assert.equal(db.count('payments'), paymentCountBeforeWaiver, 'waiver creates no payment document');

  // 8. Final canonical ledger snapshot and API guards.
  ledger = ledgerFor(db);
  member = ledger.memberMap.get(memberDocId);
  assert.equal(member.finance.totalFee, 7000);
  assert.equal(member.finance.discount, 600);
  assert.equal(member.finance.waiver, 4000);
  assert.equal(member.finance.netFee, 2400);
  assert.equal(member.finance.received, 2400);
  assert.equal(member.finance.due, 0);
  assert.equal(member.finance.paymentStatusRaw, 'Paid');
  assert.equal(member.finance.paymentStatus, 'Fully Paid');
  assert.equal(ledger.periodMap.get(p1).finance.receiptNumber, `RX-${p1}`);
  assert.equal(ledger.periodMap.get(p2).finance.receiptNumber, `RX-${p2}`);
  assert.equal(ledger.periodMap.get(p3).finance.receiptNumber, `RX-${p3}`);
  // Receipt numbers are stable across repeated ledger builds and never collide.
  assert.equal(ledgerFor(db).periodMap.get(p1).finance.receiptNumber, `RX-${p1}`);
  assert.equal(new Set([p1, p2, p3].map((id) => ledger.periodMap.get(id).finance.receiptNumber)).size, 3);

  assert.equal(ledger.memberMap.get('legacy1').finance.totalFee, 1499);
  assert.equal(ledger.memberMap.get('legacy1').finance.received, 1499);
  assert.equal(ledger.memberMap.get('legacy1').finance.due, 0);
  assert.equal(ledger.summary.totalFees, 8499);
  assert.equal(ledger.summary.totalReceived, 3899);
  assert.equal(ledger.summary.pending, 0);
  assert.equal(ledger.summary.revenue, 3899);
  assert.equal(ledger.summary.totalMembers, 2);
  assert.equal(ledger.summary.pendingMembers, 0);
  assert.equal(Object.keys(db.dump().membershipAdjustments).length, 4);
  assert.equal(db.dump()['receipts'], undefined, 'receipts are generated on demand in the browser, not auto-stored');

  // Overpayment after settlement is rejected atomically.
  const beforeOverpay = db.dump();
  await expectError(service.recordPayment({
    memberDocId, periodId: p1, amount: 1, method: 'Cash', date: TODAY,
    idempotencyKey: 'accept_pay_overpay',
  }), 400, 'PAYMENT_EXCEEDS_BALANCE');
  assert.deepEqual(db.dump(), beforeOverpay);

  // Replaying a payment key returns the original transaction and writes nothing.
  const payReplay = await service.recordPayment({
    memberDocId, periodId: p1, amount: 500, method: 'Cash', date: TODAY,
    notes: 'First installment', idempotencyKey: 'accept_pay_0001',
  });
  assert.equal(payReplay.idempotentReplay, true);
  assert.equal(payReplay.paymentId, pay1.paymentId);
  assert.deepEqual(db.dump(), beforeOverpay);

  // 9. Reconciliation apply run preserves legacy ₹1,499 records and all snapshots.
  const beforeReconcile = db.dump();
  const dry = await reconcileFinancials({ db, apply: false, now: new Date(NOW) });
  assert.deepEqual(db.dump(), beforeReconcile, 'dry run never writes');
  assert.deepEqual(dry.planChanges, []);
  assert.deepEqual(dry.memberSummaryChanges, []);
  assert.deepEqual(dry.periodDriftWarnings, []);
  const applied = await reconcileFinancials({ db, apply: true, now: new Date(NOW) });
  assert.equal(applied.mode, 'apply');
  assert.deepEqual(applied.planChanges, []);
  assert.deepEqual(applied.memberSummaryChanges, []);
  const afterReconcile = db.dump();
  assert.deepEqual(afterReconcile.members.legacy1, legacyMember, 'legacy member totals are not retroactively changed');
  assert.deepEqual(afterReconcile.payments.legacy_pay_1499, legacyPayment, 'legacy ₹1,499 payment snapshot is preserved');
  assert.equal(afterReconcile.membershipPeriods[p1].amount, 1500);
  assert.equal(afterReconcile.membershipPeriods[p2].amount, 4000);
  assert.equal(afterReconcile.membershipPeriods[p3].amount, 1500);
  for (const period of Object.values(afterReconcile.membershipPeriods)) {
    assert.notEqual(period.amount, 1499, 'new periods never use the legacy ₹1,499 price');
  }
});
