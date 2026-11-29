# Firebase setup for Dukan Yantra and NearBasket

## What is already in this project

The project already includes Firebase SDK (`firebase` in `package.json`), initialization in
`src/lib/firebase.ts`, email/password Authentication and profile documents in
`src/app/firebaseAuth.tsx`, and a localStorage-to-Firestore sync layer in
`src/lib/cloudSync.ts`.

The current sync design stores each account's app data under:

- `users/{Firebase Auth UID}` — profile
- `users/{Firebase Auth UID}/kv/{key}` — synced app data
- `users/{Firebase Auth UID}/kv/{key}~1`, `~2`, etc. — chunks for large values

This is account backup/sync of app state. It is not yet a normalized, multi-shop cloud database;
it does not automatically make separate users share products or inventory. Each signed-in Firebase
UID has its own private sync area. Do not use this design alone for a shared marketplace.

## 1. Keep the existing Firebase project and web app

1. Select the existing project configured in `firebase-applet-config.json`; do not create or substitute a project for production.
2. Confirm its Web app and the named Firestore database match that file and `firebase.json`.
3. Confirm Authentication > Sign-in method > Email/Password is enabled.
4. Confirm the named Cloud Firestore database exists.
5. If you use Firebase Storage, confirm it is enabled and review its billing/plan requirements.

The project currently embeds its Firebase web configuration in `firebase-applet-config.json`.
No custom Vercel environment variables are required when deploying that configuration. If you
choose to override it, provide all of these values together in Vercel and rebuild:

- `VITE_FIREBASE_API_KEY`
- `VITE_FIREBASE_AUTH_DOMAIN`
- `VITE_FIREBASE_PROJECT_ID`
- `VITE_FIREBASE_STORAGE_BUCKET`
- `VITE_FIREBASE_MESSAGING_SENDER_ID`
- `VITE_FIREBASE_APP_ID`

`VITE_FIREBASE_MEASUREMENT_ID` and `VITE_FIREBASE_FIRESTORE_DATABASE_ID` are optional overrides.
These are public Firebase web-app settings, not secrets. Never put service-account JSON/private
keys in frontend code or `VITE_` variables.

`VITE_GOOGLE_MAPS_API_KEY` is separate from Firebase and is needed for map/location features.
If those features are used in production, add it to Vercel and restrict the key by the deployed
site's HTTP referrers and the specific Maps APIs enabled for this app. Its absence does not prevent
Firestore connectivity.

## 2. Deploy Firestore rules

Install Firebase CLI if needed, sign in, and select the correct project:

```bash
npx firebase-tools login
npx firebase-tools use --add
npx firebase-tools deploy --only firestore:rules
```

If you have enabled Storage and want to use the provided Storage rules:

```bash
npx firebase-tools deploy --only storage
```

Review the project selected by `firebase-tools use --add` before deploying. The rules isolate each
user's profile and `kv` sync data, and separately define public catalog/health reads plus restricted
shop, product, order, and verification workflows. Review those rules alongside app changes; do not
use open test-mode rules in production.

## 3. Run locally

```bash
npm install
npm run dev
```

To build-check:

```bash
npm run build
npm test
```

## 4. Configure production hosting

For Vercel, deploy the repository as a Vite static site with `npm run build` and `dist` as the
output directory. With the embedded configuration, leave environment variables unset. If using
overrides, set the complete list above for the Production environment and trigger a new deployment.

## 5. First-run and sync checks

- Use the same Firebase project in local development and production.
- Confirm Email/Password authentication is enabled.
- Register a test account, add sample test data, refresh, and verify it remains.
- Sign in on a second browser/device with the same account and check that data hydrates.
- Check DevTools Console and Firebase Console > Firestore > Usage if sync fails.
- Do not test destructive reset/wipe actions with real business data.

## Important limitations and next step

The app currently uses localStorage as its business-data model and mirrors keys beginning with
`billpro_` to Firestore after a debounce. It is suitable for per-account backup/sync when all
updates go through the synced setters. Direct localStorage writes may not be synced unless they
also call `queuePush`.

For true multi-device collaboration among multiple staff under one shop, or for a customer-facing
marketplace that must read the shop's inventory, change the data model to shop-scoped Firestore
collections such as `shops/{shopId}/products/{productId}` and enforce owner/staff permissions with
trusted membership documents. Do not simply make user data public or relax the rules.
