# IRONX FITNESS CLUB — Phase 0 Project Audit

**Audit date:** 2026-12-21  
**Audited local workspace:** `D:\1. PLACEMENT\GYM`  
**Deployed site checked:** `https://incredible-rabanadas-9f4e01.netlify.app/`  
**Audit scope:** Existing application only. No application code was modified during this audit.

---

## 1. Executive Summary

The project is a compact, single-page gym management application built with static HTML/CSS/vanilla JavaScript, Firebase Authentication, Cloud Firestore, Firebase Storage, and Netlify Functions. The owner experience currently starts directly at a login screen on `/`; there is no public-facing website, no separate login route, no dedicated dashboard route, and no public enquiry workflow.

The existing dashboard is functional in code and covers the main daily gym operations, but it relies almost entirely on client-side checks and permissive Firestore rules. The most serious findings are:

1. **Critical — any authenticated Firebase user has full read/write access to all Firestore data**, including members, payments, expenses, and staff. The exported `ADMIN_EMAIL` is unused, and there is no owner UID/email enforcement in the frontend or rules.
2. **Critical/High — stored XSS risk in the dashboard.** Firestore values from `leads` (and other collections) are interpolated into `innerHTML` without escaping. Once public enquiries exist, unauthenticated visitors can supply the content that the owner later renders, so this becomes an external attack path.
3. **High — all gym business dates use UTC instead of Asia/Kolkata.** `today()` uses `toISOString().slice(0,10)`, and expiry calculations use `new Date(...)`/`toISOString()` in ways that can shift dates around IST midnight and during date parsing.
4. **High — membership renewals overwrite current member fields.** There is no membership history/periods collection. Editing a member also defaults the plan selector to the first plan instead of the member's current plan.
5. **High in production — live backend is not configured.** The deployed `ai-chat` endpoint currently returns HTTP 502 with `FIREBASE_SERVICE_ACCOUNT env var missing`. New backend functions will also need this variable.
6. **High/Medium — production functions have fragile hardening.** The AI endpoint's CORS check does not block disallowed origins at the server, rate limiting is in-memory per instance, and module-level initialization crashes the whole function when an env var is missing.

Local source and deployed source are slightly out of sync: the deployed `index.html`, `js/app.js`, and `css/styles.css` contain mobile navigation fixes that are not present in the local workspace. No Git repository exists, so there is no version history to reconcile.

---

## 2. Repository and Deployment Layout

```text
GYM/
├── README.md
├── firestore.rules
├── index.html                  # Login screen + owner dashboard shell (single page)
├── netlify.toml
├── storage.rules
├── css/
│   ├── chat.css
│   └── styles.css
├── js/
│   ├── app.js                  # All dashboard/auth logic (~753 lines)
│   ├── chat-widget.js
│   └── firebase-config.js      # Client Firebase config + ADMIN_EMAIL placeholder
└── netlify/
    └── functions/
        ├── ai-chat.js          # OpenAI + Firebase Admin chat endpoint
        └── package.json        # firebase-admin, openai
```

Not present in this workspace:

- No `owner-login.html`, `dashboard.html`, or public homepage.
- No `package.json` at project root, no lockfile for root or functions, and no `node_modules` installed.
- No `netlify/functions/package-lock.json`.
- No tests, linting, CI, or `.gitignore`.
- No local image assets, fonts, or gallery assets.
- No `siteContent`, `membershipPeriods`, `messageLogs`, `campaigns`, or template collections in code.
- No scheduled functions, WhatsApp integration, or email integration.

### Deployment configuration (`netlify.toml`)

- Publish directory: `.` (project root).
- Functions directory: `netlify/functions`.
- Bundler: esbuild.
- Redirect: `/api/*` → `/.netlify/functions/:splat` (HTTP 200).
- Plugin: `@netlify/plugin-functions-install-core`.
- No clean-URL redirects, security headers, cache headers, or 404 route.
- Because the publish root is the repository root, non-secret files such as `firestore.rules` are publicly reachable. `netlify/functions/*.js` returned 404 on the live site, so function source is not currently exposed there.

### Live-site observations

- `/` serves the same single-page login + dashboard app.
- `/owner-login` and `/dashboard` currently return 404.
- `GET` and `POST` to `/api/ai-chat` return HTTP 502 with:
  `FIREBASE_SERVICE_ACCOUNT env var missing`.
- The deployed page contains `#menuToggle` and newer responsive dashboard CSS that the local workspace lacks. The deployed `js/app.js` otherwise matches local logic.

