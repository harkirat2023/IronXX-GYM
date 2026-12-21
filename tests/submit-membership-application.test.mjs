import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFakeFirestore } from './helpers/fake-firestore.mjs';

const require = createRequire(import.meta.url);
const { createHandler } = require('../netlify/functions/submit-membership-application.js');
const event = (body) => ({ httpMethod: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const valid = () => ({ name: 'Amanpreet Singh', phone: '9876543210', planId: 'monthly', joiningDate: '2026-12-25', termsAccepted: true, paymentPreference: 'At Gym' });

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

test('duplicate application from the same phone is blocked during the dedupe window', async () => {
  const db = createFakeFirestore({ seed: { plans: { monthly: { name: 'Monthly', price: 1200, days: 30, active: true } } } });
  const handler = createHandler({ getDb: () => db, now: () => 1800000000000 });
  assert.equal((await handler(event(valid()))).statusCode, 200);
  assert.equal((await handler(event(valid()))).statusCode, 409);
  assert.equal(db.count('membershipApplications'), 1);
});

