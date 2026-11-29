import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { assertFirebaseReachable, verifyFirebaseConnection } from "../lib/firebaseConnectivity";
import { isCloudSyncActive, retryPendingWrites } from "../lib/cloudSync";

export type ConnectivityStatus = "CONNECTED" | "OFFLINE" | "RECONNECTING" | "ERROR";

interface ConnectivityContextValue {
  status: ConnectivityStatus;
  error: string | null;
  checkConnectivity: () => Promise<boolean>;
  assertCloudSyncAvailable: () => Promise<void>;
}

const ConnectivityContext = createContext<ConnectivityContextValue | undefined>(undefined);

export function ConnectivityProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<ConnectivityStatus>(
    typeof navigator !== "undefined" && !navigator.onLine ? "OFFLINE" : "RECONNECTING"
  );
  const [error, setError] = useState<string | null>(null);
  const statusRef = useRef(status);
  const syncErrorRef = useRef<string | null>(null);
  const activeCheckRef = useRef<Promise<boolean> | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const retryAttemptRef = useRef(0);
  const autoRetryEnabledRef = useRef(false);

  const updateStatus = useCallback((nextStatus: ConnectivityStatus, nextError: string | null = null) => {
    statusRef.current = nextStatus;
    setStatus(nextStatus);
    setError(nextError);
  }, []);

  const checkConnectivity = useCallback(async (force = false, showReconnecting = false): Promise<boolean> => {
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
      updateStatus("OFFLINE");
      return false;
    }
    if (activeCheckRef.current) return activeCheckRef.current;
    if (showReconnecting || statusRef.current !== "CONNECTED") updateStatus("RECONNECTING");

    const activeCheck = (async () => {
      const result = await verifyFirebaseConnection(force);
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        updateStatus("OFFLINE");
        return false;
      }

      if (result.status === "CONNECTED") {
        retryAttemptRef.current = 0;
        autoRetryEnabledRef.current = false;
        if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
        updateStatus(syncErrorRef.current ? "ERROR" : "CONNECTED", syncErrorRef.current);
        return true;
      }

      updateStatus(result.status === "OFFLINE" ? "OFFLINE" : "ERROR", result.message || "Firebase connection could not be verified.");
      if (result.retryable && retryAttemptRef.current < 8) {
        autoRetryEnabledRef.current = true;
        const delay = Math.min(1_000 * (2 ** retryAttemptRef.current), 60_000);
        retryAttemptRef.current += 1;
        if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = window.setTimeout(() => {
          retryTimerRef.current = null;
          void checkConnectivity(true, true);
        }, delay);
      } else {
        autoRetryEnabledRef.current = false;
      }
      return false;
    })();

    activeCheckRef.current = activeCheck;
    try {
      return await activeCheck;
    } finally {
      if (activeCheckRef.current === activeCheck) activeCheckRef.current = null;
    }
  }, [updateStatus]);

  const assertCloudSyncAvailable = useCallback(async () => {
    try {
      await assertFirebaseReachable();
      updateStatus(syncErrorRef.current ? "ERROR" : "CONNECTED", syncErrorRef.current);
    } catch (caught) {
      const isOffline = typeof navigator !== "undefined" && !navigator.onLine;
      updateStatus(isOffline ? "OFFLINE" : "ERROR", caught instanceof Error ? caught.message : String(caught));
      throw caught;
    }

    if (!isCloudSyncActive()) {
      const message = "Dukan Yantra cloud sync is not active. Sign in again before saving this change.";
      updateStatus("ERROR", message);
      throw new Error(message);
    }
  }, [updateStatus]);

  useEffect(() => {
    const handleOffline = () => {
      autoRetryEnabledRef.current = false;
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
      updateStatus("OFFLINE");
    };
    const handleOnline = () => {
      retryAttemptRef.current = 0;
      autoRetryEnabledRef.current = true;
      void checkConnectivity(true, true);
      void retryPendingWrites();
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        retryAttemptRef.current = 0;
        autoRetryEnabledRef.current = true;
        void checkConnectivity(true, true);
        void retryPendingWrites();
      }
    };
    const handleSyncError = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: string }>).detail;
      syncErrorRef.current = detail?.message || "A cloud data write failed; the local value remains queued.";
      updateStatus("ERROR", syncErrorRef.current);
    };
    const handleSyncSuccess = () => {
      syncErrorRef.current = null;
      updateStatus("CONNECTED");
    };

    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    window.addEventListener("cloud-sync-error", handleSyncError);
    window.addEventListener("cloud-sync-success", handleSyncSuccess);
    document.addEventListener("visibilitychange", handleVisibility);
    void checkConnectivity(true, true);
    const interval = window.setInterval(() => {
      if (statusRef.current === "CONNECTED" || autoRetryEnabledRef.current) {
        void checkConnectivity(true);
      }
    }, 30_000);

    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("cloud-sync-error", handleSyncError);
      window.removeEventListener("cloud-sync-success", handleSyncSuccess);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.clearInterval(interval);
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
    };
  }, [checkConnectivity, updateStatus]);

  return (
    <ConnectivityContext.Provider value={{
      status,
      error,
      checkConnectivity: () => checkConnectivity(true, true),
      assertCloudSyncAvailable,
    }}>
      {children}
    </ConnectivityContext.Provider>
  );
}

export function useConnectivity(): ConnectivityContextValue {
  const context = useContext(ConnectivityContext);
  if (!context) throw new Error("useConnectivity must be used within a ConnectivityProvider.");
  return context;
}

export function ConnectivityBanner() {
  const { status, error, checkConnectivity } = useConnectivity();
  if (status === "CONNECTED") return null;

  const content = {
    OFFLINE: {
      title: "OFFLINE",
      message: "Internet access is unavailable. Locally supported work remains available; cloud changes will sync when reconnected.",
      classes: "border-rose-300 bg-rose-700 text-white",
    },
    RECONNECTING: {
      title: "RECONNECTING",
      message: "Checking Firestore with a server-backed read.",
      classes: "border-amber-300 bg-amber-100 text-amber-950",
    },
    ERROR: {
      title: "CLOUD ERROR",
      message: error || "Firebase could not verify the cloud connection.",
      classes: "border-amber-300 bg-amber-100 text-amber-950",
    },
    CONNECTED: {
      title: "CONNECTED",
      message: "",
      classes: "",
    },
  }[status];

  return (
    <div role="status" aria-live="polite" className={`sticky top-0 z-[70] border-b px-4 py-2.5 text-sm ${content.classes}`}>
      <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-2 gap-y-1">
        <strong className="font-bold tracking-wide">{content.title}</strong>
        <span>{content.message}</span>
        {status === "ERROR" && (
          <button type="button" className="font-semibold underline" onClick={() => void checkConnectivity()}>
            Retry
          </button>
        )}
      </div>
    </div>
  );
}
