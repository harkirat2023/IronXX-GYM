'use strict';

/**
 * Non-destructive financial reconciliation.
 *
 * Default mode is DRY RUN: it only reports drift. Pass `--apply` to:
 *   1. Correct the price of the confirmed plan catalogue entries when a known
 *      plan document has drifted (for example the legacy ₹1,499 price on
 *      `plan-1-month`).
 *   2. Recompute the derived member summary fields (`totalFee`, `amountPaid`,
 *      `pendingBalance`) from the canonical finance engine.
 *
 * It NEVER edits historical membership period fees/dates, payment amounts,
 * adjustments, receipts or legacy payment snapshots, and it never deletes or
 * creates documents. Missing plans are left to the opt-in seed script.
 */

const { getDb } = require('../netlify/lib/firebase-admin');
const { buildFinancialLedger, toPaise, fromPaise } = require('../netlify/lib/finance');
const { CONFIRMED_PLANS } = require('./seed-membership-plans');

function docsWithIds(snapshot) {
  return snapshot.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) }));
}

function parseArgs(argv = process.argv.slice(2)) {
  const args = Array.isArray(argv) ? argv : [];
  return {
    apply: args.includes('--apply'),
    help: args.includes('--help') || args.includes('-h'),
  };
}

/**
 * Compute and optionally apply reconciliation changes.
 * Tests can inject a fake Firestore-compatible `db`.
 */
async function reconcileFinancials({ db, apply = false, now = new Date() } = {}) {
  if (!db) throw new Error('A Firestore-compatible db is required.');
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();

  const [plansSnap, membersSnap, periodsSnap, paymentsSnap, adjustmentsSnap] = await Promise.all([
    db.collection('plans').get(),
    db.collection('members').get(),
    db.collection('membershipPeriods').get(),
    db.collection('payments').get(),
    db.collection('membershipAdjustments').get().catch(() => ({ docs: [] })),
  ]);

  const plansById = new Map(docsWithIds(plansSnap).map((plan) => [plan.id, plan]));
  const planChanges = [];
  for (const confirmed of CONFIRMED_PLANS) {
    const existing = plansById.get(confirmed.id);
    if (!existing) {
      planChanges.push({
        id: confirmed.id,
        action: 'missing-plan-not-created',
        expectedPrice: confirmed.price,
        currentPrice: null,
        note: 'Run the opt-in seed script if this plan should exist; reconciliation never creates plans.',
      });
      continue;
    }
    if (toPaise(existing.price) !== toPaise(confirmed.price)) {
      planChanges.push({
        id: confirmed.id,
        name: existing.name || confirmed.name,
        action: 'would-update-price',
        fromPrice: Number(existing.price) || 0,
        toPrice: confirmed.price,
      });
    }
  }

  const members = docsWithIds(membersSnap);
  const periods = docsWithIds(periodsSnap);
  const payments = docsWithIds(paymentsSnap);
  const adjustments = docsWithIds(adjustmentsSnap);
  const ledger = buildFinancialLedger({ members, periods, payments, adjustments, today: nowIso.slice(0, 10) });

  const memberSummaryChanges = [];
  const memberUpdates = [];
  const periodDriftWarnings = [];
  const periodMap = new Map(periods.map((period) => [period.id, period]));

  for (const member of members) {
    const enriched = ledger.memberMap.get(member.id);
    if (!enriched) continue;
    const finance = enriched.finance;
    const nextValues = {
      totalFee: finance.totalFee,
      amountPaid: finance.amountPaid,
      pendingBalance: finance.pendingBalance,
    };
    const diffs = {};
    for (const [field, nextValue] of Object.entries(nextValues)) {
      const currentValue = Number(member[field]) || 0;
      if (toPaise(currentValue) !== toPaise(nextValue)) {
        diffs[field] = { from: fromPaise(toPaise(currentValue)), to: fromPaise(toPaise(nextValue)) };
      }
    }
    if (Object.keys(diffs).length) {
      memberSummaryChanges.push({
        memberDocId: member.id,
        memberId: member.memberId || '',
        name: member.name || '',
        action: apply ? 'updated-member-summary' : 'would-update-member-summary',
        changes: diffs,
        preserved: 'Membership period fees/dates, payment records and legacy snapshots were not modified.',
      });
      memberUpdates.push({ memberDocId: member.id, nextValues, diffs });
    }

    for (const period of finance.periods || []) {
      const stored = periodMap.get(period.id) || period.period || {};
      const derivedAmountPaid = period.received;
      const derivedStatus = period.paymentStatusRaw;
      if ((stored.amountPaid != null && toPaise(stored.amountPaid) !== toPaise(derivedAmountPaid))
        || (stored.paymentStatus && stored.paymentStatus !== derivedStatus)) {
        periodDriftWarnings.push({
          memberDocId: member.id,
          periodId: period.id,
          stored: { amountPaid: stored.amountPaid, paymentStatus: stored.paymentStatus },
          canonical: { amountPaid: derivedAmountPaid, paymentStatus: derivedStatus },
          note: 'Reported only. Period documents are left untouched because historical records are not rewritten.',
        });
      }
    }
  }

  if (apply) {
    for (const change of planChanges) {
      if (change.action !== 'would-update-price') continue;
      await db.collection('plans').doc(change.id).update({ price: change.toPrice, updatedAt: nowIso });
      change.action = 'updated-price';
    }
    for (const update of memberUpdates) {
      await db.collection('members').doc(update.memberDocId).update({
        ...update.nextValues,
        updatedAt: nowIso,
      });
    }
  }

  return {
    mode: apply ? 'apply' : 'dry-run',
    generatedAt: nowIso,
    writesPerformed: apply,
    planChanges,
    memberSummaryChanges,
    periodDriftWarnings,
    preserved: [
      'Historical membership period amounts, dates and lifecycle snapshots',
      'Payment records and legacy ₹1,499 payment snapshots',
      'Discount/waiver audit documents',
      'No document was deleted or created',
    ],
  };
}

async function main() {
  const args = parseArgs();
  if (args.help) {
    console.log('Usage: node --env-file=.env scripts/reconcile-financials.js [--apply]');
    console.log('Without --apply this script is a read-only dry run.');
    return;
  }
  const result = await reconcileFinancials({ db: getDb(), apply: args.apply });
  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Reconciliation failed (${error && error.code ? error.code : error && error.name ? error.name : 'Error'}).`);
    process.exitCode = 1;
  });
}

module.exports = { reconcileFinancials, parseArgs };
