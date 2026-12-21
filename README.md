# IRONX FITNESS CLUB

Static HTML, CSS and vanilla JavaScript website and owner dashboard for IRONX FITNESS CLUB, using Firebase Authentication, Cloud Firestore and Netlify Functions. Core functionality does not use Firebase Storage.

## Implemented status

- **Phase 1 (local implementation):** public homepage, Firebase owner login, responsive owner shell, public plans/content and enquiry submission through a Netlify Function.
- **Phase 2 (local implementation):** server-verified owner custom claims, Firestore rules, protected owner APIs, member and payment management, membership period history, transactional renewals/payment/lead conversion, idempotency, reports, CSV export, backups and membership applications with UPI report review. The owner interface includes dashboard metrics, global search, applications, staff/expenses, leads, attendance and settings.
- Automated tests are run with `node --test tests/*.test.mjs` (latest local result: 160 passed, 0 failed). They exercise local code and fakes; they do not verify connected Firebase or Netlify production services.
- Firebase/Netlify live configuration and browser behavior require manual verification. WhatsApp communications are implemented as local code in Mock, Manual and gated Cloud API modes; live Meta delivery, credentials, scheduled automation and production behavior remain unverified. Email campaigns are not implemented.

## Run and deploy

Requirements: Node.js, npm, Firebase CLI and Netlify CLI. Install function dependencies with `npm --prefix netlify/functions install`.

Run tests from the repository root:

```sh
node --test tests/*.test.mjs
```

Run locally with Netlify Dev after configuring local environment variables:

```sh
npm install --global netlify-cli
netlify dev
```

Deploy rules and application:

```sh
firebase deploy --only firestore:rules --project ironxx-gym
netlify deploy --prod
```

See [Firebase setup](FIREBASE_SETUP.md), [security architecture](SECURITY_ARCHITECTURE.md), [membership lifecycle](MEMBERSHIP_LIFECYCLE.md), [environment variables](ENVIRONMENT_VARIABLES.md), and [testing report](TESTING_REPORT.md). Netlify's publish directory is the repository root and functions are in `netlify/functions`.

See [WhatsApp setup and operating modes](WHATSAPP_SETUP.md) for Mock, Manual and optional Cloud API behavior. Manual mode does not confirm delivery; Cloud sends require server credentials and explicit dashboard enablement and may incur Meta charges.

## Owner access

Create/enable the intended owner account in Firebase Authentication, then assign its Firebase UID the server-signed `owner: true` custom claim using `scripts/set-owner-claim.js`. Never grant the claim from browser code. See [FIREBASE_SETUP.md](FIREBASE_SETUP.md).
