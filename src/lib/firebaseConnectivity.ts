import { doc, getDocFromServer } from "firebase/firestore";
import { db, isFirebaseConfigured } from "./firebase";

const CHECK_CACHE_MS = 5_000;
const CHECK_TIMEOUT_MS = 8_000;

export type FirebaseConnectionStatus = "CONNECTED" | "OFFLINE" | "ERROR";

export interface FirebaseConnectionResult {
  status: FirebaseConnectionStatus;
  message?: string;
  errorCode?: string;
  retryable?: boolean;
}

let lastCheckAt = 0;
let lastCheckResult: FirebaseConnectionResult | null = null;
let activeCheck: Promise<FirebaseConnectionResult> | null = null;

function getErrorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : "firestore/unknown";
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String(error.message);
  }
  return String(error);
}

function getActionableErrorMessage(code: string, error: unknown): string {
  const message = getErrorMessage(error);
  if (code.endsWith("permission-denied") && /permission denied on the service/i.test(message)) {
    return "Google is blocking Firestore at the API/service level. Enable the Cloud Firestore API " +
      "and allow firestore.googleapis.com for this Firebase API key and the deployed site's HTTP referrer.";
  }
  if (code.endsWith("permission-denied")) {
    return "Firestore denied the server check. Verify deployed Firestore rules allow the public " +
      "test/connectivity read; do not broaden access to business data.";
  }
  return `Firestore server check failed (${code}): ${message}`;
}

function isRetryableError(code: string): boolean {
  return [
    "unavailable",
    "deadline-exceeded",
    "internal",
    "unknown",
    "cancelled",
  ].some((knownCode) => code.endsWith(knownCode));
}

export async function verifyFirebaseConnection(force = false): Promise<FirebaseConnectionResult> {
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return { status: "OFFLINE", message: "This browser reports that it has no network connection." };
  }
  if (!isFirebaseConfigured || !db) {
    return {
      status: "ERROR",
      errorCode: "firebase/configuration",
      message: "Firebase is not configured. Check the Firebase web configuration used by this build.",
    };
  }
  if (activeCheck) return activeCheck;
  if (!force && lastCheckResult && Date.now() - lastCheckAt < CHECK_CACHE_MS) {
    return lastCheckResult;
  }

  const check = (async (): Promise<FirebaseConnectionResult> => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const request = getDocFromServer(doc(db, "test", "connectivity"));
      const result = await Promise.race([
        request.then((): FirebaseConnectionResult => ({ status: "CONNECTED" })),
        new Promise<FirebaseConnectionResult>((resolve) => {
          timeout = setTimeout(() => resolve({
            status: "ERROR",
            errorCode: "firestore/timeout",
            message: `Firestore did not answer the server check within ${CHECK_TIMEOUT_MS / 1000} seconds.`,
            retryable: true,
          }), CHECK_TIMEOUT_MS);
        }),
      ]);
      lastCheckResult = result;
      return result;
    } catch (error) {
      const errorCode = getErrorCode(error);
      const result: FirebaseConnectionResult = {
        status: "ERROR",
        errorCode,
        message: getActionableErrorMessage(errorCode, error),
        retryable: isRetryableError(errorCode),
      };
      lastCheckResult = result;
      return result;
    } finally {
      if (timeout) clearTimeout(timeout);
      lastCheckAt = Date.now();
    }
  })();
  activeCheck = check;
  try {
    return await check;
  } finally {
    if (activeCheck === check) activeCheck = null;
  }
}

export async function checkFirebaseReachability(force = false): Promise<boolean> {
  return (await verifyFirebaseConnection(force)).status === "CONNECTED";
}

export async function assertFirebaseReachable(): Promise<void> {
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    throw new Error("Internet connectivity is unavailable. Reconnect before saving cloud-dependent changes.");
  }
  const result = await verifyFirebaseConnection();
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    throw new Error("Internet connectivity is unavailable. Reconnect before saving cloud-dependent changes.");
  }
  if (result.status !== "CONNECTED") {
    throw new Error(result.message || "Firebase cloud services are unavailable.");
  }
}
