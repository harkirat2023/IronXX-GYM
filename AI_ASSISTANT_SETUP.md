# IRONX AI Assistant Setup

## Configuration

The public website and authenticated owner assistant share the existing `/.netlify/functions/ai-chat` function. The public route reads a strict allowlist of gym contact information, public offers and active public membership plans. Private owner questions require a Firebase ID token verified by Firebase Admin and the strict server-signed `owner: true` custom claim.

Set these variables in Netlify under **Site configuration → Environment variables**. Do not commit `.env` files or expose the key in browser assets.

| Variable | Value |
| --- | --- |
| `OPENAI_API_KEY` | `<OpenAI API key>` |
| `OPENAI_MODEL` | `gpt-4o-mini` |
| `OPENAI_MAX_TOKENS` | `400` (capped at 600) |
| `FIREBASE_SERVICE_ACCOUNT` | `<Firebase service account JSON>` |

Obtain the OpenAI key from the OpenAI API dashboard, then paste it only into Netlify's encrypted environment variable form. The API account may incur usage charges; choose a project budget/alert before enabling it. No key is needed for the browser.

After changing Netlify function variables, publish a new Netlify deploy for the function runtime to receive them. A deploy does not change Firebase plan data. Keep the Firebase Admin key restricted to trusted server environments and rotate it through Google Cloud IAM if exposed.

## Local use

1. Copy `.env.example` to an ignored local `.env` file and fill the placeholders locally.
2. Install function dependencies with `cd netlify/functions; npm install`.
3. Start Netlify Dev from the repository root with `npx netlify dev`.
4. Open the public page to use public gym information. Sign in as the owner to use the floating Owner Business Assistant.

If `OPENAI_API_KEY` is missing or invalid, the assistant reports a controlled unavailable response. Owner business queries remain server-side and read-only. Only the selected question-specific result is sent to OpenAI; phone numbers, addresses, dates of birth and credentials are excluded. The service applies the existing per-IP rate limit and caps completions with `OPENAI_MAX_TOKENS`.

## Owner questions currently supported by controlled retrieval

- Pending and partially paid membership periods (up to 100 result rows).
- Memberships expiring within seven days (up to 100 rows).
- Current and previous month recorded revenue, expenses and salary payments.
- Monthly membership growth and total member count (up to 1,000 records for those counts).

Revenue is calculated only from recorded payment documents. Current expense and salary summaries are separate fields and are summed once for net income. The assistant cannot mutate Firestore. If a requested report is outside the implemented retrieval categories, it should say the verified facts are unavailable.

## Verify locally

```powershell
node --test tests/ai-chat.handler.test.mjs
node --check netlify/functions/ai-chat.js
```