---

## 3. Existing Architecture

### Frontend

- Single HTML entry point: `index.html`.
- Firebase compat SDKs loaded from `gstatic.com` (v10.12.0): app, auth, firestore, storage.
- `js/firebase-config.js` exports `firebaseConfig` and `ADMIN_EMAIL`.
- `js/app.js` is a module that initializes Firebase, manages auth screen state, and renders all owner views into `#content`.
- `js/chat-widget.js` is a classic IIFE that injects the floating AI chat into any page loading it.
- Views are rendered by string-template `innerHTML`, with inline `onclick="..."` handlers exposed on `window`.

### Authentication flow

1. Page loads with `#loginScreen` active and `#appShell` hidden.
2. `auth.onAuthStateChanged` shows either the login screen or the dashboard shell.
3. Email/password sign-in uses `auth.signInWithEmailAndPassword`.
4. Logout calls `auth.signOut`.
5. There is no route protection, redirect, or role/UID check. Any Firebase account that can sign in reaches the dashboard.
6. `ADMIN_EMAIL` is imported in `app.js` but never referenced.
7. README instructs the owner to create a user manually and says there is no public registration, but the Firebase console setting that controls self-sign-up is not verifiable from source.

### Dashboard navigation

`#sidebar` buttons with `data-view` call `loadView(view)`, which sets a title and calls `renderView(view)`. Views:

- `dashboard`
- `members`
- `leads`
- `plans`
- `payments`
- `attendance`
- `dailyregister`
- `expenses`
- `staff` (Staff & Salary)
- `reports`
- `settings` (Gym Info)

All rendering reads/writes Firestore directly from the browser using the signed-in Firebase user.

### Reusable UI/components in existing code

- CSS variables: `--bg`, `--card`, `--card2`, `--gold`, `--gold2`, `--grey`, `--text`, `--muted`, `--danger`, `--success`, `--info`, `--border`.
- `toast()`, `showModal()`, `closeModal()`, `money()`, `today()`, `fmtDate()`.
- Generic classes: `.card`, `.grid`, `.stat`, `.btn`, `.btn-gold`, `.btn-outline`, `.btn-sm`, `.btn-danger`, `.btn-success`, `.form-row`, `.form-group`, `.search-bar`.
- Shared modal shell `#modal` / `#modalBody`.
- Floating chat widget with CSS isolated in `css/chat.css`.

---

## 4. Inferred Firestore Data Model

No live Firestore credentials were available, so this schema is derived from every `collection(...)` call and form submission in `js/app.js` and `netlify/functions/ai-chat.js`.

### `members/{autoId}`

| Field | Type / source | Notes |
|---|---|---|
| `memberId` | string, e.g. `M0001` or `M<base36 timestamp>` | Editable in form; not guaranteed unique |
| `name`, `fatherName`, `phone`, `emergency`, `gender`, `dob`, `address`, `notes` | strings | No `email` field |
| `joiningDate` | `YYYY-MM-DD` from `<input type="date">` | |
| `planId` | plan document ID | Saved from select but not used to preselect when editing |
| `plan` | plan display name | Denormalized; overwritten when plan selector changes/first option used |
| `startDate`, `expiryDate` | `YYYY-MM-DD` | Current period only; overwritten on renewal/edit |
| `totalFee`, `amountPaid`, `pendingBalance` | numbers | Updated client-side on member edit and payment recording |
| `photoURL` | string | Firebase Storage download URL; optional |
| `createdAt`, `updatedAt` | ISO timestamp strings | Client clock |

There is no `status`, `membershipStatus`, `email`, `whatsapp`, consent, or membership history field.

### `plans/{autoId}`

`name` (string), `days` (number), `price` (number). No duration label, benefits, active flag, ordering, or description.

If `plans` is empty when any page loads after authentication, `seedPlans()` creates four defaults:
Monthly (30 days, ₹1000), 3 Months (90 days, ₹2700), 6 Months (180 days, ₹5000), Yearly (365 days, ₹9000). These values exist only in code today and must not be treated as confirmed current pricing for the public site.

### `payments/{autoId}`

`memberDocId` (members doc ID), `amount` (number), `method` (`Cash`/`UPI`/`Card`/`Bank Transfer`), `date` (`YYYY-MM-DD`), `notes`, `memberId` (business member ID), `memberName`, `receiptNo` (`R<base36 timestamp>`), `createdAt` (ISO string).

### `attendance/{autoId}`

