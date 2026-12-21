import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeFirestore } from './helpers/fake-firestore.mjs';

const require = createRequire(import.meta.url);
const { createHandler } = require('../netlify/functions/submit-membership-application.js');
const { CONFIRMED_PLANS } = require('../scripts/seed-membership-plans.js');
const event = (body) => ({ httpMethod: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const valid = () => ({ name: 'Amanpreet Singh', phone: '9876543210', planId: 'monthly', joiningDate: '2026-12-25', termsAccepted: true, paymentPreference: 'At Gym' });

test('confirmed plan seed is deterministic and leaves promotional variants disabled', () => {
  assert.deepEqual(CONFIRMED_PLANS.map(({ name, days, price }) => [name, days, price]), [
    ['1 Month', 30, 1500], ['3 Months', 90, 4000], ['3 Months + 15 Days', 105, 4000],
    ['6 Months', 180, 7500], ['6 Months + 1 Month Free', 210, 7500], ['1 Year', 365, 13000], ['1 Year + 2 Months', 425, 13000],
  ]);
  assert.equal(new Set(CONFIRMED_PLANS.map((plan) => plan.id)).size, 7);
  assert.ok(CONFIRMED_PLANS.every((plan) => plan.promotionEnabled === false));
});

test('application submission checks active Firestore plan and stores Pending request without creating a member', async () => {
  const db = createFakeFirestore({ seed: { plans: { monthly: { name: 'Monthly', price: 1200, days: 30, active: true } } } });
  const handler = createHandler({ getDb: () => db, now: () => 1800000000000 });
  const res = await handler(event(valid()));
  const body = JSON.parse(res.body);
  assert.equal(res.statusCode, 200);
  assert.match(body.applicationId, /^IA-/);
  assert.equal(db.count('membershipApplications'), 1);
  assert.equal(db.count('members'), 0);
  assert.equal(Object.values(db.dump().membershipApplications)[0].status, 'Pending');
});

test('application rejects invalid phone, missing terms and inactive plans', async () => {
  const db = createFakeFirestore({ seed: { plans: { monthly: { name: 'Monthly', price: 1200, days: 30, active: false } } } });
  const handler = createHandler({ getDb: () => db });
  assert.equal((await handler(event({ ...valid(), phone: '123' }))).statusCode, 422);
  assert.equal((await handler(event({ ...valid(), termsAccepted: false }))).statusCode, 422);
  assert.equal((await handler(event(valid()))).statusCode, 422);
  assert.equal(db.count('membershipApplications'), 0);
});

test('application accepts a legacy visible plan schema and stores Firestore price and duration', async () => {
  const db = createFakeFirestore({ seed: { plans: { legacy: { title: 'Legacy Quarterly', validityDays: 105, amount: 4000 } } } });
  const handler = createHandler({ getDb: () => db, now: () => 1800000000000 });
  const response = await handler(event({ ...valid(), planId: 'legacy', planPrice: 1 }));
  assert.equal(response.statusCode, 200);
  const application = Object.values(db.dump().membershipApplications)[0];
  assert.equal(application.planName, 'Legacy Quarterly');
  assert.equal(application.planPrice, 4000);
  assert.equal(application.planDays, 105);
});

test('application rejects plans explicitly hidden from the public site', async () => {
  const db = createFakeFirestore({ seed: { plans: { monthly: { name: 'Monthly', price: 1500, days: 30, public: false } } } });
  const handler = createHandler({ getDb: () => db });
  assert.equal((await handler(event(valid()))).statusCode, 422);
});

test('duplicate application from the same phone is blocked during the dedupe window', async () => {
  const db = createFakeFirestore({ seed: { plans: { monthly: { name: 'Monthly', price: 1200, days: 30, active: true } } } });
  const handler = createHandler({ getDb: () => db, now: () => 1800000000000 });
  assert.equal((await handler(event(valid()))).statusCode, 200);
  assert.equal((await handler(event(valid()))).statusCode, 409);
  assert.equal(db.count('membershipApplications'), 1);
});

