import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const app = read('js/app.js');
const auth = read('js/auth.js');
const css = read('css/styles.css');

test('owner login gates access with a refreshed server-signed owner claim', () => {
  assert.match(auth, /import \{ firebaseConfig \} from '\.\/firebase-config\.js';/);
  assert.match(auth, /result\.claims\.owner === true/);
  // Claim check must be against a freshly refreshed token, both on restore and on login.
  assert.equal((auth.match(/getIdTokenResult\(true\)/g) || []).length >= 2, true);
  assert.match(auth, /auth\.signOut\(\)/);
  assert.match(auth, /params\.get\('error'\) === 'not-owner'/);
  assert.match(auth, /NOT_OWNER_MESSAGE/);
  // Never route to the dashboard without the owner check.
  const redirects = auth.match(/window\.location\.replace\(DASHBOARD_URL\)/g) || [];
  assert.equal(redirects.length, 2);
});

test('dashboard verifies the owner claim, forces refresh and signs out non-owner accounts', () => {
  assert.match(app, /getIdTokenResult\(true\)/);
  assert.match(app, /claims\.owner === true/);
  assert.match(app, /auth\.signOut\(\)/);
  assert.match(app, /\$\{LOGIN_URL\}\?error=not-owner/);
  // The owner claim check must happen before the dashboard shell is shown.
  const claimIdx = app.indexOf('getIdTokenResult(true)');
  const shellIdx = app.indexOf("shell.classList.add('active')", claimIdx);
  assert.equal(claimIdx > 0 && shellIdx > claimIdx, true);
});

