# Firestore schema (current implementation)

All timestamps are ISO-8601 strings. Membership and payment dates are
Asia/Kolkata date-only strings (`YYYY-MM-DD`). Monetary values are stored as
JSON numbers (rupees) for compatibility, but every financial calculation goes
through the canonical integer-paise engines in `netlify/lib/finance.js` (CJS,
backend) and `js/finance.js` (ESM mirror, dashboard). Do not add financial
arithmetic outside those modules.

## Collections

| Collection | Purpose | Client access (`firestore.rules`) | Writes |
|---|---|---|---|
| `members/{memberDocId}` | Current member profile alias/contact/consent fields, `memberId`, current membership snapshot and derived totals (`totalFee`, `amountPaid`, `pendingBalance`) | Owner read/write | Dashboard profile edits; membership transactions for protected fields |
| `memberIdIndex/{memberId}` | Unique business Member ID → immutable `memberDocId` lookup | No access | Membership transactions only |
| `membershipPeriods/{periodId}` | Append-only logical membership periods: plan/fee snapshot, inclusive `startDate`/`expiryDate`, duration, `renewedFromPeriodId`, `paymentIds`, `amountPaid`, raw `paymentStatus` (`Pending`/`Partial`/`Paid`), lifecycle status | Owner read | Membership transactions only |
| `membershipAdjustments/{adjustmentId}` | Immutable audited `Discount` / `Waiver` records (`amount`, `reason`, `createdByUid`, `periodId`) | Owner read | Membership transactions only |
| `payments/{paymentId}` | Payment transaction records (member/period snapshot, method, date, amount, `receiptNo`, `paymentType`, notes). No PDF binaries | Owner read | Membership transactions only |
| `plans/{planId}` | Membership plan catalogue: `name`, `days`, `price`, `durationLabel`, `active`, `order` | Owner read/write | Dashboard plan editor; opt-in seed/reconciliation scripts |
| `leads/{leadId}` | Enquiries and lead pipeline | Owner read/write; public submission via function | Dashboard and `/api/submit-public-lead` |
| `leadDedupe/{hash}`, `leadRateLimits/{key}` | Public lead rate limit / dedupe bookkeeping | No access | Backend only |
| `membershipApplications/{id}` | Public membership applications (profile, plan snapshot, `paymentReport` with UPI/UTR state, review status) | Owner read | Validated Netlify functions only |
| `applicationDedupe/{phoneHash}` | Public application dedupe bookkeeping | No access | Backend only |
| `verifiedUtrIndex/{utrKey}` | Prevents a UPI UTR from being verified twice | No access | Backend only |
| `membershipOperationKeys/{scopeHash}` | Idempotency records for create/renew/payment/adjustment/member-ID/lead-conversion requests | No access | Backend only |
| `attendance/{id}` | Member check-ins | Owner claim | Dashboard |
| `expenses/{id}` | Gym expense entries | Owner claim | Dashboard |
| `staff/{id}`, `salaryPayments/{id}` | Staff and salary history | Owner claim | Dashboard |
| `staffAttendance/{id}`, `staffTasks/{id}`, `reminders/{id}` | Staff attendance, tasks and reminders | Owner claim | Dashboard |
| `gymInfo/{doc}`, `siteContent/{doc}` | Gym details and homepage content | Owner claim; sanitized public view via `/api/public-site-data` | Dashboard |
| `communicationSettings/{doc}` | WhatsApp automation settings | Owner read | Owner-authenticated function |
| `communicationJobs/*`, `messageLogs/*`, `communicationCampaigns/*`, `communicationTemplates/*`, `communicationUsage/*`, `communicationWebhookEvents/*` | WhatsApp queue, delivery logs, templates, campaigns, usage and webhook events | No access (except settings/logs as configured) | Backend functions only |
| `conversations/*`, `aiLogs/*` | Public chat transcript and AI logs | Owner read | Backend only |

## Canonical finance model

- **Period fee** comes from the immutable `amount` snapshot on the period.
  Discounts and waivers are summed from `membershipAdjustments` only
  (discounts reduce the amount due; neither discounts nor waivers count as
  revenue). Net fee = fee − discount − waiver.
- **Received** is the sum of payments linked to the period where the payment
  counts as revenue. Legacy/unlinked `amountPaid` on a period is used only as
  a fallback when no linked payment documents exist. `Reversed` payments are
  excluded from revenue, received totals and due calculations.
- **Statuses** are stored raw (`Pending`, `Partial`, `Paid`) and shown with
  canonical labels `Pending → Pending`, `Partial → Partially Paid`, `Paid → Fully Paid`.
  Membership display status is one of `Active`, `Expiring Soon`, `Expired`,
  `Upcoming`, `Inactive`; period lifecycle values are `Current`, `Scheduled`,
  `Cancelled`.
- **Dates**: inclusive expiry = start date + plan duration − 1 day, using
  Asia/Kolkata date-only helpers. Renewals start on or after the day after the
  latest scheduled/active expiry and may not overlap any non-cancelled period.
- **Legacy records**: existing ₹1,499 payments/memberships are preserved
  verbatim. When a legacy member (no period history) receives a new period,
  the original agreed `totalFee`/`amountPaid` are snapshotted into
  `members.legacyBaseline` and remain part of member totals; later payments
  against that balance are explicitly tagged `legacyBaseline: true` and recorded
  as `Legacy Balance Payment`. Historical period fees and payment amounts are
  never rewritten.
- **Derived member fields**: `totalFee`, `amountPaid`, `pendingBalance` are
  recomputed from the canonical ledger after every mutation. They are summary
  caches for dashboards/reports, not authoritative over periods, adjustments
  and payments.

## Receipt rules

Receipts are generated only in the owner's browser with jsPDF, on demand.
There is no stored `receipts` collection and no automatic download after a
payment or renewal. A period-level settlement receipt number is stable:
`RX-<PERIOD_ID>`. It is available only when the period is fully settled
(net fee covered by payments) or settled by waiver. If multiple payments
settle a period, the receipt consolidates and itemises all of them; if a
waiver settles a period with no money received, a waiver settlement statement
is produced. A per-transaction `payments.receiptNo` remains the payment
reference (used in Transaction History and communication logs), not the
period receipt number.

## Confirmed plan catalogue

| Plan ID | Name | Days | Price (₹) |
|---|---|---|---|
| `plan-1-month` | 1 Month | 30 | 1,500 |
| `plan-3-months` | 3 Months | 90 | 4,000 |
| `plan-3-months-15-days` | 3 Months + 15 Days | 105 | 4,000 |
| `plan-6-months` | 6 Months | 180 | 7,500 |
| `plan-6-months-1-month-free` | 6 Months + 1 Month Free | 210 | 7,500 |
| `plan-1-year` | 1 Year | 365 | 13,000 |
| `plan-1-year-2-months` | 1 Year + 2 Months | 425 | 13,000 |

Plan IDs above are the canonical seed IDs in `scripts/seed-membership-plans.js`.
Reconciliation can correct a drifted catalogue price non-destructively and
never creates missing plans automatically.

## Notes

- Member photo fields and Firebase Storage are not used. Legacy photo URLs,
  if present, are ignored; no Photos section or upload control exists.
- No migration deletes legacy fields or documents. Opt-in reconciliation
  (`scripts/reconcile-financials.js`) is dry-run by default and only corrects
  confirmed plan prices and derived member summary fields when `--apply` is
  passed.
