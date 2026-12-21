# Environment variables

Configure server values in Netlify → Site configuration → Environment variables. For local Netlify CLI use an ignored `.env` file or shell environment. Do not commit `.env`, private keys or tokens.

| Variable | Required for | Obtain/configure |
|---|---|---|
| `FIREBASE_SERVICE_ACCOUNT` | Firebase Admin functions and owner claim script | Firebase Console → Project settings → Service accounts → Generate new private key. Store the JSON securely; Netlify value is the complete JSON string. Private; rotate if exposed. |
| `ALLOWED_ORIGIN` | Explicit browser origin allow-list | Set to the deployed site origin, e.g. `https://<your-site>.netlify.app`; same-origin is allowed. |
| `ALLOWED_ORIGINS` | Optional additional origins | Comma-separated exact origins, only if needed. |
| `SITE_URL` | Origin allow-list fallback | Set deployed HTTPS origin. |
| `OPENAI_API_KEY` | Existing AI chat | Obtain from OpenAI platform API keys; configure server-side in Netlify. Private; rotate if exposed. |
| `OPENAI_MODEL` | Optional AI chat model selection | Set an available model name; defaults to `gpt-4o-mini`. |
| `LEAD_HASH_SALT` | Optional lead dedupe hashing | Generate a long random value locally; private and stable across deploys. |
| `GOOGLE_APPLICATION_CREDENTIALS` | Optional claim-script alternative | Path to service-account JSON for local script use only; never deploy a local path. |
| `OWNER_UID` | Optional claim-script UID input | Firebase Authentication user UID; not a secret, but protect owner assignment workflow. |
| `WHATSAPP_ENABLED` | Cloud WhatsApp send gate | Set to `true` only after owner authorization; defaults to unset/off. May allow chargeable messages. |
| `WHATSAPP_ACCESS_TOKEN` | Meta Cloud API | Meta developer/system-user token; private and rotate if exposed. |
| `WHATSAPP_PHONE_NUMBER_ID` | Meta Cloud API | WhatsApp Manager/API Setup phone number ID. |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | Meta Cloud API | WhatsApp Business Account ID. |
| `WHATSAPP_VERIFY_TOKEN` | Future webhook verification | Owner-generated random secret, private. |
| `WHATSAPP_APP_SECRET` | Future webhook signature validation | Meta app secret, private. |
| `WHATSAPP_API_VERSION` | Graph API endpoint | Supported Graph API version selected for the Meta app. |
| `WHATSAPP_TEMPLATE_NAME` | Cloud template sends | Approved template name in WhatsApp Manager. |
| `WHATSAPP_TEMPLATE_LANGUAGE` | Cloud template sends | Approved template language code, commonly `en_US` if configured. |
| `WHATSAPP_EST_COST_PER_MESSAGE` | Estimated budget guard | Owner-maintained conservative estimate based on current Meta pricing; no cost is assumed by code. |

`js/firebase-config.js` contains public web-app configuration. Obtain API key, auth domain, project ID, sender ID and app ID from Firebase Console → Project settings → General → Web app. These are public identifiers, not Admin credentials. Storage bucket is not needed. No WhatsApp, Resend, `TIMEZONE`, or messaging variables are currently consumed by the code.

Netlify UI is preferred for production secrets. To run `netlify dev`, configure environment variables locally using a git-ignored `.env`; verify `.gitignore` before adding one. Do not paste secrets into source or documentation.
