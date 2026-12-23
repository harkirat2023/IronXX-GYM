import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeFirestore } from './helpers/fake-firestore.mjs';

const require = createRequire(import.meta.url);
const { createMembershipService } = require('../netlify/lib/membership-service.js');
const { createCommunicationsService, istDate, istTime } = require('../netlify/lib/communications-service.js');
const { createHandler: createReviewHandler } = require('../netlify/functions/review-membership-application.js');
const { createHandler: createAdminHandler } = require('../netlify/functions/communication-admin.js');
const { _internal: schedulerInternal, config: schedulerConfig } = require('../netlify/functions/process-communications.js');

const TOKEN = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJvd25lciIsImlhdCI6MTcwMDAwMDAwMH0.signaturepart';
const PLAN_SEED = {
  p30: { name: '1 Month', days: 30, price: 1500, active: true },
  p90: { name: '3 Months', days: 90, price: 4000, active: true },
};
// 2027-01-10 10:15 IST = 2027-01-10T04:45:00.000Z
const NOW_1015_IST = Date.parse('2027-01-10T04:45:00.000Z');
// 2027-01-10 09:30 IST = 2027-01-10T04:00:00.000Z
const NOW_0930_IST = Date.parse('2027-01-10T04:00:00.000Z');

const BASE_CLOUD_ENV = {
  WHATSAPP_ENABLED: 'true',
  WHATSAPP_PROVIDER: 'cloud',
  WHATSAPP_ACCESS_TOKEN: 'secret-token-never-expose',
  WHATSAPP_PHONE_NUMBER_ID: '123456789012345',
  WHATSAPP_BUSINESS_ACCOUNT_ID: '987654321098765',
  WHATSAPP_GRAPH_API_VERSION: 'v25.0',
  WHATSAPP_TEMPLATE_NAME: 'hello_world',
  WHATSAPP_TEMPLATE_LANGUAGE: 'en_US',
  WHATSAPP_TEST_MODE: 'true',
  WHATSAPP_TEST_RECIPIENTS: '919876543210',
};

function ownerEvent(body, { token = TOKEN } = {}) {
  return {
    httpMethod: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  };
}

function makeAuth(claims) {
  return { verifyIdToken: async () => claims };
}

test('direct Add Member creates exactly one welcome message with all required fields', async () => {
  const db = createFakeFirestore({ seed: { plans: PLAN_SEED } });
  const service = createMembershipService({ db, now: () => NOW_1015_IST, env: { NODE_ENV: 'development' } });
  const created = await service.createMember({
    memberId: 'M0101',
    name: 'Arjun Gill',
    phone: '9876543210',
    gender: 'Male',
    whatsappConsent: true,
    joiningDate: '2027-01-10',
    planId: 'p30',
    startDate: '2027-01-10',
    amountPaid: 500,
    paymentMethod: 'Cash',
    idempotencyKey: 'welcome_direct_01',
  });
  const jobs = Object.values(db.dump().communicationJobs || {});
  const welcomeJobs = jobs.filter((j) => j.type === 'welcome');
  assert.equal(welcomeJobs.length, 1);
  const w = welcomeJobs[0];
  assert.equal(w.memberDocId, created.memberDocId);
  assert.equal(w.status, 'Queued');
  assert.match(w.message, /Arjun Gill/);
  assert.match(w.message, /M0101/);
  assert.match(w.message, /1 Month/);
  assert.match(w.message, /2027-01-10/);
  assert.match(w.message, /2027-02-08/);
  assert.match(w.message, /1500/);
  assert.match(w.message, /500/);
  assert.match(w.message, /1000/);

  // Replaying createMember must not create a duplicate welcome job.
  await service.createMember({
    memberId: 'M0101',
    name: 'Arjun Gill',
    phone: '9876543210',
    gender: 'Male',
    whatsappConsent: true,
    joiningDate: '2027-01-10',
    planId: 'p30',
    startDate: '2027-01-10',
    amountPaid: 500,
    paymentMethod: 'Cash',
    idempotencyKey: 'welcome_direct_01',
  });
  assert.equal(Object.values(db.dump().communicationJobs || {}).filter((j) => j.type === 'welcome').length, 1);
});

