import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeFirestore } from './helpers/fake-firestore.mjs';

const require = createRequire(import.meta.url);
const {
  createMembershipService,
  MembershipError,
  nextMemberIdFromMembers,
  cleanSingleLine,
  cleanMultiline,
  PAYMENT_METHODS,
} = require('../netlify/lib/membership-service.js');
const { deriveMemberStatus, calculateExpiryDate } = require('../netlify/lib/membership.js');

// 2026-12-21 15:30 IST
const NOW = Date.UTC(2026, 11, 21, 10, 0, 0);

function planSeed() {
  return {
    p30: { name: 'Monthly', days: 30, price: 1000, durationLabel: '1 Month', active: true },
    p90: { name: 'Quarterly', days: 90, price: 2700, durationLabel: '3 Months', active: true },
    p180: { name: 'Half Yearly', days: 180, price: 5000, durationLabel: '6 Months', active: true },
    p365: { name: 'Annual', days: 365, price: 9000, durationLabel: '12 Months', active: true },
    p0: { name: 'Free Trial', days: 7, price: 0, active: true },
    pbad: { name: 'Broken Plan', days: 0, price: 500 },
  };
}

function legacyMember(overrides = {}) {
  return {
    memberId: 'M0001',
    name: 'Legacy Member',
    phone: '9876500001',
    plan: 'Monthly',
    planId: 'p30',
    startDate: '2026-11-21',
    expiryDate: '2026-12-20',
    totalFee: 1000,
    amountPaid: 1000,
    pendingBalance: 0,
    joiningDate: '2026-11-21',
    createdAt: '2026-11-21T10:00:00.000Z',
    updatedAt: '2026-11-21T10:00:00.000Z',
    ...overrides,
  };
}

function setup({ seed = null, now = NOW } = {}) {
  const db = createFakeFirestore({
    seed: seed || { plans: planSeed() },
  });
  let nowValue = now;
  let receiptCounter = 0;
  const service = createMembershipService({
    db,
    now: () => nowValue,
    randomHex: () => {
      receiptCounter += 1;
      return `ab${String(receiptCounter).padStart(4, '0')}`;
    },
  });
  return {
    db,
    service,
    setNow: (value) => { nowValue = value; },
  };
}

function createInput(overrides = {}) {
  return {
    memberId: 'M0100',
    name: 'Test Member',
    phone: '9876543210',
    gender: 'Male',
    planId: 'p30',
    startDate: '2026-12-21',
    amountPaid: 1000,
    paymentMethod: 'UPI',
    paymentDate: '2026-12-21',
    idempotencyKey: 'create_key_0001',
    ...overrides,
  };
}

