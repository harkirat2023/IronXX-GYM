import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const app = read('js/app.js');
const css = read('css/styles.css');
const dashboard = read('dashboard.html');
const finance = read('js/finance.js');

test('theme variables and status colors match the approved palette', () => {
  const expected = {
    '--bg': '#0b0b0d',
    '--card': '#18181b',
    '--elevated': '#202024',
    '--card2': '#202024',
    '--gold': '#d4af37',
    '--gold-bright': '#f5c451',
    '--gold2': '#f5c451',
    '--text': '#f5f5f5',
    '--muted': '#a1a1aa',
    '--border': '#303036',
    '--success': '#22c55e',
    '--warning': '#f59e0b',
    '--danger': '#ef4444',
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.match(css.toLowerCase(), new RegExp(`${name}\\s*:\\s*${value}`), `${name} should be ${value}`);
  }
  // Renewal modal is compact (620–720px desktop) and the due/receipt modals stay usable.
  const renewalWidth = css.match(/\.modal-content--renewal\{width:(\d+)px/);
  assert.ok(renewalWidth, 'missing renewal modal width');
  assert.ok(Number(renewalWidth[1]) >= 620 && Number(renewalWidth[1]) <= 720);
  for (const cls of ['.badge--active', '.badge--expiring-soon', '.badge--expired', '.badge--upcoming', '.badge--inactive', '.badge--paid', '.badge--partial', '.badge--pending']) {
    assert.equal(css.includes(cls), true, `missing ${cls}`);
  }
});

test('canonical payment status labels map persisted raw keys to the exact UI labels', () => {
  assert.match(finance, /Paid:\s*'Fully Paid'/);
  assert.match(finance, /Partial:\s*'Partially Paid'/);
  assert.match(finance, /Pending:\s*'Pending'/);
  assert.match(app, /function paymentStatusBadge\(/);
  assert.match(app, /function statusBadge\(/);
});

test('Members table has the exact columns with an always-visible inline Member ID textbox', () => {
  assert.match(app, /<table id="mTable"><thead><tr><th>Member ID<\/th><th>Name<\/th><th>Phone<\/th><th>Plan<\/th><th>Status<\/th><th>Expiry<\/th><th>Payment Status<\/th><th>Actions<\/th><\/tr><\/thead>/);
  assert.match(app, /class="inline-id-form inline-id-form--always" data-id-form="\$\{esc\(m\.id\)\}"/);
  assert.match(app, /<input class="inline-id-input" aria-label="Member ID for/);
  assert.match(app, /authorizedPost\('\/api\/update-member-id', \{ memberDocId, memberId, idempotencyKey: randomKey\(\) \}\)/);
  assert.match(app, /Receipt history keeps its original snapshots/);
});

test('Payments page renders the exact member payments and transaction history columns', () => {
  assert.match(app, /data-payment-tab="members">Member Payments<\/button>/);
  assert.match(app, /data-payment-tab="history">Transaction History<\/button>/);
  assert.match(app, /<table id="memberPaymentsTable"><thead><tr><th>Member ID<\/th><th>Name<\/th><th>Receipt<\/th><th>Amount<\/th><th>Payment Status<\/th><th>Method<\/th><th>Payment Date<\/th><th>Current Plan<\/th><th>Renewed Plan<\/th><th>Actions<\/th><\/tr><\/thead>/);
  assert.match(app, /<table id="transactionHistoryTable"><thead><tr><th>Transaction ID<\/th><th>Member ID<\/th><th>Member name<\/th><th>Membership period<\/th><th>Plan snapshot<\/th><th>Amount<\/th><th>Payment method<\/th><th>Payment date<\/th><th>Transaction type<\/th><th>Reference\/notes<\/th><\/tr><\/thead>/);
  // Every period (including unpaid/zero-payment periods) becomes a financial row.
  assert.match(app, /function renderPayments\(/);
  assert.match(app, /ledger\.periods/);
  assert.match(app, /Discount &amp; Waiver Audit/);
});

test('renewal modal is compact, defaults paid to zero and never auto-generates receipts', () => {
  assert.match(app, /id="rnPaid" name="amountPaid" type="number" min="0" step="0\.01" value="0" required/);
  assert.match(app, /id="rnMethodGroup" hidden/);
  assert.match(app, /id="rnPayFull">Pay Full<\/button>/);
  assert.match(app, /<summary>Advanced Details<\/summary>/);
  assert.match(app, /<span>Duration<\/span>/);
  assert.match(app, /<span>New Expiry<\/span>/);
  assert.match(app, /<span>Plan Fee<\/span>/);
  assert.match(app, /Existing Outstanding/);
  assert.match(app, /Combined Outstanding/);
  assert.match(app, /id="rnSubmit">Confirm Renewal<\/button>/);
  assert.match(app, /receipts are generated only after the period is fully settled/);
  assert.match(app, /submitting = true;/);
  assert.match(app, /submitBtn\.disabled = true/);
  assert.equal(app.includes('printReceipt('), false);
  assert.equal(app.includes('autoOpenReceipt'), false);
});

test('Manage Due targets an exact period and supports payment plus audited adjustment', () => {
  assert.match(app, /function renderManageDueModal\(ledger, memberDocId, targetPeriodId = ''\)/);
  assert.match(app, /id="duePeriodSwitch"/);
  assert.match(app, /<h4>Receive Payment<\/h4>/);
  assert.match(app, /<h4>Apply Discount \/ Waiver<\/h4>/);
  assert.match(app, /id="duePaySubmit">Save Payment<\/button>/);
  assert.match(app, /id="dueAdjSubmit">Apply Adjustment<\/button>/);
  assert.match(app, /const reason = String\(\$\('#dueAdjReason'\)\?\.value \|\| ''\)\.trim\(\)/);
  assert.match(app, /No receipt is generated or downloaded automatically/);
  assert.match(app, /authorizedPost\('\/api\/record-adjustment', \{/);
  assert.match(app, /const fresh = await loadLedger\(\);/);
});

test('global Record Payment form selects member and exact outstanding period and saves only', () => {
  assert.match(app, /async function paymentForm\(preselectMemberId = '', preselectPeriodId = ''\)/);
  assert.match(app, /<label for="payMember">Member<\/label>/);
  assert.match(app, /<label for="payPeriod">Outstanding membership period<\/label>/);
  assert.match(app, /id="payPeriodInfo"/);
  assert.match(app, /<span>Fee<\/span>.*<span>Paid<\/span>.*<span>Due<\/span>/s);
  assert.match(app, /id="paySubmit">Save Payment<\/button>/);
  assert.match(app, /Payment saved\. No receipt was generated automatically\./);
  assert.match(app, /legacyBaseline: Boolean\(option\.legacy\)/);
});

test('receipts are owner-only, on-demand jsPDF generation for settled periods with branding, lines and items', () => {
  assert.match(dashboard, /jspdf@2\.5\.2\/dist\/jspdf\.umd\.min\.js/);
  assert.match(app, /async function openPeriodReceipt\(memberDocId, periodId\)/);
  assert.match(app, /if \(!\(await requireOwnerClaim\(\)\)\) return;/);
  assert.match(app, /if \(!pf\.canGenerateReceipt \|\| pf\.duePaise !== 0\)/);
  assert.match(app, /WAIVER SETTLEMENT STATEMENT/);
  assert.match(app, /CONSOLIDATED PAYMENT RECEIPT/);
  assert.match(app, /MEMBERSHIP PAYMENT RECEIPT/);
  assert.match(app, /const JsPDF = window\.jspdf && window\.jspdf\.jsPDF/);
  assert.match(app, /IRONX/);
  assert.match(app, /Stable receipt number:/);
  assert.match(app, /Outstanding balance: Rs\. 0\.00/);
  assert.match(app, /id="periodReceiptDownload"[^>]*>Download PDF<\/button>/);
  assert.match(app, /id="periodReceiptPreview"[^>]*>Preview \/ Print<\/button>/);
  assert.doesNotMatch(app, /firebase\.storage\(|storage\.ref\(/);
});

test('views reload the canonical ledger and mutations invalidate cached data', () => {
  assert.match(app, /async function loadLedger\(\{ fresh = true \} = \{\}\)/);
  assert.match(app, /if \(!fresh && ledgerCache\) return ledgerCache;/);
  assert.match(app, /ledgerCache = ledger;/);
  assert.equal((app.match(/invalidateLedger\(\)/g) || []).length >= 6, true);
  assert.match(app, /await renderView\(currentView\);/);
});