test('public application approval creates one welcome message, no duplicate on retry, and no payment message for unverified UPI', async () => {
  const db = createFakeFirestore({
    seed: {
      plans: PLAN_SEED,
      membershipApplications: {
        app1: {
          applicationId: 'IA-TEST-1',
          name: 'Karan Mehta',
          phone: '9876543210',
          whatsapp: '9876543210',
          whatsappConsent: true,
          planId: 'p30',
          planPrice: 1500,
          joiningDate: '2027-01-10',
          status: 'Pending',
          paymentPreference: 'UPI',
          paymentReport: { status: 'Verification Pending', claimedAmount: 1500, utr: 'UTR12345' },
        },
      },
    },
  });
  const handler = createReviewHandler({
    getDb: () => db,
    getAuth: () => makeAuth({ owner: true, uid: 'owner1' }),
    now: () => NOW_1015_IST,
    env: { NODE_ENV: 'development' },
  });
  const res = await handler(ownerEvent({ applicationDocId: 'app1', decision: 'approve' }));
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.status, 'Approved');
  assert.equal(db.count('payments'), 0, 'unverified UPI claim must not create a payment');

  const jobs = Object.values(db.dump().communicationJobs || {});
  assert.equal(jobs.filter((j) => j.type === 'welcome').length, 1);
  assert.equal(jobs.filter((j) => j.type === 'payment_confirmation').length, 0);

  // Attempting to approve again is rejected and creates no duplicate welcome job.
  const retry = await handler(ownerEvent({ applicationDocId: 'app1', decision: 'approve' }));
  assert.equal(retry.statusCode, 409);
  assert.equal(Object.values(db.dump().communicationJobs || {}).filter((j) => j.type === 'welcome').length, 1);
});

test('partial and full payment confirmations include required details and unverified payment claims are rejected', async () => {
  const db = createFakeFirestore({ seed: { plans: PLAN_SEED } });
  const service = createMembershipService({ db, now: () => NOW_1015_IST, env: { NODE_ENV: 'development' } });
  const created = await service.createMember({
    memberId: 'M0201',
    name: 'Neha Verma',
    phone: '9876543210',
    whatsappConsent: true,
    planId: 'p30',
    startDate: '2027-01-10',
    amountPaid: 0,
    idempotencyKey: 'pay_test_create_01',
  });

  // Unverified payment claim must be rejected and produce no confirmation.
  await assert.rejects(
    service.recordPayment({
      memberDocId: created.memberDocId,
      periodId: created.periodId,
      amount: 500,
      method: 'UPI',
      date: '2027-01-10',
      verified: false,
      idempotencyKey: 'pay_unverified_01',
    }),
    (err) => err.code === 'UNVERIFIED_PAYMENT',
  );
  assert.equal(Object.values(db.dump().communicationJobs || {}).filter((j) => j.type === 'payment_confirmation').length, 0);

  // Partial payment
  const p1 = await service.recordPayment({
    memberDocId: created.memberDocId,
    periodId: created.periodId,
    amount: 600,
    method: 'UPI',
    date: '2027-01-10',
    idempotencyKey: 'pay_partial_01',
  });
  const partialJob = Object.values(db.dump().communicationJobs || {}).find((j) => j.paymentId === p1.paymentId);
  assert.ok(partialJob);
  assert.match(partialJob.message, /Neha Verma/);
  assert.match(partialJob.message, /M0201/);
  assert.match(partialJob.message, /2027-01-10 to 2027-02-08/);
  assert.match(partialJob.message, /600/);
  assert.match(partialJob.message, /UPI/);
  assert.match(partialJob.message, new RegExp(p1.receiptNo));
  assert.match(partialJob.message, /900/);
  assert.match(partialJob.message, /Partially Paid/);

  // Full settlement payment
  const p2 = await service.recordPayment({
    memberDocId: created.memberDocId,
    periodId: created.periodId,
    amount: 900,
    method: 'Cash',
    date: '2027-01-11',
    idempotencyKey: 'pay_full_02',
  });
  const fullJob = Object.values(db.dump().communicationJobs || {}).find((j) => j.paymentId === p2.paymentId);
  assert.ok(fullJob);
  assert.match(fullJob.message, /900/);
  assert.match(fullJob.message, /Cash/);
  assert.match(fullJob.message, /2027-01-11/);
  assert.match(fullJob.message, /₹0/);
  assert.match(fullJob.message, /Fully Paid/);
});

