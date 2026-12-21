'use strict';

// Creates only missing documents. This script is intentionally opt-in and is
// never called by the application or deployment pipeline.
const { getDb } = require('../netlify/lib/firebase-admin');

const CONFIRMED_PLANS = Object.freeze([
  { id: 'plan-1-month', name: '1 Month', days: 30, price: 1500, order: 10, promotionEnabled: false },
  { id: 'plan-3-months', name: '3 Months', days: 90, price: 4000, order: 20, promotionEnabled: false },
  { id: 'plan-3-months-15-days', name: '3 Months + 15 Days', days: 105, price: 4000, order: 21, promotionEnabled: false },
  { id: 'plan-6-months', name: '6 Months', days: 180, price: 7500, order: 30, promotionEnabled: false },
  { id: 'plan-6-months-1-month-free', name: '6 Months + 1 Month Free', days: 210, price: 7500, order: 31, promotionEnabled: false },
  { id: 'plan-1-year', name: '1 Year', days: 365, price: 13000, order: 40, promotionEnabled: false },
  { id: 'plan-1-year-2-months', name: '1 Year + 2 Months', days: 425, price: 13000, order: 41, promotionEnabled: false },
]);

async function seedMissingPlans(db = getDb()) {
  const results = [];
  for (const plan of CONFIRMED_PLANS) {
    const ref = db.collection('plans').doc(plan.id);
    const snapshot = await ref.get();
    if (snapshot.exists) {
      results.push({ id: plan.id, action: 'kept-existing' });
      continue;
    }
    await ref.create({
      name: plan.name,
      days: plan.days,
      price: plan.price,
      durationLabel: plan.name,
      benefits: [],
      order: plan.order,
      active: true,
      popular: false,
      promotionEnabled: plan.promotionEnabled,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    results.push({ id: plan.id, action: 'created' });
  }
  return results;
}

if (require.main === module) {
  seedMissingPlans().then((results) => {
    for (const item of results) console.log(`${item.action}: ${item.id}`);
  }).catch((error) => {
    console.error(`Seed failed (${error && error.code ? error.code : error && error.name ? error.name : 'Error'}).`);
    process.exitCode = 1;
  });
}

module.exports = { CONFIRMED_PLANS, seedMissingPlans };
