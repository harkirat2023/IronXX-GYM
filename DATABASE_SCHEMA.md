# Firestore schema (current implementation)

| Collection | Purpose | Access |
|---|---|---|
| `members` | Current member profile, member ID, current membership snapshot and totals | Owner claim |
| `membershipPeriods` | Append-only membership period and plan/fee snapshots | Owner read; Admin SDK write |
| `plans` | Membership plans, durations, prices and public visibility | Owner claim |
| `payments` | Receipt metadata and payment history; no PDF binary | Owner claim; transactional Admin SDK writes for protected operations |
| `leads` | Public enquiries and lead pipeline | Owner read/write; public submission via Netlify Function |
| `attendance` | Member check-ins | Owner claim |
| `expenses` | Gym expense entries | Owner claim |
| `staff`, `salaryPayments` | Staff and salary history | Owner claim |
| `gymInfo`, `siteContent` | Public gym details and homepage content | Owner claim; sanitized public view via function |
| `membershipOperationKeys`, `memberIdIndex` | Backend idempotency and unique member ID bookkeeping | Backend only |

Member photo fields and Firebase Storage are not required. Existing legacy photo URLs, if present, are ignored by current member views. No migration deletes legacy fields or documents. Public membership application collection/workflow is not yet implemented.