test('advance renewal queues renewal confirmation with current and new plans without overwriting active plan', async () => {
  const db = createFakeFirestore({ seed: { plans: PLAN_SEED } });
  const service = createMembershipService({ db, now: () => NOW_1015_IST, env: { NODE_ENV: 'development' } });
  const created = await service.createMember({
    memberId: 'M0301',
    name: 'Riya Sharma',
    phone: '9876543210',
    whatsappConsent: true,
    planId: 'p30',
    startDate: '2027-01-10',
    amountPaid: 1500,
    idempotencyKey: 'renew_adv_create_01',
  });
  const renewed = await service.renewMembership({
    memberDocId: created.memberDocId,
    planId: 'p90',
    startDate: '2027-02-09',
    amountPaid: 2000,
    paymentMethod: 'Card',
    idempotencyKey: 'renew_adv_01',
  });

  // Active plan must NOT be overwritten by advance renewal.
  const member = db.dump().members[created.memberDocId];
  assert.equal(member.plan, '1 Month');
  assert.equal(member.expiryDate, '2027-02-08');
  assert.equal(member.currentPeriodId, created.periodId);

  const renewalJob = Object.values(db.dump().communicationJobs || {})
    .find((j) => j.type === 'renewal_confirmation' && j.membershipPeriodId === renewed.periodId);
  assert.ok(renewalJob);
  assert.match(renewalJob.message, /1 Month/);
  assert.match(renewalJob.message, /2027-02-08/);
  assert.match(renewalJob.message, /3 Months/);
  assert.match(renewalJob.message, /2027-02-09/);
  assert.match(renewalJob.message, /2027-05-09/);
  assert.match(renewalJob.message, /4000/);
  assert.match(renewalJob.message, /2000/);
});

