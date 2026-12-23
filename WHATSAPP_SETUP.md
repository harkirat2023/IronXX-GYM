# IRONX WhatsApp Communications Setup

## Current behavior and safety defaults

- Development can use **Mock**, which never calls Meta. Mock events are labeled `Simulated` and are not counted as delivery.
- Production starts in **Manual** mode. It opens an official `wa.me` URL and records `Manual Pending`; the owner must press Send in WhatsApp. “Manually Sent” is an owner note, not provider-confirmed delivery.
- **Cloud** sends require both the owner setting and server-side `WHATSAPP_ENABLED=true`, complete credentials, and an approved template configuration. Cloud mode is off by default. This project has not sent a real WhatsApp message or verified a Meta account.
- Membership and successful-payment transactions write deterministic communication outbox jobs in the same Firestore transaction. Queue failures do not undo the membership/payment.
- The scheduler processes at most two messages per invocation. It runs on published Netlify deploys every 15 minutes. It does not run automatically in `netlify dev`; use the local dry-run command below.

## Developer setup (Meta app and Netlify integration)

1. In [Meta for Developers](https://developers.facebook.com/), create or select a Business app and add the WhatsApp product. Use the gym owner’s Business Portfolio and WhatsApp Business Account, or request explicit partner access from the owner. Do not register the gym number under a developer-owned portfolio without the owner’s agreement.
2. The **gym owner** must own/control the WhatsApp Business Account and phone number, complete any requested business/number verification, and approve the templates. A developer cannot approve customer-facing content on the owner’s behalf.
3. In WhatsApp API Setup / WhatsApp Manager, record the **Phone Number ID** and **WhatsApp Business Account ID**. These are IDs, not phone numbers or tokens.
4. Create a system user in the owner’s Business Portfolio, assign the WhatsApp account and required messaging permissions, and generate a long-lived token with the relevant WhatsApp Business Platform permissions. Keep the token private. Never put it in browser JavaScript, screenshots, Git, or a customer-facing form.
5. In the Meta app’s Basic settings, copy the **App Secret**. Generate an unrelated random **Webhook Verify Token** yourself; it is a shared setup string, not a Meta-issued credential.
6. Create and submit the required templates in WhatsApp Manager. The copy saved in this owner portal is for Mock/Manual preview only. Saving it does not create, edit, or approve a Meta template. Set each Cloud template name/language below to the exact approved name/language and match its body parameter count/order.
7. In Meta Webhooks, configure the callback URL as `https://<published-netlify-site>/.netlify/functions/whatsapp-webhook`, enter the verify token, and subscribe the WhatsApp Business Account to message status and inbound message events. The function checks `X-Hub-Signature-256` against the raw body and `WHATSAPP_APP_SECRET`.
8. In Netlify Site configuration → Environment variables, add the values below. Apply them to the published deploy context. Do not enable paid sending while configuring. The UI diagnostics show only whether values exist, never their values.
9. Start in Manual mode. After a controlled review with the gym owner, set `WHATSAPP_ENABLED=true`, configure the desired owner settings, verify approved templates and opt-in records, then ask the owner to explicitly enable Cloud automation. The code change or Netlify deploy alone does not turn on Cloud sends.

### Server environment variables

Names match the application implementation. Older `WHATSAPP_API_VERSION` is still accepted as a fallback; use `WHATSAPP_GRAPH_API_VERSION` for new setup.

| Variable | Source / purpose |
| --- | --- |
| `FIREBASE_SERVICE_ACCOUNT` | Firebase Console → Project settings → Service accounts → generate private key. Store as server-only JSON in Netlify/local environment. Never commit it. |
| `WHATSAPP_ENABLED` | Owner/developer controlled server kill switch. Set `false` until live sending has explicit owner approval. |
| `WHATSAPP_PROVIDER` | Server-side provider override: `mock`, `manual`, or `cloud`. Cloud still requires `WHATSAPP_ENABLED=true`. |
| `WHATSAPP_TEST_MODE` | When `true`, Cloud sends are restricted to `WHATSAPP_TEST_RECIPIENTS` only. Empty allowlist blocks all sends. |
| `WHATSAPP_TEST_RECIPIENTS` | Comma-separated allowlisted Indian mobile numbers (e.g. `919876543210`) permitted during test mode. |
| `WHATSAPP_ACCESS_TOKEN` | Meta Business Portfolio system-user token (or temporary test token) with WhatsApp messaging permissions. Secret. |
| `WHATSAPP_PHONE_NUMBER_ID` | Meta WhatsApp API Setup phone number ID. |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | Meta WhatsApp Manager / Business Account ID. |
| `WHATSAPP_APP_SECRET` | Meta app Basic settings. Secret used for webhook HMAC validation (`whatsapp-webhook`). Not required for outbound `Test Connection` / `Send Test Message`. |
| `WHATSAPP_VERIFY_TOKEN` | Random secret chosen during webhook setup, also entered in Meta webhook configuration. |
| `WHATSAPP_GRAPH_API_VERSION` | Explicit supported Graph API version (e.g. `v25.0` or `v27.0`). Check Meta’s current Graph API support before changing it. |
| `WHATSAPP_TEMPLATE_NAME` | Approved fallback template name, if used. |
| `WHATSAPP_TEMPLATE_LANGUAGE` | Exact approved language code, commonly `en_US`. |
| `WHATSAPP_TEMPLATE_WELCOME` | Approved welcome template mapping. |
| `WHATSAPP_TEMPLATE_EXPIRY_7D` | Approved utility expiry reminder mapping. |
| `WHATSAPP_TEMPLATE_RENEWAL_3D` | Approved utility renewal reminder mapping. |
| `WHATSAPP_TEMPLATE_RENEWAL_CONFIRMATION` | Approved renewal confirmation mapping. |
| `WHATSAPP_TEMPLATE_PAYMENT_CONFIRMATION` | Approved payment confirmation mapping. |
| `WHATSAPP_TEMPLATE_PENDING_PAYMENT` | Approved pending payment reminder mapping. |
| `WHATSAPP_TEMPLATE_EXPIRED_MEMBERSHIP` | Approved expired membership mapping. |
| `WHATSAPP_TEMPLATE_PROMOTION` | Approved marketing template mapping. |
| `WHATSAPP_EST_UTILITY_COST_PER_MESSAGE` | Owner/developer conservative estimate for budget reservation. Not a Meta price guarantee. |
| `WHATSAPP_EST_MARKETING_COST_PER_MESSAGE` | Separate marketing estimate. Not a Meta price guarantee. |

`.env.example` contains placeholders. Copy it to a local ignored `.env` only when needed; do not overwrite an existing `.env`. Netlify production values belong in Netlify’s environment configuration. An empty or missing cost estimate blocks a Cloud send when a monthly budget is configured. Estimates do not guarantee the eventual Meta invoice.

## Gym owner setup and approvals

The owner should retain control of the Business Portfolio, WhatsApp phone number, payment/billing method, approved message copy, and the decision to activate paid Cloud sends. Share only the IDs and approved template names with the developer; enter access tokens and app secrets directly into the approved secret manager. The owner must:

1. Provide the developer/agency access to the correct WhatsApp Business Account if needed.
2. Approve each service/marketing template and its category in WhatsApp Manager.
3. Confirm business phone and customer support contact information.
4. Review the message budget, daily limit, customer consent records, and recipient previews.
5. Explicitly approve Cloud activation. Keep Manual mode if no paid API use is desired.
6. Record the authorized business contact responsible for token rotation and billing alerts.

Do not share customer lists, access tokens, or app secrets over chat. Existing members are not automatically opted in; separate service and marketing consent start false unless recorded. Customers can reply `STOP`, `STOP ALL`, `UNSUBSCRIBE`, `CANCEL`, or `OPT OUT` to withdraw both WhatsApp consent types through the signed webhook.

## Local Mock and scheduler testing

1. Install the project’s existing dependencies/tooling; this repository has no root `package.json` test script.
2. Use Mock in the owner portal. It stores `Simulated` queue records and makes no external request.
3. Configure `FIREBASE_SERVICE_ACCOUNT` in a private local environment if testing against a non-production Firebase project. Prefer a dedicated test project; never use a live production dataset for queue tests.
4. Inspect due work without sending or changing job status:

   ```powershell
   node scripts/run-communications-dry-run.js
   ```

5. `npx netlify dev` does not automatically invoke the scheduled function. The owner portal’s **Run Due Messages** button invokes the authenticated dry-run/processing API; Mock mode is safe, while Manual mode can open WhatsApp, and Cloud mode can charge if deliberately enabled.
6. The production scheduled function is `process-communications`, declared in `netlify/functions/process-communications.js`, polling every 15 minutes in UTC. It processes up to two jobs per invocation to fit a short function execution window. Scheduler runs only on a published deploy. Review Netlify function logs and usage after deployment.

Netlify documents Scheduled Functions as available on all pricing plans; they execute on published deploys, use UTC cron, and have a 30-second limit. Function execution still consumes the account’s applicable usage allowance. The local dry-run is not a scheduler and does not prove production scheduling works.

## What a sent status means

| Status | Meaning |
| --- | --- |
| `Queued` / `Processing` | Durable backend job, not sent. |
| `Simulated` | Mock-only simulation; no external request. |
| `Manual Pending` | A `wa.me` link is available; owner still must press Send. |
| `Manually Sent` | Owner marked the action as done; not Meta-confirmed. |
| `Accepted` / `Sent` | Meta accepted the API request (`deliveryConfirmed: false`); not yet confirmed delivered. Legacy `Submitted` records are still recognized. |
| `Delivered` / `Read` | Meta webhook confirmation. |
| `Failed` / `Skipped` | Failed or suppressed after revalidation. |
| `Delivery Unknown` | A timeout made acceptance ambiguous; never blindly retried. |

Only explicitly rejected rate-limit responses are automatically retried, with a bounded attempt count. Network timeouts and ambiguous 5xx responses become `Delivery Unknown`. Eligible failures can be manually retried from Message History. A successful payment or membership is never rolled back because messaging failed.

## Firestore access and indexes

The browser may read communication settings only for a Firebase account with the server-issued `owner === true` claim. It cannot write communication settings, message history, queue jobs, usage reservations, templates, campaigns, or webhook events. Netlify Admin SDK functions own those writes. Do not loosen rules to public access to “fix” an owner error.

Queries use equality filters and single-field timestamp sorting/ranges. Firestore’s automatic single-field indexes are sufficient for the current query shapes; no custom composite index is currently required. If a future query adds filters over different fields, deploy the composite index Firestore reports rather than disabling rules.

## Rotation and handover

The owner should maintain the Meta portfolio and billing relationship. Rotate system-user tokens and the webhook verify token when staff/agency access changes, then update Netlify variables and redeploy. Rotate the App Secret through Meta app settings if exposed. Verify webhook delivery after rotation. Revoke the old token only after the replacement has been tested. Never paste secrets into issue trackers or screenshots.

## Hosting and cost boundaries

Mock and Manual work without Meta API charges. Cloud API charges are set by Meta’s current pricing, template category, country, and policy. The portal’s budget is an application-side estimate and reservation guard, not invoice reconciliation. Netlify Scheduled Functions are available on free plans according to Netlify documentation, but scheduled invocations and API work use Netlify function allowance. Firestore usage scales with owner page reads, the daily/15-minute scheduler lookups, candidate member revalidation, and each job/usage write; use the bounded batches and avoid refreshing the history screen repeatedly for large datasets.

## Owner-only test connection and test send

In the dashboard under **WhatsApp Communications → Settings** (or Overview quick action):

1. Click **Test Connection** (`POST /api/communication-admin`, `{ action: "test-connection" }`). This reads sender metadata (`GET /{version}/{phoneNumberId}`) from Meta without sending a message and never exposes access tokens.
2. Under **Send Test Message**, enter an allowlisted Indian mobile number, confirm the exact Meta-approved template name (e.g. `hello_world` with language `en_US`), and click **Send Test Message** (`{ action: "send-test", recipient, templateName, language }`).
   - Built-in `hello_world` sends **no body parameters** (`components` omitted), matching Meta's required signature.
   - API acceptance is recorded as **`Accepted`** with `deliveryConfirmed: false`. Confirmed delivery only happens when Meta posts a signed webhook status event.
   - Keep `WHATSAPP_TEST_MODE=true` until production templates and consents are approved.

## Notes on duplicate `.env` keys

Avoid defining the same variable twice in `.env` (for example `WHATSAPP_ENABLED`, `WHATSAPP_PROVIDER`, or `WHATSAPP_TEMPLATE_LANGUAGE`); remove stale duplicate lines manually so the active value is unambiguous.

## References

- [Meta WhatsApp Business Platform overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview)
- [Meta webhook signature validation](https://developers.facebook.com/docs/graph-api/webhooks/getting-started)
- [Netlify Scheduled Functions](https://docs.netlify.com/build/functions/scheduled-functions/)
