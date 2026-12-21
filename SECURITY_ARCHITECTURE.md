# Security architecture

Firebase Authentication and Firestore remain active. Firebase Storage is not configured, initialized, or required. Member avatars are generated from names; homepage images use local static files or validated HTTPS URLs.

## Access controls

- Owner pages check the server-signed Firebase custom claim `owner === true` after forcing an ID-token refresh.
- Protected membership/payment endpoints verify the bearer ID token server-side with revocation checks, require the owner claim, validate requests, rate limit, and use safe error responses.
- Public site data and public lead submission execute through Netlify Functions with Firebase Admin SDK. Lead submission validates fields and uses dedupe/rate limits.
- Firestore rules restrict operational collections to owner claims, deny browser writes to membership periods and bookkeeping collections, and default deny unmatched paths.
- Admin credentials stay in server environment configuration. Never deploy them as browser assets.

## Free-tier boundaries and outstanding risks

- Browser Firebase configuration is public client configuration; it is not an authorization control.
- In-memory Netlify rate limiting can be instance-local. Persistent lead deduplication helps with duplicate submissions but does not provide a global throttle.
- Some dashboard sections still make broad collection reads; pagination and read reduction remain unfinished.
- A third-party CDN supplies jsPDF for on-demand local receipt generation. If unavailable, PDF actions fail gracefully; the script is not bundled locally.
- CSP is not configured. Production origins, rules deployment and owner claim assignment require operator verification.
- Membership application submission, owner review and UPI report decisions are implemented locally. WhatsApp Mock, Manual and gated Cloud API functions are present, but scheduled expiry/welcome/renewal sending and live Meta delivery have not been verified or implemented as a production schedule. Email automation is not implemented.
