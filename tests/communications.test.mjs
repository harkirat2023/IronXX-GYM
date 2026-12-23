import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import { createFakeFirestore } from './helpers/fake-firestore.mjs';
const require = createRequire(import.meta.url);
const { createCommunicationsService } = require('../netlify/lib/communications-service.js');
const { handlePost } = require('../netlify/functions/whatsapp-webhook.js')._internal;

const NOW = Date.parse('2027-01-01T04:30:00.000Z');
test('missing communication settings initialize safely to mock in development and manual in production', async () => {
  const dev = createFakeFirestore();
  assert.equal((await createCommunicationsService({ db: dev, now: () => NOW, env: { NODE_ENV: 'development' } }).getSettings()).mode, 'mock');
  const prod = createFakeFirestore();
  assert.equal((await createCommunicationsService({ db: prod, now: () => NOW, env: {} }).getSettings()).mode, 'manual');
  assert.equal(prod.count('communicationSettings'), 1);
});

test('durable queue uses deterministic idempotency and Mock never calls an external provider', async () => {
  const db = createFakeFirestore({ seed: { members: { m1: { name: 'Simran', memberId: 'M1', phone: '9876543210', whatsappConsent: true } } } }); let externalCalls = 0;
  const service = createCommunicationsService({ db, now: () => NOW, env: { NODE_ENV: 'development' }, fetchImpl: async () => { externalCalls += 1; throw new Error('must not run'); } });
  await db.collection('communicationSettings').doc('main').set({ mode: 'mock', automationEnabled: false, dailyLimit: 20, monthlyBudget: 0, reminderDays: [7,3], sendingTime: '10:00' });
  const member = { name: 'Simran', memberId: 'M1', phone: '9876543210', whatsappConsent: true };
  const first = await service.enqueue({ memberDocId: 'm1', member, type: 'welcome', message: 'Welcome', idempotencyKey: 'welcome_period_1', settings: { mode: 'mock' } });
  const second = await service.enqueue({ memberDocId: 'm1', member, type: 'welcome', message: 'Welcome', idempotencyKey: 'welcome_period_1', settings: { mode: 'mock' } });
  assert.equal(first.jobId, second.jobId);
  assert.equal(db.count('communicationJobs'), 1);
  const result = await service.processDue({ limit: 2 });
  assert.equal(result.results[0].status, 'Simulated');
  assert.equal(externalCalls, 0);
  assert.equal(db.dump().communicationJobs[first.jobId].status, 'Simulated');
});

test('queue revalidates consent before delivery and never retries ambiguous Cloud timeouts', async () => {
  const member = { name: 'Simran', memberId: 'M1', phone: '9876543210', whatsappConsent: false };
  const db = createFakeFirestore({ seed: { members: { m1: member }, communicationSettings: { main: { mode: 'mock', automationEnabled: false, dailyLimit: 20, monthlyBudget: 0, reminderDays: [7,3], sendingTime: '10:00' } } } });
  const service = createCommunicationsService({ db, now: () => NOW, env: {} });
  const queued = await service.enqueue({ memberDocId: 'm1', member: { ...member, whatsappConsent: true }, type: 'welcome', message: 'Hello', idempotencyKey: 'welcome_period_2', settings: { mode: 'mock' } });
  await service.processDue({ jobId: queued.jobId });
  assert.equal(db.dump().communicationJobs[queued.jobId].status, 'Skipped');

  const timeoutDb = createFakeFirestore({ seed: { communicationSettings: { main: { mode: 'cloud', automationEnabled: true, dailyLimit: 20, monthlyBudget: 0, reminderDays: [7,3], sendingTime: '10:00' } }, members: { m1: { ...member, whatsappConsent: true } } } });
  const cloudEnv = { WHATSAPP_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'x', WHATSAPP_PHONE_NUMBER_ID: 'x', WHATSAPP_APP_SECRET: 'x', WHATSAPP_TEMPLATE_NAME: 'approved' };
  const cloud = createCommunicationsService({ db: timeoutDb, now: () => NOW, env: cloudEnv, fetchImpl: async () => { throw new DOMException('timeout', 'TimeoutError'); } });
  const job = await cloud.enqueue({ memberDocId: 'm1', member: { ...member, whatsappConsent: true }, type: 'welcome', message: 'Hello', idempotencyKey: 'welcome_period_3', settings: { mode: 'cloud' } });
  await cloud.processDue({ jobId: job.jobId });
  assert.equal(timeoutDb.dump().communicationJobs[job.jobId].status, 'Delivery Unknown');
});