async function expectError(promise, statusCode, code, check) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'MembershipError', `expected MembershipError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.statusCode, statusCode, `status for ${code}: ${err.message}`);
    assert.equal(err.code, code);
    assert.equal(typeof err.message, 'string');
    assert.equal(err.message.length > 0, true);
    if (check) check(err);
    return true;
  });
}

test('createMember creates member, first period, payment, index and idempotency record atomically', async () => {
  const { db, service } = setup();
  const res = await service.createMember(createInput({
    name: '  Test <b>Member</b>  ',
    fatherName: 'Father',
    gender: 'Male',
    dob: '1995-05-10',
    joiningDate: '2026-12-21',
    address: 'Batala, Punjab',
    notes: 'First <script> note',
    totalFee: undefined,
  }));

  assert.equal(res.ok, true);
  assert.equal(res.idempotentReplay, false);
  assert.equal(res.memberId, 'M0100');
  assert.equal(res.memberDocId, 'auto_members_1');
  assert.equal(res.periodId, 'auto_membershipPeriods_1');
  assert.equal(res.paymentId, 'auto_payments_1');
  assert.match(res.receiptNo, /^R/);

  const store = db.dump();
  assert.equal(db.count('members'), 1);
  assert.equal(db.count('membershipPeriods'), 1);
  assert.equal(db.count('payments'), 1);
  assert.equal(db.count('memberIdIndex'), 1);
  assert.equal(db.count('membershipOperationKeys'), 1);

  const member = store.members[res.memberDocId];
  assert.equal(member.memberId, 'M0100');
  assert.equal(member.name, 'Test bMember/b'); // angle brackets stripped by sanitizer
  assert.equal(member.phone, '+919876543210');
  assert.equal(member.plan, 'Monthly');
  assert.equal(member.planId, 'p30');
  assert.equal(member.startDate, '2026-12-21');
  assert.equal(member.expiryDate, '2027-01-19'); // inclusive 30-day period
  assert.equal(member.totalFee, 1000);
  assert.equal(member.amountPaid, 1000);
  assert.equal(member.pendingBalance, 0);
  assert.equal(member.currentPeriodId, res.periodId);
  assert.equal(member.membershipStatus, 'Active');
  assert.equal(member.createdAt, '2026-12-21T10:00:00.000Z');
  assert.equal('inactive' in member, false);

  const period = store.membershipPeriods[res.periodId];
  assert.deepEqual(period, {
    memberDocId: res.memberDocId,
    memberId: 'M0100',
    planId: 'p30',
    planName: 'Monthly',
    duration: 30,
    durationLabel: '1 Month',
    startDate: '2026-12-21',
    expiryDate: '2027-01-19',
    amount: 1000,
    amountPaid: 1000,
    paymentStatus: 'Paid',
    membershipStatus: 'Active',
    paymentIds: [res.paymentId],
    renewedFromPeriodId: null,
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:00.000Z',
  });

  const payment = store.payments[res.paymentId];
  assert.equal(payment.memberDocId, res.memberDocId);
  assert.equal(payment.memberId, 'M0100');
  assert.equal(payment.memberName, 'Test bMember/b');
  assert.equal(payment.amount, 1000);
  assert.equal(payment.method, 'UPI');
  assert.equal(payment.date, '2026-12-21');
  assert.equal(payment.receiptNo, res.receiptNo);
  assert.equal(payment.periodId, res.periodId);
  assert.equal(payment.planId, 'p30');
  assert.equal(payment.planName, 'Monthly');
  assert.equal(payment.startDate, '2026-12-21');
  assert.equal(payment.expiryDate, '2027-01-19');
  assert.equal(payment.paymentType, 'New Membership');
  assert.equal(payment.notes, 'New membership – Monthly');

  assert.deepEqual(store.memberIdIndex.M0100, {
    memberDocId: res.memberDocId,
    memberId: 'M0100',
    createdAt: '2026-12-21T10:00:00.000Z',
  });

  const opDocs = Object.values(store.membershipOperationKeys);
  assert.equal(opDocs.length, 1);
  assert.equal(opDocs[0].scope, 'create-member');
  assert.equal(opDocs[0].result.memberDocId, res.memberDocId);
  assert.equal('create_key_0001' in store.membershipOperationKeys, false); // hashed key, not raw
});

test('createMember with no payment records Pending period and no payment document', async () => {
  const { db, service } = setup();
  const res = await service.createMember(createInput({
    memberId: 'M0101',
    amountPaid: 0,
    paymentMethod: undefined,
    paymentDate: '',
    idempotencyKey: 'create_key_0002',
  }));

  assert.equal(res.paymentId, null);
  assert.equal(res.receiptNo, null);
  assert.equal(res.payment, null);
  const store = db.dump();
  assert.equal(db.count('payments'), 0);
  assert.equal(store.members[res.memberDocId].amountPaid, 0);
  assert.equal(store.members[res.memberDocId].totalFee, 1000);
  assert.equal(store.members[res.memberDocId].pendingBalance, 1000);
  assert.equal(store.membershipPeriods[res.periodId].amountPaid, 0);
  assert.equal(store.membershipPeriods[res.periodId].paymentStatus, 'Pending');
  assert.deepEqual(store.membershipPeriods[res.periodId].paymentIds, []);
});

test('createMember supports partial payment, plan-price snapshots, free plan and duration snapshots', async () => {
  const { db, service } = setup();
  const partial = await service.createMember(createInput({
    memberId: 'M0102',
    amountPaid: 300,
    idempotencyKey: 'create_key_0003',
  }));
  let store = db.dump();
  assert.equal(store.members[partial.memberDocId].totalFee, 1000);
  assert.equal(store.members[partial.memberDocId].amountPaid, 300);
  assert.equal(store.members[partial.memberDocId].pendingBalance, 700);
  assert.equal(store.membershipPeriods[partial.periodId].amount, 1000);
  assert.equal(store.membershipPeriods[partial.periodId].amountPaid, 300);
  assert.equal(store.membershipPeriods[partial.periodId].paymentStatus, 'Partial');
  assert.equal(store.payments[partial.paymentId].amount, 300);

  const free = await service.createMember(createInput({
    memberId: 'M0103',
    planId: 'p0',
    startDate: '2026-12-21',
    amountPaid: 0,
    idempotencyKey: 'create_key_0004',
  }));
  store = db.dump();
  assert.equal(store.members[free.memberDocId].totalFee, 0);
  assert.equal(store.members[free.memberDocId].pendingBalance, 0);
  assert.equal(store.members[free.memberDocId].expiryDate, '2026-12-27'); // 7 inclusive days
  assert.equal(store.membershipPeriods[free.periodId].paymentStatus, 'Paid');
  assert.equal(free.paymentId, null);

  // Plan price/name changes do not rewrite existing period history.
  await db.collection('plans').doc('p30').set({ name: 'Monthly Plus', days: 30, price: 1500 });
  store = db.dump();
  assert.equal(store.membershipPeriods[partial.periodId].amount, 1000);
  assert.equal(store.membershipPeriods[partial.periodId].planName, 'Monthly');
  const beforeCount = db.count('membershipPeriods');
  const newest = await service.createMember(createInput({
    memberId: 'M0104',
    amountPaid: 0,
    idempotencyKey: 'create_key_0005',
  }));
  assert.equal(db.count('membershipPeriods'), beforeCount + 1);
  const latest = db.dump().membershipPeriods[newest.periodId];
  assert.equal(latest.planName, 'Monthly Plus');
  assert.equal(latest.amount, 1500);
});

test('createMember rejects invalid input and leaves the database untouched', async () => {
  const { db, service } = setup({ seed: { plans: planSeed(), members: { legacy1: legacyMember() } } });
  const before = db.dump();

  const cases = [
    [null, 400, 'INVALID_INPUT'],
    [[], 400, 'INVALID_INPUT'],
    [{ ...createInput(), memberId: '' }, 400, 'INVALID_MEMBER_ID'],
    [{ ...createInput(), memberId: 'bad id' }, 400, 'INVALID_MEMBER_ID'],
    [{ ...createInput(), memberId: 'bad/id' }, 400, 'INVALID_MEMBER_ID'],
    [{ ...createInput(), memberId: 'M'.repeat(33) }, 400, 'INVALID_MEMBER_ID'],
    [{ ...createInput(), memberId: 'M0100', planId: 'missing-plan' }, 404, 'PLAN_NOT_FOUND'],
    [{ ...createInput(), memberId: 'M0100', planId: 'bad/id' }, 400, 'INVALID_INPUT'],
    [{ ...createInput(), memberId: 'M0100', planId: 'pbad' }, 400, 'INVALID_DURATION'],
    [{ ...createInput(), memberId: 'M0100', name: ' A ' }, 400, 'INVALID_NAME'],
    [{ ...createInput(), memberId: 'M0100', phone: '123' }, 400, 'INVALID_PHONE'],
    [{ ...createInput(), memberId: 'M0100', startDate: '2026-02-30' }, 400, 'INVALID_DATE'],
    [{ ...createInput(), memberId: 'M0100', startDate: '1980-01-01' }, 400, 'INVALID_DATE'],
    [{ ...createInput(), memberId: 'M0100', dob: '2026-13-01' }, 400, 'INVALID_DATE'],
    [{ ...createInput(), memberId: 'M0100', joiningDate: 'bad' }, 400, 'INVALID_DATE'],
    [{ ...createInput(), memberId: 'M0100', paymentDate: '2026-04-31' }, 400, 'INVALID_DATE'],
    [{ ...createInput(), memberId: 'M0100', totalFee: -1 }, 400, 'INVALID_AMOUNT'],
    [{ ...createInput(), memberId: 'M0100', totalFee: 10000001 }, 400, 'INVALID_AMOUNT'],
    [{ ...createInput(), memberId: 'M0100', amountPaid: -5 }, 400, 'INVALID_AMOUNT'],
    [{ ...createInput(), memberId: 'M0100', totalFee: 500, amountPaid: 600 }, 409, 'PLAN_PRICE_CHANGED'],
    [{ ...createInput(), memberId: 'M0100', paymentMethod: 'Bitcoin' }, 400, 'INVALID_PAYMENT_METHOD'],
    [{ ...createInput(), memberId: 'M0100', idempotencyKey: 'short' }, 400, 'INVALID_IDEMPOTENCY_KEY'],
    [{ ...createInput(), memberId: 'M0100', idempotencyKey: 'bad key with spaces' }, 400, 'INVALID_IDEMPOTENCY_KEY'],
  ];

  for (const [input, status, code] of cases) {
    await expectError(service.createMember(input), status, code, (err) => {
      if (status === 400 && code !== 'INVALID_INPUT') assert.equal(typeof err.fields, 'object');
    });
  }
  assert.deepEqual(db.dump(), before);
});

test('createMember normalizes +91 phone input and rejects invalid Indian mobile numbers', async () => {
  const { db, service } = setup();
  const created = await service.createMember(createInput({ phone: '+91 98765 43210', whatsapp: '+919876543210', idempotencyKey: 'phone_plus91_01' }));
  assert.equal(db.dump().members[created.memberDocId].phone, '+919876543210');
  const before = db.dump();
  await expectError(service.createMember(createInput({ memberId: 'M0111', phone: '9876AB3210', idempotencyKey: 'phone_invalid_01' })), 400, 'INVALID_PHONE');
  assert.deepEqual(db.dump(), before);
});

test('createMember enforces unique Member IDs for new and legacy members', async () => {
  const { db, service } = setup({ seed: { plans: planSeed(), members: { legacy1: legacyMember() } } });
  const before = db.dump();
  await expectError(
    service.createMember(createInput({ memberId: 'M0001', idempotencyKey: 'create_key_0010' })),
    409,
    'MEMBER_ID_EXISTS',
    (err) => assert.equal(typeof err.fields.memberId, 'string'),
  );
  assert.deepEqual(db.dump(), before);

  await service.createMember(createInput({ memberId: 'M0200', idempotencyKey: 'create_key_0011' }));
  const afterCreate = db.dump();
  await expectError(
    service.createMember(createInput({ memberId: 'M0200', idempotencyKey: 'create_key_0012' })),
    409,
    'MEMBER_ID_EXISTS',
  );
  assert.deepEqual(db.dump(), afterCreate);
});

test('updateMemberId is owner-service idempotent and blocks legacy and indexed duplicates', async () => {
  const { db, service } = setup({ seed: { plans: planSeed(), members: { legacy1: legacyMember() } } });
  const created = await service.createMember(createInput({ memberId: 'M0201', idempotencyKey: 'create_id_change' }));
  const changed = await service.updateMemberId({ memberDocId: created.memberDocId, memberId: 'M0202', idempotencyKey: 'id_change_1' });
  assert.equal(changed.previousMemberId, 'M0201');
  assert.equal(db.dump().members[created.memberDocId].memberId, 'M0202');
  assert.equal(db.dump().memberIdIndex.M0201, undefined);
  assert.equal(db.dump().memberIdIndex.M0202.memberDocId, created.memberDocId);
  await expectError(service.updateMemberId({ memberDocId: created.memberDocId, memberId: 'M0001', idempotencyKey: 'id_change_2' }), 409, 'MEMBER_ID_EXISTS');
  const replay = await service.updateMemberId({ memberDocId: created.memberDocId, memberId: 'M0202', idempotencyKey: 'id_change_1' });
  assert.equal(replay.idempotentReplay, true);
});

test('createMember idempotent replay returns the stored result without duplicate documents', async () => {
  const { db, service } = setup();
  const input = createInput({ idempotencyKey: 'create_key_replay_1' });
  const first = await service.createMember(input);
  const snapshot = db.dump();
  const second = await service.createMember(input);
  assert.equal(second.idempotentReplay, true);
  assert.equal(second.memberDocId, first.memberDocId);
  assert.equal(second.periodId, first.periodId);
  assert.equal(second.paymentId, first.paymentId);
  assert.equal(second.receiptNo, first.receiptNo);
  assert.deepEqual(second.member, first.member);
  assert.deepEqual(db.dump(), snapshot);
  assert.equal(db.count('members'), 1);
  assert.equal(db.count('membershipPeriods'), 1);
  assert.equal(db.count('payments'), 1);

  // Same key but different member payload still replays the original request.
  const replayDifferentBody = await service.createMember({ ...input, name: 'Different Name' });
  assert.equal(replayDifferentBody.idempotentReplay, true);
  assert.equal(replayDifferentBody.memberDocId, first.memberDocId);
  assert.deepEqual(db.dump(), snapshot);

  // Different key + same Member ID is rejected as a duplicate.
  await expectError(
    service.createMember({ ...input, idempotencyKey: 'create_key_replay_2' }),
    409,
    'MEMBER_ID_EXISTS',
  );
  assert.deepEqual(db.dump(), snapshot);
});

test('createMember throws away all writes when the transaction fails (atomic rollback)', async () => {
  const { db, service } = setup();
  const before = db.dump();
  await assert.rejects(service.createMember(createInput({
    memberId: 'M0100',
    planId: 'pbad',
    idempotencyKey: 'create_key_rollback',
  })), /invalid duration/i);
  assert.deepEqual(db.dump(), before);
});

test('renewMembership rejects start dates on or before an active membership expiry with minStartDate', async () => {
  const { db, service } = setup();
  const created = await service.createMember(createInput({ idempotencyKey: 'create_key_0020' }));
  const before = db.dump();
  // Expiry is 2027-01-19 (inclusive); active on NOW.
  for (const startDate of ['2027-01-19', '2027-01-10', '2026-12-21']) {
    await expectError(
      service.renewMembership({
        memberDocId: created.memberDocId,
        planId: 'p90',
        startDate,
        amountPaid: 2700,
        idempotencyKey: `renew_key_before_${startDate}`,
      }),
      400,
      'RENEWAL_START_BEFORE_EXPIRY',
      (err) => {
        assert.equal(err.details.minStartDate, '2027-01-20');
        assert.equal(err.details.currentExpiryDate, '2027-01-19');
        assert.equal(typeof err.fields.startDate, 'string');
        assert.match(err.message, /20-01-2027/);
      },
    );
  }
  assert.deepEqual(db.dump(), before);
});

test('renewMembership appends a new period, keeps history intact and accumulates member totals', async () => {
  const { db, service } = setup();
  const created = await service.createMember(createInput({
    idempotencyKey: 'create_key_0030',
    amountPaid: 400,
  }));
  const oldPeriodBefore = structuredClone(db.dump().membershipPeriods[created.periodId]);

  const renewed = await service.renewMembership({
    memberDocId: created.memberDocId,
    planId: 'p90',
    startDate: '2027-01-20',
    paymentMethod: 'Card',
    paymentDate: '2027-01-18',
    notes: 'Paid in advance',
    idempotencyKey: 'renew_key_0001',
  });

  assert.equal(renewed.idempotentReplay, false);
  assert.equal(renewed.memberDocId, created.memberDocId);
  assert.equal(renewed.periodId, 'auto_membershipPeriods_2');
  assert.equal(renewed.paymentId, 'auto_payments_2');
  assert.equal(renewed.renewedFromPeriodId, created.periodId);
  assert.match(renewed.receiptNo, /^R/);

  const store = db.dump();
  assert.equal(db.count('membershipPeriods'), 2);
  assert.equal(db.count('payments'), 2);
  // Previous period is untouched.
  assert.deepEqual(store.membershipPeriods[created.periodId], oldPeriodBefore);

  const period = store.membershipPeriods[renewed.periodId];
  assert.equal(period.memberDocId, created.memberDocId);
  assert.equal(period.memberId, 'M0100');
  assert.equal(period.planId, 'p90');
  assert.equal(period.planName, 'Quarterly');
  assert.equal(period.duration, 90);
  assert.equal(period.startDate, '2027-01-20');
  assert.equal(period.expiryDate, '2027-04-19'); // inclusive 90 days
  assert.equal(period.amount, 2700);
  assert.equal(period.amountPaid, 2700); // omitted amountPaid defaults to full price
  assert.equal(period.paymentStatus, 'Paid');
  assert.equal(period.membershipStatus, 'Upcoming');
  assert.equal(period.lifecycleStatus, 'Scheduled');
  assert.equal(period.renewedFromPeriodId, created.periodId);
  assert.deepEqual(period.paymentIds, [renewed.paymentId]);

  const payment = store.payments[renewed.paymentId];
  assert.equal(payment.memberDocId, created.memberDocId);
  assert.equal(payment.memberId, 'M0100');
  assert.equal(payment.amount, 2700);
  assert.equal(payment.method, 'Card');
  assert.equal(payment.date, '2027-01-18');
  assert.equal(payment.notes, 'Paid in advance');
  assert.equal(payment.periodId, renewed.periodId);
  assert.equal(payment.planId, 'p90');
  assert.equal(payment.planName, 'Quarterly');
  assert.equal(payment.startDate, '2027-01-20');
  assert.equal(payment.expiryDate, '2027-04-19');
  assert.equal(payment.paymentType, 'Membership Renewal');

  const member = store.members[created.memberDocId];
  assert.equal(member.planId, 'p30');
  assert.equal(member.plan, 'Monthly');
  assert.equal(member.startDate, '2026-12-21');
  assert.equal(member.expiryDate, '2027-01-19');
  assert.equal(member.totalFee, 3700); // 1000 + 2700 cumulative
  assert.equal(member.amountPaid, 3100); // 400 + 2700 cumulative
  assert.equal(member.pendingBalance, 600); // 3700 - 3100
  assert.equal(member.currentPeriodId, created.periodId);
  assert.equal(member.lastRenewalAt, '2026-12-21T10:00:00.000Z');
  assert.equal(member.membershipStatus, 'Active');
  assert.equal(deriveMemberStatus(member, '2026-12-21'), 'Active');

  // History order: both periods remain discoverable by memberDocId.
  const periods = Object.values(store.membershipPeriods).filter((p) => p.memberDocId === created.memberDocId);
  assert.equal(periods.length, 2);
  assert.deepEqual(periods.map((p) => p.planId).sort(), ['p30', 'p90']);
});

test('renewal queues confirmation messages in the same transaction without reading after writes', async () => {
  const { db, service } = setup();
  const created = await service.createMember(createInput({ idempotencyKey: 'create_wa_confirm_01', amountPaid: 0 }));
  await db.collection('members').doc(created.memberDocId).update({ whatsappConsent: true, phone: '9876543210' });
  const result = await service.renewMembership({
    memberDocId: created.memberDocId, planId: 'p90', startDate: '2027-01-20', amountPaid: 500,
    idempotencyKey: 'renew_wa_confirm_01',
  });
  assert.equal(result.period.paymentStatus, 'Partial');
  const jobs = Object.values(db.dump().communicationJobs || {}).filter((job) => job.membershipPeriodId === result.periodId);
  assert.equal(jobs.length, 2);
  assert.deepEqual(new Set(jobs.map((job) => job.type)), new Set(['renewal_confirmation', 'payment_confirmation']));
});

test('renewMembership supports partial and zero payments, with pending balances carried forward', async () => {
  const { db, service } = setup();
  const created = await service.createMember(createInput({
    idempotencyKey: 'create_key_0040',
    amountPaid: 300, // period pending 700
  }));

  const firstRenewal = await service.renewMembership({
    memberDocId: created.memberDocId,
    planId: 'p30',
    startDate: '2027-01-20',
    amountPaid: 400,
    paymentMethod: 'Cash',
    idempotencyKey: 'renew_key_partial',
  });
  let store = db.dump();
  assert.equal(store.membershipPeriods[firstRenewal.periodId].amount, 1000);
  assert.equal(store.membershipPeriods[firstRenewal.periodId].amountPaid, 400);
  assert.equal(store.membershipPeriods[firstRenewal.periodId].paymentStatus, 'Partial');
  assert.equal(store.members[created.memberDocId].totalFee, 2000);
  assert.equal(store.members[created.memberDocId].amountPaid, 700);
  assert.equal(store.members[created.memberDocId].pendingBalance, 1300);
  assert.equal(store.members[created.memberDocId].expiryDate, '2027-01-19'); // Scheduled renewal does not replace current expiry.

  const secondRenewal = await service.renewMembership({
    memberDocId: created.memberDocId,
    planId: 'p30',
    startDate: '2027-02-19',
    amountPaid: 0,
    paymentMethod: 'Cash',
    idempotencyKey: 'renew_key_zero',
  });
  store = db.dump();
  assert.equal(secondRenewal.paymentId, null);
  assert.equal(secondRenewal.receiptNo, null);
  assert.equal(secondRenewal.payment, null);
  assert.equal(store.membershipPeriods[secondRenewal.renewedFromPeriodId].startDate, '2027-01-20');
  assert.equal(store.membershipPeriods[secondRenewal.periodId].lifecycleStatus, 'Scheduled');
  assert.equal(store.membershipPeriods[secondRenewal.periodId].amount, 1000);
  assert.equal(store.membershipPeriods[secondRenewal.periodId].amountPaid, 0);
  assert.equal(store.membershipPeriods[secondRenewal.periodId].paymentStatus, 'Pending');
  assert.deepEqual(store.membershipPeriods[secondRenewal.periodId].paymentIds, []);
  assert.equal(store.members[created.memberDocId].totalFee, 3000);
  assert.equal(store.members[created.memberDocId].amountPaid, 700);
  assert.equal(store.members[created.memberDocId].pendingBalance, 2300);
  assert.equal(db.count('payments'), 2); // initial + first renewal only
  assert.equal(db.count('membershipPeriods'), 3);
});

test('renewMembership allows today/chosen start for expired and legacy members', async () => {
  const { db, service } = setup({
    seed: { plans: planSeed(), members: { legacy1: legacyMember() } },
  });
  const res = await service.renewMembership({
    memberDocId: 'legacy1',
    planId: 'p30',
    startDate: '2026-12-21', // expiry was 2026-12-20
    amountPaid: 600,
    paymentMethod: 'Bank Transfer',
    idempotencyKey: 'renew_key_legacy_1',
  });
  assert.equal(res.idempotentReplay, false);
  assert.equal(res.renewedFromPeriodId, null);
  assert.equal(res.period.expiryDate, '2027-01-19');
  assert.equal(res.period.renewedFromPeriodId, null);
  assert.equal(res.payment.paymentType, 'Membership Renewal');
  const member = db.dump().members.legacy1;
  assert.equal(member.memberId, 'M0001');
  assert.equal(member.totalFee, 2000);
  assert.equal(member.amountPaid, 1600);
  assert.equal(member.pendingBalance, 400);
  assert.equal(member.currentPeriodId, res.periodId);
  assert.equal(member.inactive, false);
  assert.equal(member.active, true);
  assert.equal(member.expiryDate, '2027-01-19');
  assert.deepEqual(member.notes, undefined);
  // legacy fields preserved
  assert.equal(member.name, 'Legacy Member');
  assert.equal(member.phone, '9876500001');
});

test('renewMembership reactivates an inactive member and an expiry-today membership requires tomorrow', async () => {
  const { db, service } = setup({
    seed: {
      plans: planSeed(),
      members: {
        inactiveFuture: legacyMember({
          memberId: 'M0010',
          expiryDate: '2027-06-01',
          inactive: true,
          active: false,
          status: 'Inactive',
          membershipStatus: 'Inactive',
        }),
        expiresToday: legacyMember({
          memberId: 'M0011',
          expiryDate: '2026-12-21',
          startDate: '2026-11-22',
        }),
      },
    },
  });

  // Inactive flag overrides the future expiry, so starting today is allowed.
  const reactivated = await service.renewMembership({
    memberDocId: 'inactiveFuture',
    planId: 'p30',
    startDate: '2026-12-21',
    amountPaid: 1000,
    idempotencyKey: 'renew_key_inactive',
  });
  const member = db.dump().members.inactiveFuture;
  assert.equal(member.inactive, false);
  assert.equal(member.active, true);
  assert.equal(member.status, 'Active');
  assert.equal(member.membershipStatus, 'Active');
  assert.equal(member.expiryDate, '2027-01-19');
  assert.equal(deriveMemberStatus(member, '2026-12-21'), 'Active');
  assert.equal(reactivated.period.membershipStatus, 'Active');

  // A membership that expires today is still valid today (inclusive), so the
  // renewal must start tomorrow.
  await expectError(
    service.renewMembership({
      memberDocId: 'expiresToday',
      planId: 'p30',
      startDate: '2026-12-21',
      amountPaid: 1000,
      idempotencyKey: 'renew_key_today',
    }),
    400,
    'RENEWAL_START_BEFORE_EXPIRY',
    (err) => {
      assert.equal(err.details.minStartDate, '2026-12-22');
      assert.equal(err.details.currentExpiryDate, '2026-12-21');
    },
  );
  const tomorrow = await service.renewMembership({
    memberDocId: 'expiresToday',
    planId: 'p30',
    startDate: '2026-12-22',
    amountPaid: 1000,
    idempotencyKey: 'renew_key_tomorrow',
  });
  assert.equal(tomorrow.period.expiryDate, '2027-01-20');
  assert.equal(db.dump().members.expiresToday.totalFee, 2000);
  assert.equal(db.dump().members.expiresToday.amountPaid, 2000);
  assert.equal(db.dump().members.expiresToday.pendingBalance, 0);
});

test('renewMembership validates inputs and leaves the database untouched on errors', async () => {
  const { db, service } = setup();
  const created = await service.createMember(createInput({ idempotencyKey: 'create_key_0050' }));
  const before = db.dump();
  const base = {
    memberDocId: created.memberDocId,
    planId: 'p30',
    startDate: '2027-01-20',
    amountPaid: 1000,
    paymentMethod: 'Cash',
    idempotencyKey: 'renew_key_validate',
  };
  const cases = [
    [null, 400, 'INVALID_INPUT'],
    [{ ...base, memberDocId: '' }, 400, 'INVALID_INPUT'],
    [{ ...base, memberDocId: 'missing-member' }, 404, 'MEMBER_NOT_FOUND'],
    [{ ...base, planId: '' }, 400, 'INVALID_INPUT'],
    [{ ...base, planId: 'missing-plan' }, 404, 'PLAN_NOT_FOUND'],
    [{ ...base, planId: 'pbad' }, 400, 'INVALID_DURATION'],
    [{ ...base, startDate: '2027-02-30' }, 400, 'INVALID_DATE'],
    [{ ...base, startDate: '2101-01-01' }, 400, 'INVALID_DATE'],
    [{ ...base, paymentDate: 'bad' }, 400, 'INVALID_DATE'],
    [{ ...base, amountPaid: -1 }, 400, 'INVALID_AMOUNT'],
    [{ ...base, amountPaid: 1000.01 }, 400, 'PAID_EXCEEDS_TOTAL'],
    [{ ...base, paymentMethod: 'Cheque' }, 400, 'INVALID_PAYMENT_METHOD'],
    [{ ...base, idempotencyKey: 'short' }, 400, 'INVALID_IDEMPOTENCY_KEY'],
  ];
  for (const [input, status, code] of cases) {
    await expectError(service.renewMembership(input), status, code);
  }
  assert.deepEqual(db.dump(), before);
});

test('renewMembership idempotent replay does not duplicate periods or payments', async () => {
  const { db, service } = setup();
  const created = await service.createMember(createInput({ idempotencyKey: 'create_key_0060' }));
  const input = {
    memberDocId: created.memberDocId,
    planId: 'p30',
    startDate: '2027-01-20',
    amountPaid: 1000,
    paymentMethod: 'UPI',
    idempotencyKey: 'renew_key_replay_1',
  };
  const first = await service.renewMembership(input);
  const snapshot = db.dump();
  const second = await service.renewMembership(input);
  assert.equal(second.idempotentReplay, true);
  assert.equal(second.periodId, first.periodId);
  assert.equal(second.paymentId, first.paymentId);
  assert.equal(second.receiptNo, first.receiptNo);
  assert.deepEqual(second.member, first.member);
  assert.deepEqual(db.dump(), snapshot);
  assert.equal(db.count('membershipPeriods'), 2);
  assert.equal(db.count('payments'), 2);
});

test('renewMembership handles month-end, year-end and leap-year starts correctly', async () => {
  // 2026-01-31 15:30 IST: a 30-day period from 2026-01-31 expires 2026-03-01.
  const jan = Date.UTC(2026, 0, 31, 10, 0, 0);
  const a = setup({ now: jan });
  const created = await a.service.createMember(createInput({
    memberId: 'M0300',
    startDate: '2026-01-31',
    amountPaid: 1000,
    paymentDate: '2026-01-31',
    idempotencyKey: 'create_key_month_end',
  }));
  assert.equal(created.period.expiryDate, '2026-03-01');

  // Active through 2026-03-01, so renewal starts 2026-03-02 and expires 2026-03-31.
  const renewed = await a.service.renewMembership({
    memberDocId: created.memberDocId,
    planId: 'p30',
    startDate: '2026-03-02',
    amountPaid: 1000,
    paymentMethod: 'Cash',
    paymentDate: '2026-03-02',
    idempotencyKey: 'renew_key_month_end',
  });
  assert.equal(renewed.period.expiryDate, '2026-03-31');

  // Year-end: 30 days from 2026-12-31 expires 2027-01-29.
  const dec = Date.UTC(2026, 11, 31, 10, 0, 0);
  const b = setup({ now: dec });
  const yearEnd = await b.service.createMember(createInput({
    memberId: 'M0301',
    startDate: '2026-12-31',
    amountPaid: 1000,
    paymentDate: '2026-12-31',
    idempotencyKey: 'create_key_year_end',
  }));
  assert.equal(yearEnd.period.expiryDate, '2027-01-29');

  // Leap year: 30 days from 2024-01-31 expires 2024-02-29.
  const leap = Date.UTC(2024, 0, 31, 10, 0, 0);
  const c = setup({ now: leap });
  const leapRes = await c.service.createMember(createInput({
    memberId: 'M0302',
    startDate: '2024-01-31',
    amountPaid: 0,
    paymentDate: '2024-01-31',
    idempotencyKey: 'create_key_leap',
  }));
  assert.equal(leapRes.period.expiryDate, '2024-02-29');
  assert.equal(leapRes.period.membershipStatus, 'Active');
  assert.equal(calculateExpiryDate('2024-02-29', 30), '2024-03-29');
});

test('recordPayment applies an atomic payment to member totals and current period', async () => {
  const { db, service } = setup();
  const created = await service.createMember(createInput({
    idempotencyKey: 'create_key_0070',
    amountPaid: 300, // period pending 700
  }));

  // Omitting the target period is rejected once membership periods exist.
  await expectError(service.recordPayment({
    memberDocId: created.memberDocId,
    amount: 700,
    method: 'Cash',
    date: '2026-12-22',
    notes: 'Cleared balance',
    idempotencyKey: 'pay_key_missing_period',
  }), 400, 'PERIOD_REQUIRED');

  const res = await service.recordPayment({
    memberDocId: created.memberDocId,
    periodId: created.periodId,
    amount: 700,
    method: 'Cash',
    date: '2026-12-22',
    notes: 'Cleared balance',
    idempotencyKey: 'pay_key_0001',
  });

  assert.equal(res.ok, true);
  assert.equal(res.idempotentReplay, false);
  assert.equal(res.paymentId, 'auto_payments_2');
  assert.match(res.receiptNo, /^R/);
  const store = db.dump();
  assert.equal(db.count('payments'), 2);
  const payment = store.payments[res.paymentId];
  assert.equal(payment.memberDocId, created.memberDocId);
  assert.equal(payment.memberId, 'M0100');
  assert.equal(payment.memberName, 'Test Member');
  assert.equal(payment.amount, 700);
  assert.equal(payment.method, 'Cash');
  assert.equal(payment.date, '2026-12-22');
  assert.equal(payment.notes, 'Cleared balance');
  assert.equal(payment.periodId, created.periodId);
  assert.equal(payment.planName, 'Monthly');
  assert.equal(payment.paymentType, 'New Membership');
  assert.equal(payment.receiptNo, res.receiptNo);

  const period = store.membershipPeriods[created.periodId];
  assert.equal(period.amount, 1000);
  assert.equal(period.amountPaid, 1000);
  assert.equal(period.paymentStatus, 'Paid');
  assert.deepEqual(period.paymentIds, [created.paymentId, res.paymentId]);
  assert.equal(period.updatedAt, '2026-12-21T10:00:00.000Z');

  const member = store.members[created.memberDocId];
  assert.equal(member.totalFee, 1000);
  assert.equal(member.amountPaid, 1000);
  assert.equal(member.pendingBalance, 0);
  assert.equal(member.expiryDate, '2027-01-19'); // payment never extends membership
  assert.equal(res.member.amountPaid, 1000);

  // Overpayments are rejected instead of inflating received totals.
  const beforeOverpayment = db.dump();
  await expectError(service.recordPayment({
    memberDocId: created.memberDocId, periodId: created.periodId, amount: 250, method: 'UPI', date: '2026-12-23',
    notes: '', idempotencyKey: 'pay_key_0002',
  }), 400, 'PAYMENT_EXCEEDS_BALANCE');
  assert.deepEqual(db.dump(), beforeOverpayment);
});

test('recordPayment works for a legacy member without membership period history', async () => {
  const { db, service } = setup({
    seed: { plans: planSeed(), members: { legacy1: legacyMember({ amountPaid: 200, pendingBalance: 800 }) } },
  });
  const res = await service.recordPayment({
    memberDocId: 'legacy1',
    amount: 800,
    method: 'UPI',
    date: '2026-12-21',
    notes: 'Legacy dues',
    idempotencyKey: 'pay_key_legacy',
  });
  assert.equal(res.period, null);
  assert.equal(db.count('membershipPeriods'), 0);
  const store = db.dump();
  const payment = store.payments[res.paymentId];
  assert.equal(payment.periodId, null);
  assert.equal(payment.memberDocId, 'legacy1');
  assert.equal(payment.memberId, 'M0001');
  assert.equal(payment.planName, 'Monthly');
  assert.equal(payment.paymentType, 'General Payment');
  assert.equal(payment.amount, 800);
  const member = store.members.legacy1;
  assert.equal(member.totalFee, 1000);
  assert.equal(member.amountPaid, 1000);
  assert.equal(member.pendingBalance, 0);
  assert.equal(member.name, 'Legacy Member');
  assert.equal(member.expiryDate, '2026-12-20'); // untouched
});

test('recordPayment rejects invalid input and never writes partial state', async () => {
  const { db, service } = setup({
    seed: { plans: planSeed(), members: { legacy1: legacyMember() } },
  });
  const before = db.dump();
  const cases = [
    [null, 400, 'INVALID_INPUT'],
    [{ memberDocId: '', amount: 100, idempotencyKey: 'pay_key_bad_01' }, 400, 'INVALID_INPUT'],
    [{ memberDocId: 'missing', amount: 100, idempotencyKey: 'pay_key_bad_02' }, 404, 'MEMBER_NOT_FOUND'],
    [{ memberDocId: 'legacy1', amount: 0, idempotencyKey: 'pay_key_bad_03' }, 400, 'INVALID_AMOUNT'],
    [{ memberDocId: 'legacy1', amount: -10, idempotencyKey: 'pay_key_bad_04' }, 400, 'INVALID_AMOUNT'],
    [{ memberDocId: 'legacy1', amount: 'abc', idempotencyKey: 'pay_key_bad_05' }, 400, 'INVALID_AMOUNT'],
    [{ memberDocId: 'legacy1', amount: 10000001, idempotencyKey: 'pay_key_bad_06' }, 400, 'INVALID_AMOUNT'],
    [{ memberDocId: 'legacy1', amount: 100, date: '2026-02-29', idempotencyKey: 'pay_key_bad_07' }, 400, 'INVALID_DATE'],
    [{ memberDocId: 'legacy1', amount: 100, method: 'Gold', idempotencyKey: 'pay_key_bad_08' }, 400, 'INVALID_PAYMENT_METHOD'],
    [{ memberDocId: 'legacy1', amount: 100, idempotencyKey: 'short' }, 400, 'INVALID_IDEMPOTENCY_KEY'],
  ];
  for (const [input, status, code] of cases) {
    await expectError(service.recordPayment(input), status, code);
  }
  assert.deepEqual(db.dump(), before);
});

test('recordPayment idempotent replay returns the stored receipt without double-counting', async () => {
  const { db, service } = setup();
  const created = await service.createMember(createInput({
    idempotencyKey: 'create_key_0080',
    amountPaid: 200,
  }));
  const input = {
    memberDocId: created.memberDocId,
    periodId: created.periodId,
    amount: 500,
    method: 'Card',
    date: '2026-12-21',
    notes: 'Part payment',
    idempotencyKey: 'pay_key_replay_1',
  };
  const first = await service.recordPayment(input);
  const snapshot = db.dump();
  const second = await service.recordPayment(input);
  assert.equal(second.idempotentReplay, true);
  assert.equal(second.paymentId, first.paymentId);
  assert.equal(second.receiptNo, first.receiptNo);
  assert.deepEqual(second.member, first.member);
  assert.deepEqual(db.dump(), snapshot);
  assert.equal(db.count('payments'), 2);
  assert.equal(db.dump().members[created.memberDocId].amountPaid, 700);
  assert.equal(db.dump().members[created.memberDocId].pendingBalance, 300);
});

test('convertLead creates a member with a real plan period and payment, and marks the lead Joined', async () => {
  const { db, service } = setup({
    seed: {
      plans: planSeed(),
      members: { legacy1: legacyMember() },
      leads: {
        lead1: {
          name: 'New Lead',
          phone: '9876511111',
          email: 'lead@example.com',
          planInterest: 'Monthly',
          source: 'Website',
          message: 'Want to join',
          status: 'New',
          createdAt: '2026-12-20T10:00:00.000Z',
        },
      },
    },
  });

  const res = await service.convertLead({
    leadId: 'lead1',
    planId: 'p30',
    startDate: '2026-12-21',
    amountPaid: 1000,
    paymentMethod: 'UPI',
    paymentDate: '2026-12-21',
    notes: 'First month fee',
    idempotencyKey: 'convert_key_0001',
  });

  assert.equal(res.ok, true);
  assert.equal(res.idempotentReplay, false);
  assert.equal(res.leadId, 'lead1');
  assert.equal(res.memberId, 'M0002'); // next after legacy M0001
  assert.equal(res.memberDocId, 'auto_members_1');
  assert.equal(res.periodId, 'auto_membershipPeriods_1');
  assert.equal(res.paymentId, 'auto_payments_1');
  assert.match(res.receiptNo, /^R/);

  const store = db.dump();
  assert.equal(db.count('members'), 2);
  assert.equal(db.count('membershipPeriods'), 1);
  assert.equal(db.count('payments'), 1);
  assert.equal(db.count('memberIdIndex'), 1);

  const lead = store.leads.lead1;
  assert.equal(lead.status, 'Joined');
  assert.equal(lead.convertedAt, '2026-12-21T10:00:00.000Z');
  assert.equal(lead.updatedAt, '2026-12-21T10:00:00.000Z');
  assert.equal(lead.convertedMemberDocId, res.memberDocId);
  assert.equal(lead.convertedMemberId, 'M0002');
  assert.equal(lead.membershipPeriodId, res.periodId);
  // Original lead fields preserved
  assert.equal(lead.name, 'New Lead');
  assert.equal(lead.phone, '9876511111');
  assert.equal(lead.email, 'lead@example.com');
  assert.equal(lead.planInterest, 'Monthly');
  assert.equal(lead.source, 'Website');
  assert.equal(lead.message, 'Want to join');
  assert.equal(lead.createdAt, '2026-12-20T10:00:00.000Z');

  const member = store.members[res.memberDocId];
  assert.equal(member.memberId, 'M0002');
  assert.equal(member.name, 'New Lead');
  assert.equal(member.phone, '9876511111');
  assert.equal(member.plan, 'Monthly');
  assert.equal(member.planId, 'p30');
  assert.equal(member.startDate, '2026-12-21');
  assert.equal(member.expiryDate, '2027-01-19'); // never "today" like the old conversion bug
  assert.notEqual(member.expiryDate, '2026-12-21');
  assert.equal(member.joiningDate, '2026-12-21');
  assert.equal(member.totalFee, 1000);
  assert.equal(member.amountPaid, 1000);
  assert.equal(member.pendingBalance, 0);
  assert.equal(member.currentPeriodId, res.periodId);
  assert.equal(member.membershipStatus, 'Active');
  assert.equal(member.notes, 'Converted from lead (Website)');

  const period = store.membershipPeriods[res.periodId];
  assert.equal(period.memberDocId, res.memberDocId);
  assert.equal(period.memberId, 'M0002');
  assert.equal(period.duration, 30);
  assert.equal(period.startDate, '2026-12-21');
  assert.equal(period.expiryDate, '2027-01-19');
  assert.equal(period.amount, 1000);
  assert.equal(period.amountPaid, 1000);
  assert.equal(period.paymentStatus, 'Paid');
  assert.equal(period.renewedFromPeriodId, null);

  const payment = store.payments[res.paymentId];
  assert.equal(payment.memberDocId, res.memberDocId);
  assert.equal(payment.memberId, 'M0002');
  assert.equal(payment.memberName, 'New Lead');
  assert.equal(payment.amount, 1000);
  assert.equal(payment.paymentType, 'New Membership');
  assert.equal(payment.notes, 'First month fee');
  assert.equal(payment.periodId, res.periodId);
  assert.equal(payment.planId, 'p30');
  assert.equal(payment.expiryDate, '2027-01-19');

  assert.deepEqual(store.memberIdIndex.M0002, {
    memberDocId: res.memberDocId,
    memberId: 'M0002',
    createdAt: '2026-12-21T10:00:00.000Z',
  });
});

test('convertLead supports no payment / partial payment and keeps the lead conversion atomic', async () => {
  const seed = () => ({
    plans: planSeed(),
    leads: {
      lead1: { name: 'Zero Pay', phone: '9876500011', source: 'Walk-in', status: 'New' },
      lead2: { name: 'Part Pay', phone: '9876500012', status: 'Contacted' },
    },
  });

  const zero = setup({ seed: seed() });
  const zeroRes = await zero.service.convertLead({
    leadId: 'lead1',
    planId: 'p30',
    startDate: '2026-12-21',
    amountPaid: 0,
    idempotencyKey: 'convert_key_zero',
  });
  assert.equal(zeroRes.memberId, 'M0001');
  assert.equal(zeroRes.paymentId, null);
  assert.equal(zeroRes.receiptNo, null);
  assert.equal(zero.db.count('payments'), 0);
  assert.equal(zero.db.dump().members[zeroRes.memberDocId].pendingBalance, 1000);
  assert.equal(zero.db.dump().membershipPeriods[zeroRes.periodId].paymentStatus, 'Pending');
  assert.equal(zero.db.dump().membershipPeriods[zeroRes.periodId].amountPaid, 0);
  assert.equal(zero.db.dump().leads.lead1.status, 'Joined');
  assert.equal(zero.db.dump().leads.lead1.convertedMemberId, 'M0001');

  const part = setup({ seed: seed() });
  const partRes = await part.service.convertLead({
    leadId: 'lead2',
    planId: 'p90',
    startDate: '2026-12-21',
    amountPaid: 700,
    paymentMethod: 'Cash',
    notes: '',
    idempotencyKey: 'convert_key_part',
  });
  assert.equal(partRes.memberId, 'M0001');
  assert.equal(partRes.period.expiryDate, calculateExpiryDate('2026-12-21', 90));
  assert.equal(partRes.member.totalFee, 2700);
  assert.equal(partRes.member.amountPaid, 700);
  assert.equal(partRes.member.pendingBalance, 2000);
  assert.equal(partRes.period.paymentStatus, 'Partial');
  assert.equal(partRes.payment.amount, 700);
  assert.equal(partRes.payment.notes, 'Lead conversion – Quarterly');
  assert.equal(part.db.dump().leads.lead2.status, 'Joined');
});

test('convertLead rejects duplicate conversions, missing records, invalid input and ID conflicts', async () => {
  const { db, service } = setup({
    seed: {
      plans: planSeed(),
      members: { legacy1: legacyMember() },
      leads: {
        lead1: { name: 'Already Joined', phone: '9876500020', status: 'Joined', convertedAt: '2026-12-01T00:00:00.000Z' },
        lead2: { name: 'Converted Field', phone: '9876500021', status: 'New', convertedAt: '2026-12-01T00:00:00.000Z' },
        lead3: { name: 'Fresh Lead', phone: '9876500022', status: 'New' },
        lead4: { name: 'Another Lead', phone: '9876500023', status: 'New' },
      },
    },
  });
  // Existing members: M0001 -> next generated candidate is M0002.
  const before = db.dump();
  const base = {
    leadId: 'lead3',
    planId: 'p30',
    startDate: '2026-12-21',
    amountPaid: 1000,
    paymentMethod: 'Cash',
    idempotencyKey: 'convert_key_bad_01',
  };
  const cases = [
    [null, 400, 'INVALID_INPUT'],
    [{ ...base, leadId: '' }, 400, 'INVALID_INPUT'],
    [{ ...base, leadId: 'missing-lead' }, 404, 'LEAD_NOT_FOUND'],
    [{ ...base, planId: '' }, 400, 'INVALID_INPUT'],
    [{ ...base, planId: 'missing-plan' }, 404, 'PLAN_NOT_FOUND'],
    [{ ...base, planId: 'pbad' }, 400, 'INVALID_DURATION'],
    [{ ...base, startDate: 'bad' }, 400, 'INVALID_DATE'],
    [{ ...base, paymentDate: 'bad' }, 400, 'INVALID_DATE'],
    [{ ...base, amountPaid: -1 }, 400, 'INVALID_AMOUNT'],
    [{ ...base, amountPaid: 1000.01 }, 400, 'PAID_EXCEEDS_TOTAL'],
    [{ ...base, paymentMethod: 'Crypto' }, 400, 'INVALID_PAYMENT_METHOD'],
    [{ ...base, idempotencyKey: 'short' }, 400, 'INVALID_IDEMPOTENCY_KEY'],
    [{ ...base, leadId: 'lead1' }, 409, 'ALREADY_CONVERTED'],
    [{ ...base, leadId: 'lead2' }, 409, 'ALREADY_CONVERTED'],
  ];
  for (const [input, status, code] of cases) {
    await expectError(service.convertLead(input), status, code);
  }
  assert.deepEqual(db.dump(), before);

  // Another conversion already took the generated Member ID in the index.
  await db.collection('memberIdIndex').doc('M0002').set({ memberDocId: 'ghost', memberId: 'M0002' });
  const beforeConflict = db.dump();
  await expectError(service.convertLead(base), 409, 'MEMBER_ID_CONFLICT');
  assert.deepEqual(db.dump(), beforeConflict);

  // Remove the index conflict: conversion succeeds, then a second (different key)
  // attempt is rejected as already converted without creating duplicates.
  await db.collection('memberIdIndex').doc('M0002').delete();
  const converted = await service.convertLead({ ...base, leadId: 'lead3', idempotencyKey: 'convert_key_ok' });
  assert.equal(converted.memberId, 'M0002');
  const afterConvert = db.dump();
  await expectError(
    service.convertLead({ ...base, leadId: 'lead3', idempotencyKey: 'convert_key_second' }),
    409,
    'ALREADY_CONVERTED',
  );
  assert.deepEqual(db.dump(), afterConvert);

  // Replaying the original key returns the stored result, not a duplicate.
  const replay = await service.convertLead({ ...base, leadId: 'lead3', idempotencyKey: 'convert_key_ok' });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.memberDocId, converted.memberDocId);
  assert.equal(replay.periodId, converted.periodId);
  assert.deepEqual(db.dump(), afterConvert);
  assert.equal(db.count('members'), 2);
  assert.equal(db.count('membershipPeriods'), 1);
  assert.equal(db.count('payments'), 1);
});

test('convertLead assigns the next Member ID after legacy numbering gaps', async () => {
  const { db, service } = setup({
    seed: {
      plans: planSeed(),
      members: {
        a: legacyMember({ memberId: 'M0007' }),
        b: legacyMember({ memberId: 'M0012' }),
        c: legacyMember({ memberId: 'LEGACY' }),
        d: legacyMember({ memberId: 'M0003' }),
      },
      leads: { l1: { name: 'Next', phone: '9876500030', status: 'New' } },
    },
  });
  const res = await service.convertLead({
    leadId: 'l1',
    planId: 'p30',
    startDate: '2026-12-21',
    amountPaid: 0,
    idempotencyKey: 'convert_key_next',
  });
  assert.equal(res.memberId, 'M0013');
  assert.equal(db.dump().members[res.memberDocId].memberId, 'M0013');
  assert.equal(db.dump().leads.l1.convertedMemberId, 'M0013');
});

test('convertLead sanitizes lead-derived text and handles missing name/source', async () => {
  const { db, service } = setup({
    seed: {
      plans: planSeed(),
      leads: {
        odd: { name: '<>', phone: '98765', source: '<script>web</script>', status: 'New' },
      },
    },
  });
  const res = await service.convertLead({
    leadId: 'odd',
    planId: 'p30',
    startDate: '2026-12-21',
    amountPaid: 0,
    text: 'ignored',
    idempotencyKey: 'convert_key_sanitize',
  });
  const member = db.dump().members[res.memberDocId];
  assert.equal(member.name, 'Member'); // fallback when sanitized name is empty
  assert.equal(member.phone, '98765');
  assert.equal(member.notes, 'Converted from lead (scriptweb/script)');
  assert.equal(db.dump().leads.odd.status, 'Joined');
});

test('service exports and text helpers behave as documented', () => {
  assert.deepEqual(PAYMENT_METHODS, ['Cash', 'UPI', 'Card', 'Bank Transfer']);
  assert.equal(cleanSingleLine('  a  <b>  c\u0000 ', 80), 'a b c');
  assert.equal(cleanSingleLine('x'.repeat(100), 10).length, 10);
  assert.equal(cleanSingleLine(null, 10), '');
  assert.equal(cleanMultiline('  one <b>\r\n\r\n\r\ntwo  \n', 100), 'one b\n\ntwo');
  assert.equal(cleanMultiline(undefined, 10), '');
  assert.equal(cleanMultiline('a'.repeat(50), 10).length, 10);

  assert.equal(nextMemberIdFromMembers([]), 'M0001');
  assert.equal(nextMemberIdFromMembers([{ data: () => ({ memberId: 'M0009' }) }, { data: () => ({ memberId: 'M0002' }) }]), 'M0010');
  assert.equal(nextMemberIdFromMembers([{ memberId: 'ABC' }]), 'M0001');
  assert.equal(nextMemberIdFromMembers([{ data: () => ({}) }, null]), 'M0001');

  assert.equal(new MembershipError(400, 'X', 'msg').statusCode, 400);
  const withExtra = new MembershipError(400, 'X', 'msg', { fields: { a: 'b' }, details: { minStartDate: '2027-01-01' } });
  assert.deepEqual(withExtra.fields, { a: 'b' });
  assert.deepEqual(withExtra.details, { minStartDate: '2027-01-01' });

  assert.throws(() => createMembershipService({}), /requires a Firestore db/);
});
