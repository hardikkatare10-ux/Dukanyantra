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

The `kv` path is private per-user app backup. NearBasket and Dukan Yantra also share normalized
marketplace collections in this same project and named database:

- `shops/{shopId}` — canonical shop and owner identity
- `products/{productId}` — shop-owned catalogue and inventory
- `orders/{orderId}` — customer order, assigned `shopId`/`selectedShopId`, `shopkeeperId`,
  price snapshots, status history, and delivery data
- `shops/{shopId}/marketplaceCustomers/{customerId}` — shop-scoped customer metrics

The shop ID is the routing key. Orders are not broadcast to every shop.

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

## 3. Deploy the marketplace order function

NearBasket submits orders through the authenticated `placeMarketplaceOrder` Cloud Function in
`functions/src/index.ts` (Node.js 22). It runs a Firestore transaction against the existing named
database, validates the signed-in customer, selected verified shop and assigned approved shopkeeper,
checks that every product belongs to that shop, calculates current prices/tax/delivery, and deducts
stock atomically. Listed product prices already include GST; the server records the included tax
portion without adding it to the customer's total a second time. The request key makes retries
idempotent. Direct client order creation is denied by the Firestore rules.

Deploy the function and rules to the existing project (Cloud Functions deployment requires the
project's Functions APIs and billing enabled):

```bash
npm --prefix functions install
npm --prefix functions run build
npx firebase-tools deploy --only functions:placeMarketplaceOrder,firestore:rules --project gen-lang-client-0191488879
```

The function uses the deployed Firebase runtime identity; no service-account key or additional
Vercel secret is needed. It is pinned to the existing named database ID in the function source.
Keep that ID aligned with `firebase.json` and `firebase-applet-config.json`.

Shop acceptance/rejection, fulfillment transitions, and customer cancellation are real-time
Firestore updates protected by the rules. Cancellation/rejection restores reserved inventory once.
The dashboard and customer order views use Firestore listeners for in-app updates; Firebase Cloud
Messaging push notifications are not configured and are not claimed here.

To run the disposable five-shop callable and rules checks locally in PowerShell, with JDK 21+
installed for the emulators:

```powershell
$env:RUN_FIREBASE_EMULATOR_INTEGRATION = "true"
npx firebase-tools emulators:exec --only auth,firestore,functions --project demo-order-test "npm test"
Remove-Item Env:RUN_FIREBASE_EMULATOR_INTEGRATION
```

The emulator test creates test-only accounts, shops A–D and XYZ, and disposable products. It checks
that XYZ receives exactly one order, other shops receive none, an idempotent retry reserves stock
only once, a mismatched shop product is rejected, and unrelated shopkeepers cannot read or accept
the order.

## 4. Repair the current production API-key denial

The production URL `https://dukanyantra.vercel.app/` was checked from its own browser origin. A
read-only Firestore health request returned HTTP 403 `PERMISSION_DENIED: Permission denied on the
service` for `firestore.googleapis.com`. This is a Google API/service access denial, not a Firestore
document-rule denial. The app is therefore correctly not treating the cloud as connected.

In Google Cloud Console > APIs & Services:

1. Confirm **Cloud Firestore API** is enabled for project `gen-lang-client-0191488879`.
2. Open the API key used in `firebase-applet-config.json`. Its application restrictions must allow
   `https://dukanyantra.vercel.app/*`; include any other real production domains if they are used.
3. If API restrictions are enabled, include Cloud Firestore API (`firestore.googleapis.com`) and
   Firebase Authentication APIs (`identitytoolkit.googleapis.com` and
   `securetoken.googleapis.com`) used by the app. Do not remove restrictions broadly.
4. Retest the health check from the deployed site origin after the key/API change. A Firestore
   rules issue should be investigated separately and must not be fixed by opening business data.

The production browser also reported Google Maps `NoApiKeys`/`InvalidKey` warnings. Configure a
valid `VITE_GOOGLE_MAPS_API_KEY` in Vercel, restricted to the deployed referrer and required Maps
APIs, if Maps geocoding/autocomplete is needed. This is separate from Firestore connectivity.

## 5. Run locally

```bash
npm install
npm run dev
```

To build-check:

```bash
npm run build
npm test
```

## 6. Configure production hosting

For Vercel, deploy the repository as a Vite static site with `npm run build` and `dist` as the
output directory. With the embedded configuration, leave environment variables unset. If using
overrides, set the complete list above for the Production environment and trigger a new deployment.

## 7. First-run and sync checks

- Use the same Firebase project in local development and production.
- Confirm Email/Password authentication is enabled.
- Register a test account, add sample test data, refresh, and verify it remains.
- Sign in on a second browser/device with the same account and check that data hydrates.
- Check DevTools Console and Firebase Console > Firestore > Usage if sync fails.
- Do not test destructive reset/wipe actions with real business data.

## Remaining verification limits

The deployed production-origin health request is currently blocked before Firestore rules are
evaluated. Authenticated production reads/writes and a five-shop production order test require the
API-key/service restriction to be corrected and disposable test accounts to be available. Do not
test against real customer orders or stock.
