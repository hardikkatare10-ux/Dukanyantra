import { initializeApp, getApps, type FirebaseApp } from "firebase/app";
import { getAuth, GoogleAuthProvider, signInWithPopup, type Auth } from "firebase/auth";
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  type Firestore,
} from "firebase/firestore";
import { getStorage, type FirebaseStorage } from "firebase/storage";
import appletConfigJson from "../../firebase-applet-config.json";

const appletConfig = appletConfigJson as Record<string, unknown>;

const env = import.meta.env as Record<string, string | undefined>;

const requiredConfigKeys = [
  ["VITE_FIREBASE_API_KEY", "apiKey"],
  ["VITE_FIREBASE_AUTH_DOMAIN", "authDomain"],
  ["VITE_FIREBASE_PROJECT_ID", "projectId"],
  ["VITE_FIREBASE_STORAGE_BUCKET", "storageBucket"],
  ["VITE_FIREBASE_MESSAGING_SENDER_ID", "messagingSenderId"],
  ["VITE_FIREBASE_APP_ID", "appId"],
] as const;
const hasEnvironmentConfig = requiredConfigKeys.some(([key]) => Boolean(env[key]?.trim()));
const configSource: Record<string, unknown> = hasEnvironmentConfig
  ? Object.fromEntries(requiredConfigKeys.map(([envKey, configKey]) => [configKey, env[envKey]]))
  : appletConfig;

function requiredConfigValue(key: (typeof requiredConfigKeys)[number][0], configKey: (typeof requiredConfigKeys)[number][1]): string {
  const value = configSource[configKey];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(
      `Firebase configuration is incomplete: ${key} is missing. ` +
      "Provide the complete Firebase web configuration through VITE_FIREBASE_* variables " +
      "or firebase-applet-config.json."
    );
  }
  return value.trim();
}

const firebaseConfig = {
  apiKey: requiredConfigValue("VITE_FIREBASE_API_KEY", "apiKey"),
  authDomain: requiredConfigValue("VITE_FIREBASE_AUTH_DOMAIN", "authDomain"),
  projectId: requiredConfigValue("VITE_FIREBASE_PROJECT_ID", "projectId"),
  storageBucket: requiredConfigValue("VITE_FIREBASE_STORAGE_BUCKET", "storageBucket"),
  messagingSenderId: requiredConfigValue("VITE_FIREBASE_MESSAGING_SENDER_ID", "messagingSenderId"),
  appId: requiredConfigValue("VITE_FIREBASE_APP_ID", "appId"),
  measurementId: env.VITE_FIREBASE_MEASUREMENT_ID?.trim() || (typeof configSource.measurementId === "string" ? configSource.measurementId : undefined),
};

// Named Firestore database (AI Studio provisions one instead of "(default)").
// Leave empty to use the default database.
const firestoreDatabaseId: string =
  env.VITE_FIREBASE_FIRESTORE_DATABASE_ID?.trim() ||
  (firebaseConfig.projectId === appletConfig.projectId && typeof appletConfig.firestoreDatabaseId === "string"
    ? appletConfig.firestoreDatabaseId
    : "");

export const isFirebaseConfigured = true;

const existingDefaultApp = getApps().find((candidate) => candidate.name === "[DEFAULT]");
if (
  existingDefaultApp &&
  (
    existingDefaultApp.options.apiKey !== firebaseConfig.apiKey ||
    existingDefaultApp.options.authDomain !== firebaseConfig.authDomain ||
    existingDefaultApp.options.projectId !== firebaseConfig.projectId ||
    existingDefaultApp.options.storageBucket !== firebaseConfig.storageBucket ||
    existingDefaultApp.options.messagingSenderId !== firebaseConfig.messagingSenderId ||
    existingDefaultApp.options.appId !== firebaseConfig.appId
  )
) {
  throw new Error(
    "The already-initialized Firebase app does not match the configured project. " +
    "Check for duplicate Firebase initialization or conflicting VITE_FIREBASE_* values."
  );
}

export const app: FirebaseApp = existingDefaultApp ?? initializeApp(firebaseConfig);
export const auth: Auth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();

let dbInstance: Firestore;
try {
  const settings = {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    // Firestore rejects documents containing `undefined` (e.g. a blank GSTIN / shopId).
    // Without this, shop + profile writes failed silently.
    ignoreUndefinedProperties: true,
  };
  dbInstance = firestoreDatabaseId
    ? initializeFirestore(app, settings, firestoreDatabaseId)
    : initializeFirestore(app, settings);
} catch (error) {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : "";
  if (!code.endsWith("failed-precondition")) {
    throw error;
  }
  console.warn(
    "Firestore was already initialized; reusing the existing instance. " +
    "Check for duplicate Firebase initialization if this occurs outside hot reload."
  );
  dbInstance = firestoreDatabaseId ? getFirestore(app, firestoreDatabaseId) : getFirestore(app);
}

export const db: Firestore = dbInstance;

let storageInstance: FirebaseStorage | null = null;
try {
  storageInstance = getStorage(app);
} catch (e) {
  console.warn("Firebase Storage initialization skipped or unavailable:", e);
}

export const storage = storageInstance;

export async function signInWithGoogle() {
  if (!auth) throw new Error("Firebase Auth is not initialized");
  const result = await signInWithPopup(auth, googleAuthProvider);
  return result.user;
}