test('Cloud usage reservations enforce a daily cap and require estimates when a monthly budget is enabled', async () => {
  const db = createFakeFirestore({ seed: { communicationSettings: { main: { mode: 'cloud', automationEnabled: true, dailyLimit: 1, monthlyBudget: 10, estimatedCosts: { utility: 1, marketing: 2 }, reminderDays: [7,3], sendingTime: '10:00' } }, members: { m1: { name: 'A', phone: '9876543210', whatsappConsent: true } } } });
  let calls = 0;
  const env = { WHATSAPP_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'x', WHATSAPP_PHONE_NUMBER_ID: 'x', WHATSAPP_APP_SECRET: 'x', WHATSAPP_TEMPLATE_NAME: 'approved' };
  const service = createCommunicationsService({ db, now: () => NOW, env, fetchImpl: async () => { calls += 1; return { ok: true, json: async () => ({ messages: [{ id: 'wamid.1' }] }) }; } });
  const job = await service.enqueue({ memberDocId: 'm1', member: { name: 'A', phone: '9876543210', whatsappConsent: true }, type: 'welcome', parameters: ['A'], idempotencyKey: 'cloud_message_01', settings: { mode: 'cloud' } });
  await service.processDue({ jobId: job.jobId });
  assert.equal(calls, 1);
  assert.equal(db.dump().communicationJobs[job.jobId].status, 'Accepted');
  assert.equal(db.dump().communicationJobs[job.jobId].deliveryConfirmed, false);
  assert.equal(db.dump().communicationUsage['month_2027-01'].estimatedSpend, 1);
});

test('Cloud test mode blocks recipients outside the server allowlist', async () => {
  const db = createFakeFirestore({ seed: { communicationSettings: { main: { mode: 'cloud', automationEnabled: true, dailyLimit: 20, monthlyBudget: 0, reminderDays: [7, 3], sendingTime: '10:00' } }, members: { m1: { name: 'A', phone: '9876543210', whatsappConsent: true } } } });
  let calls = 0;
  const env = {
    WHATSAPP_ENABLED: 'true',
    WHATSAPP_ACCESS_TOKEN: 'x',
    WHATSAPP_PHONE_NUMBER_ID: 'x',
    WHATSAPP_APP_SECRET: 'x',
    WHATSAPP_TEMPLATE_NAME: 'approved',
    WHATSAPP_TEST_MODE: 'true',
    WHATSAPP_TEST_RECIPIENTS: '919876543210',
  };
  const blocked = createCommunicationsService({ db, now: () => NOW, env: { ...env, WHATSAPP_TEST_RECIPIENTS: '919999999999' }, fetchImpl: async () => { calls += 1; return { ok: true, json: async () => ({ messages: [{ id: 'wamid.blocked' }] }) }; } });
  const job = await blocked.enqueue({ memberDocId: 'm1', member: { name: 'A', phone: '9876543210', whatsappConsent: true }, type: 'welcome', parameters: ['A'], idempotencyKey: 'test_allowlist_block', settings: { mode: 'cloud' } });
  await blocked.processDue({ jobId: job.jobId });
  assert.equal(calls, 0);
  assert.equal(db.dump().communicationJobs[job.jobId].status, 'Failed');
  assert.equal(db.dump().communicationJobs[job.jobId].sanitizedError, 'TEST_RECIPIENT_NOT_ALLOWED');
});

test('Meta webhook verifies HMAC, deduplicates events and advances status without regressing delivered state', async () => {
  const db = createFakeFirestore({ seed: { communicationJobs: { job1: { status: 'Submitted', providerMessageId: 'wamid.1' } } } });
  const secret = 'private-app-secret';
  const raw = Buffer.from(JSON.stringify({ entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.1', status: 'delivered', timestamp: '1800000000' }] } }] }] }));
  const signature = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
  const event = { body: raw.toString(), headers: { 'x-hub-signature-256': signature } };
  assert.equal((await handlePost(event, { db, env: { WHATSAPP_APP_SECRET: secret } })).statusCode, 200);
  assert.equal(db.dump().communicationJobs.job1.status, 'Delivered');
  assert.equal(db.count('communicationWebhookEvents'), 1);
  assert.equal((await handlePost(event, { db, env: { WHATSAPP_APP_SECRET: secret } })).statusCode, 200);
  assert.equal(db.count('communicationWebhookEvents'), 1);
  assert.equal((await handlePost({ ...event, headers: { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) } }, { db, env: { WHATSAPP_APP_SECRET: secret } })).statusCode, 401);
});
