# IRONX FITNESS CLUB – Website & Gym Management System

Public marketing website plus an owner-only management dashboard for **IRONX FITNESS CLUB – UNISEX**, Batala, Punjab.

Stack: static HTML/CSS/vanilla JS, Firebase Auth + Firestore + Storage, Netlify Functions (Node.js), and the existing `ai-chat` function.

> **Status:** Phase 1 is implemented locally and unit-tested. Phase 2 (owner-claim Firestore rules, membership periods, timezone overhaul, messaging) has **not** started. See [Security status & Phase 2](#security-status--phase-2) before going live. Full findings and the phased plan are in [`PROJECT_AUDIT.md`](PROJECT_AUDIT.md).

---

## Routes and entry points

| Route | File | Purpose |
| --- | --- | --- |
| `/` | `index.html` | Public homepage: hero, about, facilities, membership plans, trainers (only when configured), gallery, testimonials, contact and enquiry form |
| `/owner-login` | `owner-login.html` | Owner sign-in (Firebase Email/Password). Redirects signed-in owners to `/dashboard` |
| `/dashboard` | `dashboard.html` | Owner dashboard (members, leads, plans, payments, attendance, daily register, expenses, staff, reports, website content, settings). Hidden until authenticated |
| `/api/public-site-data` | `netlify/functions/public-site-data.js` | `GET` only. Returns whitelisted public gym info, site content and active plans |
| `/api/submit-public-lead` | `netlify/functions/submit-public-lead.js` | `POST` only. Validated public enquiry that creates a lead in Firestore |
| `/api/ai-chat` | `netlify/functions/ai-chat.js` | Existing AI chatbot endpoint (unchanged in Phase 1) |

Clean routes and `/api/*` mappings are defined in `netlify.toml`. Repository internals (functions, tests, docs, rules, `package.json`, `.gitignore`) are blocked with 404 rules. Baseline security headers are set there; a tailored CSP is deferred.

---

## Project structure

```
index.html                 Public homepage
owner-login.html           Owner login page
dashboard.html             Owner dashboard shell
404.html                   Not-found page
css/
  home.css                 Homepage design system (black / charcoal / gold)
  auth.css                 Login page styles
  styles.css               Dashboard styles
  chat.css                 AI chat widget styles
js/
  home.js                  Homepage data loading, rendering, nav, lightbox, enquiry form
  auth.js                  Owner login flow and redirects
  app.js                   Dashboard logic (auth guard + all views)
  firebase-config.js       Firebase web config
  chat-widget.js           Existing floating AI chat widget
assets/
  favicon.svg
  images/                  Decorative stock images (hero, about, CTA banner)
netlify/
  functions/               Netlify Functions (ai-chat, public-site-data, submit-public-lead)
  lib/                     Shared server helpers (admin init, HTTP/CORS, validation, public data)
tests/                     Node built-in test runner suites (no dependencies to install)
netlify.toml               Publish, functions, rewrites, headers
firestore.rules            Existing rules (Phase 2 hardening pending)
storage.rules              Existing Storage rules
PROJECT_AUDIT.md           Phase 0 audit and roadmap
```

---

## Environment variables (Netlify → Site configuration → Environment variables)

| Variable | Required | Used by | Notes |
| --- | --- | --- | --- |
| `FIREBASE_SERVICE_ACCOUNT` | **Yes** | `public-site-data`, `submit-public-lead`, `ai-chat` | Raw Firebase service-account JSON as a single-line string. Never commit or share it. Without it the functions return a sanitized `503`. |
| `ALLOWED_ORIGIN` | Recommended | Both public functions | Comma-separated browser origins allowed to call the functions cross-origin (for example `https://incredible-rabanadas-9f4e01.netlify.app`). Same-origin requests are always allowed. `ALLOWED_ORIGINS`, `SITE_URL`, Netlify's `URL` and `DEPLOY_PRIME_URL` are also read. |
| `SITE_URL` | Optional | Origin allow-list | Production URL, e.g. `https://incredible-rabanadas-9f4e01.netlify.app`. |
| `LEAD_HASH_SALT` | Optional (recommended) | `submit-public-lead` | Salt for hashing IPs and phone numbers stored in `leadRateLimits` / `leadDedupe`. If unset, a built-in default salt is used. Changing it resets throttle/dedupe matching. |
| `OPENAI_API_KEY` | For AI chat | `ai-chat` | Existing chatbot key (server-side only). |
| `OPENAI_MODEL` | For AI chat | `ai-chat` | Existing model name, e.g. `gpt-4o-mini`. |

`FIREBASE_SERVICE_ACCOUNT`, `OPENAI_API_KEY` and `LEAD_HASH_SALT` are server secrets. Only the public Firebase web config lives in `js/firebase-config.js`.

---

## Firebase setup

1. Create/select the Firebase project and enable **Authentication → Sign-in method → Email/Password**. Create the owner's user under **Users**. Do not enable public self-registration; there is no registration UI in the app.
2. Enable **Cloud Firestore** (production mode).
3. Apply `firestore.rules` (currently the original rules — see the security note below).
4. (Optional) Enable **Storage** for staff/member photos and apply `storage.rules`.
5. Put the Firebase web app config in `js/firebase-config.js`.
6. In Netlify, set the environment variables above and deploy. The build settings (`publish = "."`, `functions = "netlify/functions"`, `node_bundler = "esbuild"`) come from `netlify.toml`; dependencies for functions are declared in `netlify/functions/package.json`.

The `ADMIN_EMAIL` export in `js/firebase-config.js` is a legacy placeholder and is **not** used for access control. Real owner authorization is a Phase 2 item.

---

## Owner manual setup (content that must come from real data)

No prices, facilities, trainers, gallery photos or testimonials are hardcoded or seeded. Until they are configured, the homepage shows honest fallback/empty states.

### 1. Membership plans (required for public prices)

Dashboard → **Plans** → add plans. The public site reads **only** the `plans` collection.

| Field | Required | Notes |
| --- | --- | --- |
| `name` | Yes | e.g. Monthly, Quarterly |
| `days` | Yes | 1–3650 (duration in days; not yet used for auto-expiry — Phase 2) |
| `price` | Yes | INR, `>= 0` |
| `active` | No | Defaults to shown; set `false` to hide from the public site |
| `durationLabel` | No | Display text such as `3 Months` |
| `benefits` | No | List of included items (entered one per line in the dashboard) |
| `order` | No | Lower numbers appear first; defaults to `days` |
| `popular` | No | Highlights the plan as "Most popular" |

If `plans` cannot be loaded, the public plans section shows an unavailable message with call/WhatsApp fallbacks (`plans: null`). If the collection is empty, it shows a "plans coming soon / contact us" state.

### 2. Verified gym info (`gymInfo/main`)

Dashboard → **Settings → Gym Info (Verified)**. Existing fields (`clubName`, `phone`, `address`, `timings`, `ladiesTiming`, `closedDay`, plans JSON, etc.) are preserved. Optional `email` and `whatsapp` fields were added.

- The homepage displays club name, phone, address, timings, ladies timing, closed day, email (only if set) and WhatsApp link.
- The AI chatbot also reads this document.
- Defaults are used only when a field is blank; overwrite them with confirmed details.
- Google Maps defaults to a search for club name + address until `siteContent/main.contact.mapUrl` is set.

### 3. Website content (`siteContent/main`) — optional

Dashboard → **Website**. Leaving sections empty is fine. Facilities, trainers, gallery and testimonials are stored in a single `siteContent/main` document; `gymInfo/main` is left untouched.

| Key | Shape | Display |
| --- | --- | --- |
| `heroImageUrl` | URL string | Replaces the decorative hero image |
| `aboutImageUrl` | URL string | Replaces the decorative about image |
| `about` | `{ "title": "...", "body": "..." }` | About heading and paragraph |
| `facilities` | `[{ "title", "description", "imageUrl" }]` | Facilities grid; an empty list shows an honest empty state |
| `trainers` | `[{ "name", "role", "bio", "imageUrl" }]` | Trainers section is **hidden entirely** when empty |
| `gallery` | `[{ "imageUrl", "caption" }]` | Photo grid with lightbox; an empty list shows an honest empty state |
| `testimonials` | `[{ "name", "message", "rating" }]` | `rating` is 1–5; an empty list shows an honest empty state |
| `contact` | `{ "mapUrl", "socials": { "instagram", "facebook", "youtube" } }` | Optional map link and social icons (http/https URLs only) |

All links must be `http(s)` (or root-relative for images). `javascript:`, `data:` and protocol-relative links are rejected server-side. `siteContent` is sanitized and whitelisted on read; only the fields above are ever returned publicly.

### 4. Decorative images

`assets/images/hero-gym.jpg`, `about-gym.jpg` and `cta-gym.jpg` are **stock/illustrative images** used as visual design elements only. They are not photographs of the real gym and must not be presented as real facilities or trainers. Replace them with real photos via `siteContent/main` (`heroImageUrl`, `aboutImageUrl`, gallery) when available.

---

## Public API behaviour

### `GET /api/public-site-data`

- Public, read-only, no auth. Uses Firebase Admin lazily.
- Loads `gymInfo/main`, `siteContent/main` and `plans` in parallel. If `plans` alone fails, returns gym/site content with `"plans": null`. If gym/site content fail, still returns plans and defaults. Only if all three fail does it return `503` (sanitized, `Cache-Control: no-store`).
- `200` responses send `Cache-Control: public, max-age=60, s-maxage=300, stale-while-revalidate=600` and permissive CORS (`*`, GET/OPTIONS only) because the payload contains only public, whitelisted fields.
- Response shape:
  ```json
  {
    "gym": {
      "clubName": "...", "phone": "...", "address": "...", "timings": "...",
      "ladiesTiming": "...", "closedDay": "...", "email": "", "whatsapp": "+91...",
      "whatsappUrl": "https://wa.me/...", "mapUrl": "https://...",
      "socials": { "instagram": "", "facebook": "", "youtube": "" }
    },
    "site": {
      "heroImageUrl": "", "aboutImageUrl": "",
      "about": { "title": "...", "body": "..." },
      "facilities": [], "trainers": [], "gallery": [], "testimonials": []
    },
    "plans": [],
    "meta": { "currency": "INR", "timezone": "Asia/Kolkata", "generatedAt": "ISO timestamp" }
  }
  ```
- Other methods return `405` with `Allow: GET, OPTIONS`.

### `POST /api/submit-public-lead`

Same-origin browser requests are allowed; cross-origin requests require the origin to be in the configured allow-list. Requests without an `Origin` header (server-to-server/curl) are still validated, throttled and deduplicated.

Request (JSON, max 16 KB):

```json
{
  "name": "Full name",
  "phone": "98765 43210",
  "email": "optional@example.com",
  "planInterest": "Monthly",
  "message": "What the visitor is looking for",
  "consent": true,
  "website": "",
  "formStartedAt": 1766320800000
}
```

- `phone` accepts Indian formats (`+91`, leading `0`, spaces/dashes) and is normalized to 10 digits starting 6–9.
- `email` is optional but validated if present; `planInterest` is optional.
- `consent` must be `true`; `formStartedAt` is the browser timestamp when the form loaded (must be at least 800 ms old and less than 24 h old).
- `website` is a hidden honeypot field. If filled, the function returns a fake success and writes nothing.

Safeguards and responses:

| Condition | Status | Notes |
| --- | --- | --- |
| Success | `200` | `{ ok: true, message, leadId }` |
| Honeypot filled | `200` | Fake success, nothing written |
| Validation / timing failure | `422` | `{ error, fields: { name?, phone?, email?, message?, consent?, form? } }` |
| Same phone submitted within 10 minutes | `409` | Friendly duplicate message; no second lead |
| More than 5 submissions per IP in 15 minutes | `429` | Includes `Retry-After` (seconds) |
| Invalid JSON | `400` | |
| Origin not allowed | `403` | On `OPTIONS` and `POST` |
| Non-POST method | `405` | `Allow: POST, OPTIONS` |
| Wrong `Content-Type` | `415` | Must be `application/json` |
| Body larger than 16 KB | `413` | |
| Firebase/database failure or missing env | `503` | Sanitized message; internal details are not returned to the browser |

Created lead document (`leads/{autoId}`) keeps the existing schema and adds optional fields:

```json
{
  "name": "Harpreet Singh",
  "phone": "9876543210",
  "email": "harpreet@example.com",
  "planInterest": "Monthly",
  "status": "New",
  "followUpDate": "",
  "source": "Website",
  "enquiry": "Message text",
  "notes": "",
  "history": [],
  "consent": {
    "contact": true,
    "source": "Website enquiry form",
    "textVersion": "2026-12",
    "timestamp": "ISO timestamp (UTC)"
  },
  "createdAt": "ISO timestamp",
  "updatedAt": "ISO timestamp"
}
```

The input is sanitized (angle brackets and control characters removed, length limits, Unicode-name rules) before storage; the dashboard escapes all lead fields again when rendering.

Internal collections (not client-readable; created only by the backend):

- `leadRateLimits/{sha256(salt + "|ip:" + ip)}` → `{ windowStart, count, updatedAt }` (epoch ms). Updated inside a Firestore transaction.
- `leadDedupe/{sha256(salt + "|phone:" + phone)}` → `{ leadId, createdAt, expiresAt }`. Checked and written in the same transaction as the new lead.

Existing collections (`members`, `payments`, `attendance`, `expenses`, `staff`, `salaryPayments`, `gymInfo`, `conversations`, `aiLogs`, `reminders`) were not migrated or modified in structure. Existing leads are untouched.

---

## Dashboard (Phase 1 changes)

- `dashboard.html` + `js/app.js` now live at `/dashboard`; unauthenticated visitors are redirected to `/owner-login`. The public `/` is the marketing homepage.
- All previous views remain: Dashboard, Members, Leads, Plans, Payments, Attendance, Daily Register, Expenses, Staff, Reports, Settings. New: **Website** (content editor).
- Plan form supports optional `durationLabel`, `benefits` (one per line), `order`, `popular`, `active`. Selectable plans populate the member form (previously broken).
- Lead view shows `source` (including `Website`), `email`, and consent details; converting a lead now guards against creating duplicate members from the same lead.
- Website editor validates JSON for facilities/trainers/gallery/testimonials before saving to `siteContent/main`.
- Dynamic text is escaped before rendering; row actions use delegated `data-action` handlers instead of inline `onclick`; CSV exports guard against formula injection; print popups are escaped.
- Dates shown/created by "today" helpers use `Asia/Kolkata`; formatting handles ISO date-only and timestamp values.
- `seedPlans()` and the Settings default plan price list were removed. No plan prices are seeded anywhere.
- Lead conversion still creates the member with expiry set to today (legacy behaviour) and the toast tells the owner to set the plan, fee and expiry. Proper membership periods are a Phase 2 item.

---

## AI chatbot (`/api/ai-chat`)

Unchanged in Phase 1. The floating widget (`js/chat-widget.js`) is loaded on the homepage and dashboard. It reads verified gym info from `gymInfo/main` and stores conversations in `conversations` and logs in `aiLogs`. It requires `OPENAI_API_KEY`, `OPENAI_MODEL` and `FIREBASE_SERVICE_ACCOUNT`; without them it returns a `502` (as observed on the live site before Phase 1).

---

## Local development and tests

### Unit tests

No dependencies need to be installed. From the repository root (Node 18+; verified on Node 26):

```bash
node --test "tests/*.test.mjs"
```

Suites:

- `tests/lead-validation.test.mjs` — phone/email/name/message sanitization, honeypot, timing rules, IP/header parsing, hashing.
- `tests/public-data.test.mjs` — URL safety, plan normalization/sorting, gym/site sanitization and limits, loader fallback behaviour with a fake Firestore.
- `tests/public-site-data.handler.test.mjs` — CORS preflight, `200` caching/headers, `405`, sanitized `503`, default handler failing closed without Firebase config.
- `tests/submit-public-lead.handler.test.mjs` — CORS/origin rules, method/content-type/size/JSON checks, validation and timing errors, honeypot, successful lead + throttle + dedupe writes, base64 bodies, duplicate `409`, IP throttle `429` with `Retry-After`, window reset, sanitized `503` on config/transaction failures.

JavaScript syntax check (optional; copy or pipe as an ES module):

```bash
node --input-type=module --check < js/app.js
```

### Previewing locally

- **Static-only visual check:** serve the folder with any static server (e.g. `python -m http.server 8080`) and open `http://localhost:8080/`. Clean routes like `/owner-login` will not resolve without rewrites; use `/owner-login.html` and `/dashboard.html` directly. API calls will fail, so the homepage will show its plans-unavailable and empty states. This is useful for checking layout and responsiveness only.
- **Full local integration:** use Netlify CLI (`npm i -g netlify-cli`, `netlify dev`) with `FIREBASE_SERVICE_ACCOUNT` set locally (e.g. via a git-ignored `.env` or your shell). `netlify.toml` provides the rewrites and function bundling. Never commit the service-account JSON.

### Deployment

Deploy through Netlify (connected repository or `netlify deploy --prod`). Before or after deploying Phase 1 code, verify the items below.

---

## Manual verification checklist (after configuring env vars)

1. `GET /api/public-site-data` returns `200` with JSON; `plans` reflects Firestore; `plans` is `null` if the plans query fails.
2. `/` loads with no console errors; plans, facilities/gallery/testimonials empty states and hidden trainers behave as expected; the plans section shows real prices from Firestore only.
3. Enquiry form: invalid fields show inline errors; a valid submission creates one `leads` document with `source: "Website"`; resubmitting the same phone within 10 minutes returns the duplicate message; submitting 6 times from one IP within 15 minutes returns the rate-limit message.
4. `/owner-login` signs in the owner and redirects to `/dashboard`; unauthenticated `/dashboard` redirects to `/owner-login`; logout returns to `/owner-login`; already signed-in owners visiting `/owner-login` go to `/dashboard`.
5. Dashboard smoke test at desktop, tablet and mobile widths: sidebar toggle, members, leads (incl. Website source and conversion), plans (incl. new optional fields/active toggle), website editor save, payments, attendance, daily register, expenses, staff, reports, settings.
6. Confirm `/netlify/*`, `/tests/*`, `/README.md`, `/PROJECT_AUDIT.md`, `/firestore.rules`, `/storage.rules` return 404 on the deployed site.
7. AI chat responds once `OPENAI_API_KEY`, `OPENAI_MODEL` and `FIREBASE_SERVICE_ACCOUNT` are set.

---

## Security status & Phase 2

Phase 1 puts all public reads/writes behind Netlify Functions and adds validation, origin checks, rate limiting and duplicate suppression. **It does not yet make the Firebase data private.**

Still open and explicitly deferred to Phase 2+ (do not treat as resolved):

- `firestore.rules` still allows any authenticated Firebase user to read/write data. The dashboard redirect stops signed-out visitors, but anyone who can create a Firebase Auth account could use the web SDK directly. Disable public sign-up in Firebase Authentication, and do not consider owner-only access enforced until the Phase 2 rules and custom-claim/allow-list checks are deployed.
- `ADMIN_EMAIL` in `js/firebase-config.js` is a placeholder and is not enforced anywhere.
- Membership periods/renewals, timezone consistency across the whole app, WhatsApp/SMS/email messaging, scheduled reminders and other roadmap items are out of scope for Phase 1.
- The AI chat function is unchanged and still requires its environment variables; verify it separately.
- Stock images are illustrative only and must be replaced with real photos before being described as the gym's own facilities.

See `PROJECT_AUDIT.md` §9–§10 for the full Phase 1 plan, remaining phases and open owner decisions.
