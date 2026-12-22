# Membership lifecycle

## Records

- `members/{memberDocId}` holds the current profile (including `memberId`,
  contact, WhatsApp consent fields) and cached derived totals
  (`totalFee`, `amountPaid`, `pendingBalance`) plus `currentPeriodId`,
  `latestScheduledPeriodId`/`latestScheduledExpiry`. `memberDocId` is immutable.
- `membershipPeriods/{periodId}` is an append-only logical membership period
  with plan/fee snapshots, `startDate`, inclusive `expiryDate`, duration,
  renewal link and `paymentIds`. Periods are never rewritten to change
  historical dates or fees; only derived `amountPaid`, `paymentStatus`,
  `paymentIds` and `updatedAt` move as payments/adjustments are recorded.
- `payments/{paymentId}` stores each payment with member/plan/period snapshot,
  method, date, amount, per-transaction `receiptNo` (reference only) and
  `paymentType` (`New Membership`, `Membership Renewal`, `Balance Payment`,
  `Legacy Balance Payment`, `General Payment`).
- `membershipAdjustments/{adjustmentId}` stores immutable audited `Discount`
  or `Waiver` records. Discounts reduce the payable amount; discounts and
  waivers never count as revenue.
- `memberIdIndex` maps each business Member ID to its immutable document ID.
  `membershipOperationKeys` stores idempotency results so retries return the
  original result without creating duplicate records.
- `members.legacyBaseline` optionally snapshots the original agreed
  `totalFee`/`amountPaid` of a legacy member (one with no period history) when
  its first canonical period is created. The baseline stays part of member
  totals and is preserved across renewals.
- The `payments` and `membershipAdjustments` collections are readable by the
  owner claim only and are written exclusively through owner-authenticated,
  transactional Netlify functions.

## Canonical finance

Both backend (`netlify/lib/finance.js`) and dashboard (`js/finance.js`) use the
same model on integer paise:

- Period: `fee = period.amount`; `discount`/`waiver` from audited adjustments;
  `netFee = fee − discount − waiver`; `received` from verified linked payments
  (legacy `amountPaid` fallback only when no linked payment docs exist);
  `due = max(0, netFee − received)`; raw status `Pending`/`Partial`/`Paid`
  with display labels `Pending`/`Partially Paid`/`Fully Paid`.
  `Reversed` payments are excluded from revenue and received totals.
- Member: sums canonical period finances plus any preserved legacy baseline;
  computes display `membershipStatus` (`Active`, `Expiring Soon`, `Expired`,
  `Upcoming`, `Inactive`) from Asia/Kolkata date-only comparisons.
- Revenue helpers count only payment revenue; discounts and waivers are
  contra-revenue/audit entries and are excluded. `buildFinancialLedger()`
  joins members, periods, payments and adjustments into enriched periods,
  ledger rows (one per membership period, including unpaid/zero-payment
  periods) and summaries.

## Dates and status rules

- All dates are date-only strings interpreted in Asia/Kolkata (`todayInIst`).
- Expiry is inclusive: `expiryDate = startDate + durationDays − 1`.
- A renewal period must start on or after the day after the latest active or
  scheduled non-cancelled expiry; expired members default to starting today.
  Renewal dates may not overlap any existing non-cancelled period.
- Display status thresholds: `Active` (inside current period),
  `Expiring Soon` (within the documented near-expiry window), `Expired`,
  `Upcoming` (a scheduled future period starts later), `Inactive`
  (explicitly/auto inactive).

## Operations

All write operations are owner-only Netlify endpoints that verify a Firebase
ID token with the server-signed `owner === true` claim and run inside one
Firestore transaction with writes after reads and an idempotency key.

- **Create member** — `POST /api/create-member`: validates fields, checks
  uniqueness against `memberIdIndex` and legacy member rows, snapshots the
  selected plan, creates member + first period + optional initial payment +
  index + idempotency record atomically. A new member (even with ₹0 paid)
  appears immediately in Members and in Member Payments as one pending row.
- **Renew membership** — `POST /api/renew-membership`: validates start date
  and overlap against stored periods, snapshots the current plan price/duration,
  creates the new period, optional payment (frontend defaults amount paid to
  ₹0; backend defaults omitted amount to full price for direct API callers),
  updates member snapshot and canonical totals. For a legacy member with no
  periods, captures `legacyBaseline` before recomputing.
- **Record payment** — `POST /api/record-payment`: requires an explicit
  `periodId` whenever the member has non-cancelled periods (otherwise
  `PERIOD_REQUIRED`); legacy no-period payments may omit it, and payments
  against a preserved legacy balance use `legacyBaseline: true`. Rejects
  amounts above the selected period/balance due (no negative balances), creates
  the payment and updates the period's payment list/derived status and member
  totals atomically.
- **Apply discount/waiver** — `POST /api/record-adjustment`: applies an
  audited `Discount` or `Waiver` to one exact period, requires a reason,
  rejects amounts above outstanding due and settled/cancelled periods, writes
  the immutable adjustment and updates derived period/member values. Records
  the owner UID and never alters historical fee snapshots or counts as revenue.
- **Update Member ID** — `POST /api/update-member-id`: changes the business
  `memberId` on the member document and transactionally updates/removes
  `memberIdIndex` entries with server uniqueness checks. Existing period and
  payment documents keep their immutable snapshot IDs; the dashboard joins
  current display IDs via `memberDocId` while preserving historical receipt
  snapshots.
- **Convert lead** — `POST /api/convert-lead`: allocates the next Member ID,
  validates the plan/date, creates member + period + optional payment + index
  and marks the lead `Joined` atomically.
- **Membership applications** — public `POST /api/submit-membership-application`
  validates/dedupes applications (including reported UPI/UTR state) into
  `membershipApplications`. Owner `POST /api/review-membership-application`
  verifies/rejects a reported UPI payment (recording `verifiedUtrIndex` for
  duplicate protection) and approves or rejects the application. Approval
  creates the member/period/index through the membership service (only
  verified UPI amounts count as paid; unverified reports contribute no
  revenue) and marks the application `Approved`; failed approvals leave the
  application pending with an error timestamp.
- **Reconciliation** — `scripts/reconcile-financials.js` is opt-in and
  dry-run by default; `--apply` only corrects confirmed plan catalogue prices
  and recomputes derived member summary fields. It never rewrites historical
  period/payment amounts, never edits adjustments/receipts, and never deletes
  or creates documents.

## Receipts and UI workflow

- After a successful payment/renewal/adjustment the dashboard refreshes the
  canonical ledger and all dependent views; it does not auto-generate or
  download a receipt.
- Receipts are generated on demand in the owner's browser (jsPDF) only when a
  membership period is fully settled (net fee covered by payments) or settled
  by waiver. The stable receipt number is `RX-<PERIOD_ID>`; multiple payments
  are consolidated and itemised, a no-money waiver produces a waiver
  settlement statement, and a settled period shows outstanding ₹0. Receipt
  availability is per period.
- Transaction History is immutable per payment and maps payment documents
  into audit-friendly rows; discount/waiver audits remain separate in the
  Manage Due flow and ledger.

## Known limitations

- Automated expiry reminders/messaging are not implemented.
- No migration runs automatically; review the service and rules before
  changing schemas. The dashboard is the only supported owner UI and requires
  an authenticated owner custom claim.
