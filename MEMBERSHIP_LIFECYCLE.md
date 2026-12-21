# Membership lifecycle

## Records

`members/{memberDocId}` retains the current member snapshot and current period identifiers/totals. `membershipPeriods/{periodId}` stores append-only logical membership periods with member document ID, dates, plan/fee snapshots and payment status. Payments are recorded in `payments`; `memberIdIndex` and `membershipOperationKeys` support lookup and idempotency. Legacy members remain supported by the service.

## Operations

- Create: owner calls `POST /api/create-member`; a transaction creates the member, first period, optional initial payment, member ID index and idempotency result.
- Renew: `POST /api/renew-membership`; validates dates (active membership starts after current expiry), appends a period, updates member snapshot/totals and records optional payment atomically.
- Payment: `POST /api/record-payment`; applies an atomic payment to the current period and updates balances.
- Lead conversion: `POST /api/convert-lead`; validates and converts the lead into a member/period/payment atomically and marks the lead joined.

Dates are date-only strings and dashboard status uses shared helpers with Asia/Kolkata `todayInIst`. Plan duration/price are snapshotted when the period is created. Client-generated idempotency keys prevent duplicate operations on retries.

The current implementation does not include automated expiry notifications or messaging. Review the transaction/service code and rules before changing schemas; no migration is performed automatically.