test('owner-only mutations go through authorized Netlify Function endpoints with a Bearer token', () => {
  const post = app.slice(app.indexOf('async function authorizedPost'), app.indexOf('function friendlyError'));
  assert.match(post, /fetch\(path, \{/);
  assert.match(post, /method: 'POST'/);
  assert.match(post, /'Content-Type': 'application\/json'/);
  assert.match(post, /Authorization: 'Bearer ' \+ token/);
  assert.match(post, /user\.getIdToken\(options\.refresh === true\)/);
  assert.match(post, /err\.status = res\.status/);
  assert.match(post, /err\.minStartDate = data\.minStartDate/);

  for (const endpoint of ['/api/create-member', '/api/renew-membership', '/api/record-payment', '/api/convert-lead']) {
    assert.equal(app.includes(`authorizedPost('${endpoint}'`), true, `missing client call to ${endpoint}`);
  }
  // Each mutation generates an idempotency key and sends it.
  assert.equal((app.match(/idempotencyKey\b/g) || []).length >= 8, true);
  assert.match(app, /function randomKey\(\)/);
  assert.match(app, /crypto\.randomUUID\(\)/);
});

test('lead conversion no longer creates a member directly and uses the server conversion flow', () => {
  // The old bug wrote membership with expiryDate = today. Conversion now goes
  // through the transactional endpoint and shows the resulting period expiry.
  assert.equal(/expiryDate:\s*today\(\)/.test(app), false);
  assert.match(app, /authorizedPost\('\/api\/convert-lead', \{/);
  assert.match(app, /leadId: id/);
  assert.match(app, /planId: p\.id/);
  assert.match(app, /startDate,/);
  assert.match(app, /amountPaid: paid/);
  assert.match(app, /res\.period && res\.period\.expiryDate/);
});

test('membership creation, renewal history and detail views use the Phase 2 schema', () => {
  // New members are created via the API (member + period + payment atomically).
  assert.match(app, /authorizedPost\('\/api\/create-member', \{/);
  assert.match(app, /calculateExpiryDate\(startDate, Number\(opt\.dataset\.days\) \|\| 0\)/);

  // Member detail reads canonical period history from the shared ledger.
  assert.match(app, /const \[ledger, attSnap\] = await Promise\.all\(\[loadLedger\(\), db\.collection\('attendance'\)\.get\(\)\]\)/);
  assert.match(app, /const periods = periodsForMember\(ledger, id\)/);
  assert.match(app, /Membership History/);
  assert.match(app, /Payment History/);
  assert.match(app, /daysRemaining\(/);
  assert.match(app, /m\.finance\.membershipStatus/);
  assert.match(app, /renewMember\(/);

  // Renewal uses the API, canonical constraints and the compact renewal modal.
  assert.match(app, /authorizedPost\('\/api\/renew-membership', \{/);
  assert.match(app, /Finance\.getRenewalConstraints\(\{ member: m, periods: existingPeriods, today: todayStr \}\)/);
  assert.match(app, /const minStart = constraints\.minStartDate/);
  assert.match(app, /Finance\.validateRenewalStart\(\{ startDate, durationDays: p\.days, member: m, periods: existingPeriods, today: todayStr \}\)/);
  assert.match(app, /min="\$\{esc\(minStart\)\}"/);
  assert.match(app, /Finance\.computePaymentStatus\(p\.price, safePaid\)/);
  assert.match(app, /Existing Outstanding/);
  assert.match(app, /Combined Outstanding/);
  assert.match(app, /id="rnPaid" name="amountPaid" type="number" min="0" step="0\.01" value="0"/);
  assert.match(app, /id="rnMethodGroup" hidden/);
  assert.match(app, /id="rnPayFull"/);
  assert.match(app, /id="rnSubmit">Confirm Renewal/);
  assert.match(app, /size: 'renewal'/);
  assert.match(app, /receipts are generated only after the period is fully settled/);
});

test('payments apply to the exact period via the API, save only, and attendance stores memberDocId', () => {
  assert.match(app, /authorizedPost\('\/api\/record-payment', \{/);
  assert.match(app, /authorizedPost\('\/api\/record-adjustment', \{/);
  assert.match(app, /memberDocId,/);
  assert.match(app, /periodId,/);
  assert.equal(app.includes('printReceipt('), false, 'payments must never auto-generate or print receipts');
  assert.match(app, /Payment saved\. No receipt was generated automatically\./);
  assert.match(app, /No receipt is generated or downloaded automatically/);
  assert.match(app, /data-payment-tab="history"/);
  assert.match(app, /id="memberPaymentsTable"><thead><tr><th>Member ID<\/th><th>Name<\/th><th>Receipt<\/th><th>Amount<\/th><th>Payment Status<\/th><th>Method<\/th><th>Payment Date<\/th><th>Current Plan<\/th><th>Renewed Plan<\/th><th>Actions<\/th><\/tr><\/thead>/);
  assert.match(app, /id="transactionHistoryTable"><thead><tr><th>Transaction ID<\/th><th>Member ID<\/th><th>Member name<\/th><th>Membership period<\/th><th>Plan snapshot<\/th><th>Amount<\/th><th>Payment method<\/th><th>Payment date<\/th><th>Transaction type<\/th><th>Reference\/notes<\/th><\/tr><\/thead>/);
  assert.match(app, /Discount &amp; Waiver Audit/);
  assert.match(app, /function renderManageDueModal/);
  assert.match(app, /id="duePaySubmit">Save Payment/);
  assert.match(app, /id="dueAdjSubmit">Apply Adjustment/);

  // Legacy payments/attendance records match by either document ID or business Member ID.
  assert.match(app, /p\.memberDocId === id \|\| p\.memberId === id \|\| \(m\.memberId && p\.memberId === m\.memberId\)/);
  assert.match(app, /a\.memberDocId === id \|\| a\.memberId === id \|\| \(m\.memberId && a\.memberId === m\.memberId\)/);

  // Check-in records both the Firestore doc ID and business Member ID.
  assert.match(app, /attendance'\)\.add\(\{ memberDocId: m\.id, memberId: m\.memberId/);
});

test('dates use Asia/Kolkata and live status helpers from the shared membership module', () => {
  assert.match(app, /todayInIst,/);
  assert.match(app, /from '\.\/membership\.js';/);
  assert.match(app, /function today\(\) \{\s*return todayInIst\(new Date\(\)\);\s*\}/);
  const derivedToday = app.match(/toISOString\(\)\.slice\(0, 10\)/g) || [];
  // No raw UTC date slicing left in the dashboard date helpers.
  assert.equal(derivedToday.length, 0);
});

test('reports, exports and backups include Phase 2 collections and canonical ledger filters', () => {
  assert.match(app, /const active = liveMembers\.filter\(\(m\) => \['Active', 'Expiring Soon'\]\.includes\(m\.finance\.membershipStatus\)\)\.length/);
  assert.match(app, /const expiredMembers = liveMembers\.filter\(\(m\) => m\.finance\.membershipStatus === 'Expired'\)/);
  assert.match(app, /async function exportPending\(\)/);
  assert.match(app, /const ledger = await loadLedger\(\);/);
  assert.match(app, /Finance\.isPaymentRevenue\(p\)/);
  for (const col of ['members', 'membershipPeriods', 'plans', 'payments', 'membershipAdjustments', 'attendance', 'leads', 'expenses', 'staff', 'salaryPayments', 'gymInfo', 'siteContent', 'staffAttendance', 'staffTasks', 'reminders', 'membershipApplications', 'communicationSettings', 'messageLogs']) {
    assert.match(app, new RegExp(`backupJSON[\\s\\S]*'${col}'`), `backupJSON should export ${col}`);
  }
  assert.match(app, /Finance\.isInactiveMember\(m\)/);
});

test('styles define status, payment and summary classes used by the dashboard', () => {
  for (const cls of ['.badge--active', '.badge--expiring-soon', '.badge--expired', '.badge--upcoming', '.badge--inactive', '.badge--paid', '.badge--partial', '.badge--pending', '.member-summary', '.renew-summary', '.table-scroll', '.modal-actions']) {
    assert.equal(css.includes(cls), true, `missing CSS class ${cls}`);
  }
});

test('dashboard uses initials avatars, has no member upload path, and offers local PDF receipts', () => {
  assert.match(app, /function memberInitials\(name\)/);
  assert.match(app, /member-avatar/);
  assert.doesNotMatch(app, /firebase\.storage\(|storage\.ref\(|getUserMedia\(/);
  assert.match(app, /Download PDF/);
  assert.match(app, /Preview \/ Print/);
  assert.match(app, /pdf\.output\('blob'\)/);
});

test('dashboard renders eight data-backed KPI actions, real payment trend, alerts and quick actions', () => {
  assert.match(app, /dashboard-kpis/);
  assert.match(app, /Monthly Collection Trend/);
  assert.match(app, /payArr\.filter\(\(p\) => Finance\.isPaymentRevenue\(p\) && String\(p\.date \|\| ''\)\.startsWith\(m\)\)/);
  assert.match(app, /data-dash-view="payments"/);
  assert.match(app, /dashAddMember/);
  assert.match(app, /dashPay/);
  assert.match(app, /dashReport/);
  assert.match(app, /Pending Applications/);
});