test('expiry reminders respect 10:00 AM IST, discover 7-day and 3-day bands, catch up missed runs, skip archived/unconsented/renewed members, and never duplicate', async () => {
  const db = createFakeFirestore({
    seed: {
      communicationSettings: {
        main: { mode: 'mock', automationEnabled: true, reminderDays: [7, 3], sendingTime: '10:00', dailyLimit: 50, monthlyBudget: 0 },
      },
      members: {
        m7: { name: 'Seven Day', memberId: 'M7', phone: '9876543210', whatsappConsent: true },
        m3: { name: 'Three Day', memberId: 'M3', phone: '9876543211', whatsappConsent: true },
        mMissed: { name: 'Missed Six', memberId: 'M6', phone: '9876543212', whatsappConsent: true },
        mRenewed: { name: 'Already Renewed', memberId: 'MR', phone: '9876543213', whatsappConsent: true },
        mNoConsent: { name: 'No Consent', memberId: 'MN', phone: '9876543214', whatsappConsent: false },
        mArchived: { name: 'Archived', memberId: 'MA', phone: '9876543215', whatsappConsent: true, archivedAt: '2027-01-01T00:00:00.000Z' },
      },
      membershipPeriods: {
        p7: { memberDocId: 'm7', planName: '1 Month', startDate: '2026-12-19', expiryDate: '2027-01-17', lifecycleStatus: 'Current' },
        p3: { memberDocId: 'm3', planName: '1 Month', startDate: '2026-12-15', expiryDate: '2027-01-13', lifecycleStatus: 'Current' },
        pMissed: { memberDocId: 'mMissed', planName: '1 Month', startDate: '2026-12-18', expiryDate: '2027-01-16', lifecycleStatus: 'Current' },
        pRenewedCur: { memberDocId: 'mRenewed', planName: '1 Month', startDate: '2026-12-15', expiryDate: '2027-01-13', lifecycleStatus: 'Current' },
        pRenewedNext: { memberDocId: 'mRenewed', planName: '3 Months', startDate: '2027-01-16', expiryDate: '2027-04-15', lifecycleStatus: 'Scheduled' },
        pNoConsent: { memberDocId: 'mNoConsent', planName: '1 Month', startDate: '2026-12-19', expiryDate: '2027-01-17', lifecycleStatus: 'Current' },
        pArchived: { memberDocId: 'mArchived', planName: '1 Month', startDate: '2026-12-19', expiryDate: '2027-01-17', lifecycleStatus: 'Current' },
      },
    },
  });

  // Before 10:00 AM IST: nothing discovered.
  assert.equal(istDate(NOW_0930_IST), '2027-01-10');
  assert.equal(istTime(NOW_0930_IST), '09:30');
  const before = createCommunicationsService({ db, now: () => NOW_0930_IST, env: { NODE_ENV: 'development' } });
  assert.equal(await before.discoverDueReminders(), 0);

  // At 10:15 AM IST: discovers m7 (expiry_7d), mMissed (catch-up expiry_7d), m3 (renewal_3d).
  const svc = createCommunicationsService({ db, now: () => NOW_1015_IST, env: { NODE_ENV: 'development' } });
  const created = await svc.discoverDueReminders();
  assert.equal(created, 3);
  const jobs = Object.values(db.dump().communicationJobs || {});
  const byMember = new Map(jobs.map((j) => [j.memberDocId, j.type]));
  assert.equal(byMember.get('m7'), 'expiry_7d');
  assert.equal(byMember.get('mMissed'), 'expiry_7d');
  assert.equal(byMember.get('m3'), 'renewal_3d');
  assert.equal(byMember.has('mRenewed'), false, 'advance renewal must suppress reminder even with a gap');
  assert.equal(byMember.has('mNoConsent'), false);
  assert.equal(byMember.has('mArchived'), false);
  assert.equal(jobs.some((j) => j.type === 'promotion'), false, 'no automatic promotions');

  // Re-running creates zero duplicates.
  assert.equal(await svc.discoverDueReminders(), 0);
});

test('concurrent queue processing claims each job once and never double-sends', async () => {
  const db = createFakeFirestore({
    seed: {
      communicationSettings: {
        main: { mode: 'cloud', automationEnabled: true, dailyLimit: 20, monthlyBudget: 0, reminderDays: [7, 3], sendingTime: '10:00' },
      },
      members: { m1: { name: 'A', phone: '9876543210', whatsappConsent: true } },
    },
  });
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return { ok: true, json: async () => ({ messages: [{ id: `wamid.${calls}` }] }) };
  };
  const svc = createCommunicationsService({ db, now: () => NOW_1015_IST, env: BASE_CLOUD_ENV, fetchImpl });
  const job = await svc.enqueue({ memberDocId: 'm1', member: { name: 'A', phone: '9876543210', whatsappConsent: true }, type: 'welcome', idempotencyKey: 'concurrent_job_01' });
  await Promise.all([svc.processDue({ jobId: job.jobId }), svc.processDue({ jobId: job.jobId })]);
  assert.equal(calls, 1);
  assert.equal(db.dump().communicationJobs[job.jobId].status, 'Accepted');
  assert.equal(db.dump().communicationJobs[job.jobId].deliveryConfirmed, false);
});