`memberId` (business member ID, not doc ID), `memberName`, `date` (`YYYY-MM-DD`), `time` (locale time string), `createdAt` (ISO string).

### `expenses/{autoId}`

`date`, `category` (Rent, Electricity, Trainer Salary, Equipment, Repairs, Cleaning, Marketing, Other), `amount` (number), `description`, `createdAt`.

### `staff/{autoId}`

`name`, `role` (Trainer, Cleaning, Receptionist, Manager, Other), `phone`, `salary` (number), `joiningDate`, `notes`, `createdAt`, `updatedAt`.

### `salaryPayments/{autoId}`

`staffId`, `staffName`, `amount`, `method`, `date`, `createdAt`. Salary payment also inserts a matching document in `expenses` with category `Trainer Salary`.

### `leads/{autoId}`

`name`, `phone`, `planInterest`, `status` (`New`, `Contacted`, `Interested`, `Joined`, `Not Interested`), `followUpDate`, `source` (`Walk-in`, `WhatsApp`, `Phone`, `Social Media`, `Other`), `enquiry`, `notes`, `history` (array; initially empty), `createdAt` (ISO string), `updatedAt` (ISO string), optional `convertedAt`. No email or consent fields today. Public website source `Website` is not currently an option in the dashboard form.

### `gymInfo/main`

Expected from Settings form: `clubName`, `phone`, `address`, `timings`, `ladiesTiming`, `closedDay`, `plans` (JSON array of `{name,days,price}`), `offers` (`{title,description,validUntil}[]`), `policies` (`{key,value}[]`), `faqs` (`{q,a}[]`), `updatedAt`. AI chat reads this whole document. Current code defaults display to:

- Club: `IRONX FITNESS CLUB – UNISEX`
- Phone: `9779767776`
- Address: `Shastri Nagar, Opposite 199 Store, Batala, Punjab.`
- Timings: `Monday–Saturday, 5:30 AM–9:30 PM`
- Ladies-only: `12 PM–2 PM`
- Sunday: `Closed`

These defaults are the only confirmed gym details available in the codebase.

### `conversations/{autoId}`

`channel: 'web'`, `customerName`, `customerPhone`, `messages[]` (`role`, `text`, `timestamp`), `status` (`active` or `handover`), `handoverRequested`, `createdAt`, `updatedAt`.

### `aiLogs/{autoId}`

`action` (`chat_reply` or `handover`), `input`, `output`, `model`, `tokensUsed`, `latencyMs`, `success`, optional `error`, `createdAt`.

### `reminders/{doc}`

Referenced only in `firestore.rules`; no code reads or writes it.

---

## 5. Membership Creation, Renewal and Expiry Logic

### Creation

- `memberForm()` loads all plans and builds `<option>` values with `data-name`, `data-price`, `data-days`.
- `applyPlan()` runs for new members: sets `expiryDate = startDate + days` (e.g. 30-day plan from 1 Jan expires 31 Jan), copies plan price into `totalFee`, and recalculates pending balance.
- On submit, the form fields plus `plan` name and `planId` are written to a new `members` document with `createdAt`.

### Renewal / edit

- There is no renewal action. "Editing" a member updates the same `members/{id}` document in place.
- Changing the plan selector recomputes expiry from the current start date and overwrites `plan`, `planId`, `totalFee`, and derived pending balance.
- Existing `startDate`, `expiryDate`, `planId`, `plan`, and fee fields are overwritten, so previous membership periods are lost.
- On edit, the plan `<select>` does not mark the member's current plan as selected. It defaults to the first plan in the collection. Saving an unrelated edit can therefore replace the member's `planId` and `plan` with the first plan while leaving fee/expiry values from the old plan, producing inconsistent data.
- Member IDs are generated by scanning all members for the highest number (`M0001`, `M0002`, ...), but the ID field remains editable, `convertLead()` uses a timestamp-based ID (`M<base36>`), and there is no uniqueness check or transaction.

### Expiry calculation

