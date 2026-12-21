# WhatsApp communication modes

The dashboard's WhatsApp Communications tool supports:

- **Mock:** records a simulated result only; sends no message.
- **Manual:** default production behavior; opens a `wa.me` link and leaves the record `manual_pending`. The owner presses Send in WhatsApp. This is not reported as delivered.
- **Cloud:** optional official Meta Graph API template send. It is available only when the owner selects Cloud, enables the automation switch, and the server has `WHATSAPP_ENABLED=true` plus credentials. Sending can incur Meta charges; the setting is off by default.

## Static assets

Place the genuine UPI QR image at `assets/images/payment/upi-qr.png`. The app does not fabricate a QR and falls back to payment at the gym when absent.

## Meta configuration

1. Create/configure a Meta Business portfolio and WhatsApp Business Account, add/verify the gym phone number and create an approved utility template in WhatsApp Manager.
2. Obtain a system-user access token, phone number ID and business account ID in Meta for Developers / WhatsApp API Setup. Keep the token private.
3. Configure Netlify environment values: `WHATSAPP_ENABLED=false` initially, `WHATSAPP_ACCESS_TOKEN=<private token>`, `WHATSAPP_PHONE_NUMBER_ID=<id>`, `WHATSAPP_BUSINESS_ACCOUNT_ID=<id>`, `WHATSAPP_VERIFY_TOKEN=<random private string>`, `WHATSAPP_APP_SECRET=<Meta app secret>`, `WHATSAPP_API_VERSION=<supported Graph API version>`, `WHATSAPP_TEMPLATE_NAME=<approved template name>`, `WHATSAPP_TEMPLATE_LANGUAGE=en_US`, and `WHATSAPP_EST_COST_PER_MESSAGE=<your current conservative estimate>`.
4. Choose Manual mode first. Cloud mode remains disabled until `WHATSAPP_ENABLED=true`; then the owner must separately turn on automation in the dashboard. Confirm current Meta pricing and budget before enabling.

Current implementation includes Mock/Manual/Cloud modes, consent gating, owner-triggered template send, and basic daily/monthly guard checks. Automatic scheduled expiry/welcome/reminder jobs, delivery webhook updates, durable retries, approved-template variable mapping and full promotional campaign management are not complete. Do not treat the current Cloud path as production-ready until those are implemented and tested.