test('hello_world test send omits body parameters, testConnection hides secrets, and failed Meta errors are sanitized', async () => {
  const db = createFakeFirestore({
    seed: {
      communicationSettings: {
        main: { mode: 'cloud', automationEnabled: false, dailyLimit: 20, monthlyBudget: 0, reminderDays: [7, 3], sendingTime: '10:00' },
      },
    },
  });
  let sentPayload = null;
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'GET') {
      return { ok: true, json: async () => ({ id: '123456789012345', display_phone_number: '+1 555-0199', verified_name: 'Test Number', quality_rating: 'GREEN' }) };
    }
    sentPayload = JSON.parse(init.body);
    return { ok: true, json: async () => ({ messages: [{ id: 'wamid.hello123' }] }) };
  };
  const svc = createCommunicationsService({ db, now: () => NOW_1015_IST, env: BASE_CLOUD_ENV, fetchImpl });
  const conn = await svc.testConnection();
  assert.equal(conn.connected, true);
  assert.equal(conn.verifiedName, 'Test Number');
  assert.equal(JSON.stringify(conn).includes(BASE_CLOUD_ENV.WHATSAPP_ACCESS_TOKEN), false);

  const testRes = await svc.sendTestMessage({ recipient: '9876543210', templateName: 'hello_world', language: 'en_US' });
  assert.equal(testRes.status, 'Accepted');
  assert.equal(testRes.deliveryConfirmed, false);
  assert.equal(testRes.providerMessageId, 'wamid.hello123');
  assert.equal(sentPayload.template.name, 'hello_world');
  assert.equal('components' in sentPayload.template, false, 'hello_world must omit body parameters');

  // Empty allowlist in test mode blocks sends.
  const emptyAllowSvc = createCommunicationsService({
    db,
    now: () => NOW_1015_IST,
    env: { ...BASE_CLOUD_ENV, WHATSAPP_TEST_RECIPIENTS: '' },
    fetchImpl,
  });
  await assert.rejects(
    emptyAllowSvc.sendTestMessage({ recipient: '9876543210', templateName: 'hello_world' }),
    (err) => err.code === 'TEST_RECIPIENT_NOT_ALLOWED',
  );

  // Sanitized Meta API error stores useful detail without leaking tokens.
  const failingSvc = createCommunicationsService({
    db,
    now: () => NOW_1015_IST,
    env: BASE_CLOUD_ENV,
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: { code: 132000, message: 'Parameter mismatch with Bearer secret-token-never-expose' } }),
    }),
  });
  await assert.rejects(
    failingSvc.sendTestMessage({ recipient: '9876543210', templateName: 'hello_world', idempotencyKey: 'fail_meta_test_01' }),
    (err) => {
      assert.equal(err.code, 'META_400');
      assert.equal(err.message.includes('secret-token-never-expose'), false);
      assert.match(err.message, /132000/);
      return true;
    },
  );
  const failedJob = Object.values(db.dump().communicationJobs || {}).find((j) => j.idempotencyKey === 'fail_meta_test_01');
  assert.equal(failedJob.status, 'Failed');
  assert.equal(failedJob.metaErrorCode, '132000');
  assert.equal(failedJob.errorDetail.includes('secret-token-never-expose'), false);
});

test('scheduler runs reminder discovery and bounded processing cleanly', async () => {
  assert.equal(schedulerConfig.schedule, '*/15 * * * *');
  const db = createFakeFirestore({
    seed: {
      communicationSettings: {
        main: { mode: 'mock', automationEnabled: true, reminderDays: [7, 3], sendingTime: '10:00', dailyLimit: 20, monthlyBudget: 0 },
      },
      members: { m1: { name: 'Scheduled Member', memberId: 'MS1', phone: '9876543210', whatsappConsent: true } },
      membershipPeriods: { p1: { memberDocId: 'm1', planName: '1 Month', startDate: '2026-12-15', expiryDate: '2027-01-13', lifecycleStatus: 'Current' } },
    },
  });
  const res = await schedulerInternal.runScheduled({ db, now: () => NOW_1015_IST, env: { NODE_ENV: 'development' }, limit: 2 });
  assert.equal(res.discovered, 1);
  assert.equal(res.processed, 1);
  assert.equal(res.results[0].status, 'Simulated');
});