- `today()` returns `new Date().toISOString().slice(0,10)` — a UTC date, not Asia/Kolkata. Between 00:00 and 05:29 IST, the dashboard treats the previous day as "today".
- `daysLeft(exp)` does `(new Date(exp) - new Date()) / 86400000`, mixing UTC midnight with the current instant, so "remaining days" can be off by one.
- `fmtDate(iso)` constructs a local `Date` from `YYYY-MM-DD` and formats local getters; in India this usually displays the same calendar date, but the helper is timezone-fragile and `new Date(iso)` invalid handling is limited.
- `applyPlan()` uses `new Date('YYYY-MM-DD')` (UTC midnight), `setDate(getDate()+days)` in local time, then `toISOString()` (UTC). In negative-offset browser timezones or around DST this can shift by one day.
- Dashboard "Expiry Alerts" compares date strings to UTC today and `Date.now()+7 days` ISO slice.
- `convertLead()` creates a member whose `expiryDate` is today, so a converted lead is immediately expired and has no planId or fees.
- No scheduler marks expired memberships; status is always computed ad hoc by comparing `expiryDate` with `today()` in the browser.

---

## 6. Existing Features (Code-Verified)

| Module | Status | Notes |
|---|---|---|
| Owner authentication | Present, weak authorization | Firebase Email/Password UI; any authenticated user passes; no password reset UI |
| Dashboard | Present | Totals for members, active/expired, attendance, monthly collection/expenses/net, leads, 7-day expiry table |
| Members management | Present | Add/edit/delete, search, photo upload + camera capture, view with payments/attendance |
| Membership plans | Present (basic) | Add/edit/delete; only name, days, price |
| Leads and enquiries | Present (owner-entered only) | Add/edit/view, filter/search, convert to member; no public intake |
| Payments and receipts | Present | Record payment, update member balances, print receipt popup |
| Attendance | Present | Today's list, prompt-based check-in, per-member history |
| Daily register | Present | Date filter, fee status, CSV export |
| Expenses | Present | Add/list |
| Staff and salary | Present | Add/delete staff, pay salary (prompt), print list, salary history |
| Reports | Present | Payment/pending/active/expired CSV, JSON backup |
| Gym information | Present (partial) | Editable JSON fields for plans/offers/policies/FAQs; no about/facilities/gallery/testimonials/email/map/socials |
| AI chatbot | Present in code, unavailable live | Floating widget → `/api/ai-chat`; live 502 from missing `FIREBASE_SERVICE_ACCOUNT` |
| Public homepage | Missing | `/` is the login page |
| Public enquiry form | Missing | Leads can only be added by the owner |
| WhatsApp / email automation | Missing | No code or credentials integration |
| Membership history | Missing | Renewals overwrite current fields |
| Marketing dashboard | Missing | No campaigns/templates/automation settings |

---

## 7. Bugs and Vulnerabilities

### Critical

1. **Authorization bypass for every signed-in user**
   - Evidence: `firestore.rules` uses `if request.auth != null` for every collection and a `match /{document=**}` wildcard; `app.js` shows the dashboard to any `user`; `ADMIN_EMAIL` is unused.
   - Impact: If Email/Password self-sign-up is enabled (or any extra account exists), that account can read/exfiltrate member PII, alter payments, delete records, or write leads. Client-side hiding is not security.
   - Fix phase: Phase 2 (owner UID/email verification, Admin SDK checks on all privileged endpoints, tightened rules without wildcard-any-auth). Verify Firebase Auth sign-up setting immediately.

2. **Stored XSS through Firestore fields rendered with `innerHTML`**
   - Evidence: `renderLeads`, `viewLead`, `leadForm`, member/staff/payment tables, etc. insert raw values into HTML templates and attribute values (`value="${l?.name||''}"`, `onclick` arguments).
   - Impact: A crafted public enquiry (once the public form exists) could execute as the owner when the lead is viewed, enabling actions with the owner's Firebase session. Existing owner-entered data could also render unexpectedly.
   - Fix phase: Phase 1 for lead input and lead/member render paths (server-side sanitization plus output escaping); broader escaping pass in Phase 7.

### High

3. **UTC "today" and date-shift bugs** — `today()` and `applyPlan()` as described in section 5. Fix in Phase 1 for enquiry timestamps/display and Phase 2 for full membership/timezone utilities.

4. **Membership overwrite and wrong-plan-on-edit** — single `members` document overwritten; renewal history lost; edit form selects the wrong plan by default. Fix in Phase 2 with `membershipPeriods` and backend-verified renewal operations.

5. **Production backend missing env var** — live `/api/ai-chat` returns 502 and leaks the missing variable name/stack trace. `ai-chat.js` throws at module load if `FIREBASE_SERVICE_ACCOUNT` is absent. Fix: configure Netlify env and make new functions initialize lazily with sanitized 503 responses; harden AI function in Phase 2/7.

