# Security architecture

## Trust boundaries

- Browser Firebase config is public. Firestore and Storage rules use the strict server-signed Firebase custom claim `owner === true`.
- Owner mutations (`create-member`, `renew-membership`, `record-payment`, `convert-lead`) pass through Netlify Functions. The shared handler verifies a Firebase ID token with revocation checking, requires the owner claim, validates method/content type/body and applies rate limiting before invoking the service.
- Public site data, enquiry and AI chat functions use Firebase Admin SDK. Lead submission validates and normalizes fields, rate limits and deduplicates. Admin SDK bypasses Firebase rules.
- Membership period writes and bookkeeping are denied to browser clients. Membership operations use Firestore transactions and idempotency records.

## Rules and operational controls

`firestore.rules` permits owner access to operational collections, owner reads and server-only writes for membership history, and denies backend bookkeeping collections and all unmatched paths. `storage.rules` currently grants the owner claim access to every Storage path. Deploy using `firebase deploy --only firestore:rules,storage`.

Grant/remove claims only through `scripts/set-owner-claim.js`; protect `FIREBASE_SERVICE_ACCOUNT`. Rotate a service account key in Google Cloud/Firebase if exposed, update Netlify, then revoke/delete the old key. Configure public endpoint origin restrictions and production secrets in Netlify.

## Remaining risks and limits

- Client Firebase configuration in the source is intentionally placeholder-only and must be populated for the site to connect.
- Storage rules currently allow an authorized owner read/write across all paths; they do not validate MIME type, size or path ownership.
- Public endpoint in-memory rate limiting may be instance-local on serverless deployments. Lead dedupe is persisted, but distributed throttling is not guaranteed.
- `ai-chat` is public and depends on OpenAI configuration; prompt abuse/cost controls remain an operational concern.
- No CSP is configured in `netlify.toml`; its comment says a tailored policy remains pending.
- Owner claim assignment, deployed rules, production origins, and actual service behavior require operator verification.
- No email, WhatsApp, campaigns, message logs, or scheduled membership automation exists in this Phase 2 code.
