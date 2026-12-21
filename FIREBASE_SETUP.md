# Firebase setup

Use the existing IRONX Firebase project when available. No credential values belong in Git.

1. In Firebase Console, select the project. Under **Project settings → General → Your apps**, create/select a Web app and copy its web configuration into `js/firebase-config.js` (the web API key and app IDs are public identifiers; access is controlled by rules).
2. Under **Authentication → Sign-in method**, enable the sign-in provider used by the owner login. Create/verify the owner account and keep self-service registration disabled unless deliberately required.
3. In **Project settings → Service accounts**, generate a private key. Store it securely and configure its entire JSON as `FIREBASE_SERVICE_ACCOUNT` in Netlify environment variables. For local use, supply it in an ignored `.env` consumed by Netlify CLI. Never commit the key.
4. Install Firebase CLI (`npm install --global firebase-tools`), authenticate (`firebase login`), and select the intended project (`firebase use --add`). Check `firebase.json` before deployment.
5. Firestore is the only Firebase rules product used by the app. No Storage bucket setup or Blaze plan is required. Deploy the included rules from the repository root:

```sh
firebase deploy --only firestore:rules --project ironxx-gym
```

6. Find the owner's UID in Firebase Console → Authentication → Users. With function dependencies installed, grant the claim using the service account environment variable:

```sh
node scripts/set-owner-claim.js <OWNER_FIREBASE_UID>
```

The script revokes refresh tokens; sign out/in to receive the new claim. Remove access with `node scripts/set-owner-claim.js <OWNER_FIREBASE_UID> --remove`.

The app's Firestore public reads go through Netlify Admin SDK functions, so deployed rules deny direct public client access. Firebase live deployment and login were not verified by the local test suite.