6. **Public AI endpoint abuse surface** — CORS origin mismatch only removes the CORS header; the function still executes the OpenAI call for non-browser callers. In-memory rate limiting is per function instance and keyed on the forwarded-for string. The handover path updates any supplied `conversationId` without validating ownership/existence. Prompts include user text without injection defenses beyond instructions. Fix in Phase 2/7.

7. **Payment and balance writes are non-transactional and client-trusted** — recording a payment reads the member, then writes payment and updated balances separately; double submits/races can overstate paid amounts. Admin-only backend enforcement is needed. Fix in Phase 2/3.

### Medium

8. **No unique member ID or phone constraints** — duplicate IDs/phones possible; ID editable; two admin tabs can allocate the same next ID.
9. **Duplicate lead conversion** — no check prevents converting the same lead multiple times; converted member is expired immediately.
10. **`seedPlans()` runs for any signed-in user and on every load** — silently creates commercial price records if the collection is ever empty; conflates setup with production data and conflicts with "do not hardcode plan prices".
11. **No member email field or consent model** — blocks email reminders and compliant marketing; chat/marketing preferences absent.
12. **No rate limiting/deduplication for leads** — not applicable yet (no public intake); must be designed into the Phase 1 backend.
13. **Sensitive-ish files served from publish root** — `README.md`, rules files, and any future docs at root are deployed. No secrets are present today. Function source returned 404 live.
14. **Minimal error handling** — async view renders have no catch/error state; Firestore failures leave "Loading..." or throw unhandled rejections; no loading/empty/error states for some tables.
15. **Receipt popup writes unescaped HTML** and relies on inline script; member data containing HTML can inject into the popup.
16. **Fixed legacy chat widget light-theme CSS variables** — depends on dashboard variables; homepage must define matching variables or isolate the widget.

### Low / Maintenance

17. No Git repository or lockfiles; local and deployed code differ.
18. `firebase-config.js` exposes client config (expected, not a secret) but `ADMIN_EMAIL` placeholder is misleading and unused.
19. Chat widget hardcodes fallback phone `9779767776` and error message; consistent with current gym phone.
20. README mentions Firebase Hosting while deployment is Netlify; outdated.

---

## 8. Missing Functionality vs. Target Brief

| Target capability | Current state |
|---|---|
| Public homepage with branding, hero, about, facilities, plans, trainers, gallery, testimonials, contact, footer | Not present |
| Clean routes `/`, `/owner-login`, `/dashboard` | Not present |
| Public plans from Firestore without exposing admin data | Plans are only readable by authenticated clients today |
| Secure public enquiry endpoint with validation, spam/repeat protection, leads schema compatibility | Not present |
| Owner-editable public content (facilities/gallery/testimonials/trainers/contact extras) | Not present |
| Backend owner token verification | Not present |
| Structured membership periods/history | Not present |
| Communication preferences and consent evidence | Not present |
| WhatsApp Cloud API templates, send, webhook, delivery status | Not present |
| Resend email send/templates/delivery | Not present |
| Scheduled lifecycle automation with idempotency and queue | Not present |
| Marketing & automation dashboard (overview, settings, templates, campaigns, manual messaging, history) | Not present |
| Member email field/manual send UI | Not present |
| Retry/failed-job recovery, unsubscribe/STOP workflow | Not present |
| Production docs/setup guides/tests | Minimal README only |

---

## 9. Recommended Implementation Approach

### Immediate guardrails (before/with Phase 1)

- Keep the existing Firebase project, SDK approach, function runtime, and dashboard behavior.
- Do not change existing Firestore fields; only add optional fields or new documents/collections.
- Put all public reads/writes behind Netlify Functions that use Firebase Admin; do not open `members`, `payments`, `leads`, or any private collection to public rules.
- Add server-side validation, origin checks, honeypot/timing checks, atomic per-IP throttling, and per-phone duplicate suppression to the public enquiry function.
- Escape/sanitize all public-controlled lead content both on write and on render.
- Add a new `siteContent/main` document for optional website sections so `gymInfo/main` remains compatible with the existing Settings form and AI chat.
- Extend existing plan documents only with optional fields (`benefits`, `durationLabel`, `active`, `order`); existing fields remain unchanged.

### Phase 1 plan (this implementation round)

**Files to create**