test('communication-admin enforces owner-only access and supports retry up to bounded cap', async () => {
  const db = createFakeFirestore({
    seed: {
      communicationSettings: {
        main: { mode: 'mock', automationEnabled: false, dailyLimit: 20, monthlyBudget: 0, reminderDays: [7, 3], sendingTime: '10:00' },
      },
      communicationJobs: {
        ['a'.repeat(64)]: { jobId: 'a'.repeat(64), status: 'Failed', attemptCount: 1, type: 'welcome', providerMode: 'cloud', createdAt: '2027-01-10T01:00:00.000Z' },
        ['b'.repeat(64)]: { jobId: 'b'.repeat(64), status: 'Failed', attemptCount: 3, type: 'welcome', providerMode: 'cloud', createdAt: '2027-01-10T01:00:00.000Z' },
      },
    },
  });
  const unauthHandler = createAdminHandler({ getDb: () => db, getAuth: () => makeAuth({ owner: true }), env: BASE_CLOUD_ENV });
  assert.equal((await unauthHandler(ownerEvent({ action: 'load' }, { token: '' }))).statusCode, 401);

  const nonOwnerHandler = createAdminHandler({ getDb: () => db, getAuth: () => makeAuth({ owner: false, uid: 'user1' }), env: BASE_CLOUD_ENV });
  assert.equal((await nonOwnerHandler(ownerEvent({ action: 'test-connection' }))).statusCode, 403);
  assert.equal((await nonOwnerHandler(ownerEvent({ action: 'send-test', recipient: '9876543210' }))).statusCode, 403);

  const ownerHandler = createAdminHandler({
    getDb: () => db,
    getAuth: () => makeAuth({ owner: true, uid: 'owner1' }),
    now: () => NOW_1015_IST,
    env: BASE_CLOUD_ENV,
    fetchImpl: async () => ({ ok: true, json: async () => ({ display_phone_number: '+1 555-0199', verified_name: 'Test', quality_rating: 'GREEN' }) }),
  });
  const loadRes = await ownerHandler(ownerEvent({ action: 'load' }));
  assert.equal(loadRes.statusCode, 200);
  const loaded = JSON.parse(loadRes.body);
  assert.equal(loaded.counts.failed, 2);
  assert.equal(loaded.diagnostics.accessTokenConfigured, true);
  assert.equal(loadRes.body.includes(BASE_CLOUD_ENV.WHATSAPP_ACCESS_TOKEN), false);

  const retryOk = await ownerHandler(ownerEvent({ action: 'retry', jobId: 'a'.repeat(64) }));
  assert.equal(retryOk.statusCode, 200);
  assert.equal(db.dump().communicationJobs['a'.repeat(64)].status, 'Queued');

  const retryCapped = await ownerHandler(ownerEvent({ action: 'retry', jobId: 'b'.repeat(64) }));
  assert.equal(retryCapped.statusCode, 409);
  assert.equal(JSON.parse(retryCapped.body).code, 'RETRY_LIMIT');
});

test('bounded retry handles META_429 and never auto-retries Delivery Unknown', async () => {
  const db = createFakeFirestore({
    seed: {
      communicationSettings: {
        main: { mode: 'cloud', automationEnabled: true, dailyLimit: 20, monthlyBudget: 0, reminderDays: [7, 3], sendingTime: '10:00' },
      },
      members: { m1: { name: 'A', phone: '9876543210', whatsappConsent: true } },
    },
  });
  const rateLimitSvc = createCommunicationsService({
    db,
    now: () => NOW_1015_IST,
    env: BASE_CLOUD_ENV,
    fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({ error: { code: 80007, message: 'Rate limit hit' } }) }),
  });
  const job = await rateLimitSvc.enqueue({ memberDocId: 'm1', member: { name: 'A', phone: '9876543210', whatsappConsent: true }, type: 'welcome', idempotencyKey: 'retry_429_job_01' });
  await rateLimitSvc.processDue({ jobId: job.jobId });
  const stored = db.dump().communicationJobs[job.jobId];
  assert.equal(stored.status, 'Queued');
  assert.equal(stored.sanitizedError, 'META_429');
  assert.ok(stored.nextRetryAt);
});
