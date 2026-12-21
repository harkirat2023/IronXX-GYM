# Testing report

## Local automated checks

Run from the repository root:

```sh
node --test tests/*.test.mjs
```

Latest verified result: **160 passed, 0 failed**. Tests cover Firebase Admin parsing, auth/owner claim enforcement, Firestore-only configuration, public content/lead/application handlers, WhatsApp mode utilities, membership services and frontend source expectations. They use local fakes and do not prove production Firebase/Netlify connectivity or Meta delivery.

JavaScript syntax check (PowerShell):

```powershell
Get-ChildItem -Recurse -File -Include *.js,*.mjs | Where-Object { $_.FullName -notmatch '\\node_modules\\' } | ForEach-Object { node --check $_.FullName; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }
```

## Browser and manual checks

A local static-server attempt could not be reached by the isolated browser runtime, so screenshot and interactive visual verification were not completed. The authenticated dashboard also needs a Firebase owner session.

Configure Firebase web settings and Admin credentials, deploy rules, assign the owner claim, then use `netlify dev` to verify homepage data and enquiries, owner login, dashboard reads and each owner mutation. Repeat against a Netlify deploy and inspect browser console/network requests. Check desktop, tablet and mobile layout. Live checks require valid project access and were not represented as passed here.