- `PROJECT_AUDIT.md` (this document)
- `owner-login.html` — dedicated owner login page at `/owner-login`
- `dashboard.html` — existing dashboard shell moved out of `/` and served at `/dashboard` (includes deployed mobile menu toggle)
- `css/home.css` — black/gold premium public homepage styling (responsive, reduced-motion aware)
- `css/auth.css` — owner login page styling
- `js/auth.js` — owner login Firebase flow and redirect to `/dashboard`
- `js/home.js` — public data loading, plan rendering, enquiry validation/submission, mobile nav, reveal animations, gallery lightbox
- `netlify/functions/public-site-data.js` — GET public, whitelisted gym/plans/site content from Firestore Admin
- `netlify/functions/submit-public-lead.js` — POST validated public enquiry with spam/repeat controls
- `netlify/lib/firebase-admin.js` — lazy, reusable Admin SDK initializer (sanitized errors)
- `netlify/lib/public-data.js` — pure whitelisting/normalization helpers
- `netlify/lib/lead-validation.js` — pure validation/phone normalization/rate helpers
- `tests/*.test.mjs` — Node test-runner unit tests for validation, sanitization, handlers with fake Firestore
- `assets/images/*`, `assets/favicon.svg` — hero/about visual assets and favicon (gym photos configured by owner go in `siteContent`)
- `.gitignore`

**Files to update**

- `index.html` — becomes the public homepage (no longer login/dashboard)
- `js/app.js` — dashboard-only auth guard/redirect; preserve all existing views; add "Website Content" editor; add plan benefits/active/order fields; add `Website` lead source and email display; fix lead/member escaping for public-origin data; IST "today" helper for new/displayed dates
- `css/styles.css` — add small styles needed by the website editor/plan form (dashboard layout otherwise preserved)
- `netlify.toml` — clean-route rewrites, existing `/api/*` mapping, security headers, keep functions config
- `README.md` — update setup/routes/Phase 1 notes and env vars

**Existing data impact**

- `leads`: new documents only, created by the backend with the existing fields plus optional `email` and `consent` metadata. Existing leads are untouched.
- `plans`: read-only for public site; optional new fields are written only when the owner edits a plan. No migration, no deletion.
- `siteContent/main`: new optional document written only when owner saves website content.
- `leadRateLimits/{hash}` and `leadDedupe/{hash}`: new internal documents used for atomic throttling/dedup; not exposed to any client.
- `gymInfo/main`: read-only for public site. Existing Settings form still works.
- `members`, `payments`, `attendance`, `expenses`, `staff`, `salaryPayments`, `conversations`, `aiLogs`: untouched in Phase 1.

**Environment variables needed for Phase 1**

- `FIREBASE_SERVICE_ACCOUNT` (required by the two new functions; already required by `ai-chat`)
- `ALLOWED_ORIGIN` (recommended; comma-separated allowed browser origins; falls back to `SITE_URL`/Netlify `URL` when present)
- `SITE_URL` (optional but recommended, e.g. the production URL)
- Existing `OPENAI_API_KEY`, `OPENAI_MODEL` remain for `ai-chat` only.

**Out of scope until later phases (not to be started now)**

- Owner-claim rule enforcement and membership periods (Phase 2)
- WhatsApp Cloud API and templates (Phase 3)
- Resend email (Phase 4)
- Scheduled lifecycle automation (Phase 5)
- Marketing/campaign dashboard (Phase 6)
- Full reliability/compliance hardening and complete test matrix (Phase 7)
- Full documentation set (Phase 8)

---

## 10. Open Items Requiring Owner Action / Verification

1. Verify whether Email/Password **Create account** is enabled in Firebase Authentication → Sign-in method. If enabled, disable self-sign-up once owner login strategy is confirmed, or treat as urgent until Phase 2 rules are deployed.
2. Confirm the actual authorized owner Firebase UID/email (not assumed from the unused `ADMIN_EMAIL` placeholder) for Phase 2.
3. Configure Netlify environment variable `FIREBASE_SERVICE_ACCOUNT` (service-account JSON, never committed). Without it, the live AI endpoint and both new Phase 1 functions cannot reach Firestore.
4. Confirm whether any of the following exist in Firestore: `plans` documents (and real prices/benefits), `gymInfo/main`, `siteContent` data. Public plans must come only from `plans`.
5. Provide confirmed facilities, trainer details, gallery photos, testimonials, public email, map link, and social links when available. Until then the site displays honest empty states rather than fabricated content.
6. Confirm a real public contact email if one should be displayed; none is present in existing code.
7. After Phase 1 code is deployed, run the manual verification steps in the completion report (routes, public data, lead creation, owner login, dashboard smoke test at desktop/tablet/mobile).
