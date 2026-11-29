import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const firestoreMocks = vi.hoisted(() => ({
  doc: vi.fn((...parts: unknown[]) => parts),
  getDocFromServer: vi.fn(),
}));

vi.mock("./firebase", () => ({ db: {}, isFirebaseConfigured: true }));
vi.mock("firebase/firestore", () => firestoreMocks);

beforeEach(() => {
  firestoreMocks.doc.mockClear();
  firestoreMocks.getDocFromServer.mockReset();
  vi.stubGlobal("navigator", { onLine: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function loadConnectivity() {
  vi.resetModules();
  return import("./firebaseConnectivity");
}

describe("Firebase connectivity probe", () => {
  it("uses a server-only read of the existing health-check path", async () => {
    firestoreMocks.getDocFromServer.mockResolvedValue({ exists: () => false });
    const { checkFirebaseReachability } = await loadConnectivity();

    await expect(checkFirebaseReachability()).resolves.toBe(true);
    expect(firestoreMocks.doc).toHaveBeenCalledWith({}, "test", "connectivity");
    expect(firestoreMocks.getDocFromServer).toHaveBeenCalledTimes(1);
  });

  it("distinguishes browser disconnection without making a Firebase request", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    const { assertFirebaseReachable, checkFirebaseReachability } = await loadConnectivity();

    await expect(checkFirebaseReachability()).resolves.toBe(false);
    await expect(assertFirebaseReachable()).rejects.toThrow(/Internet connectivity is unavailable/);
    expect(firestoreMocks.getDocFromServer).not.toHaveBeenCalled();
  });

  it("blocks a write if the browser goes offline during the server probe", async () => {
    firestoreMocks.getDocFromServer.mockImplementation(async () => {
      vi.stubGlobal("navigator", { onLine: false });
      return { exists: () => false };
    });
    const { assertFirebaseReachable } = await loadConnectivity();

    await expect(assertFirebaseReachable()).rejects.toThrow(/Internet connectivity is unavailable/);
    expect(firestoreMocks.getDocFromServer).toHaveBeenCalledTimes(1);
  });

  it("reports Firebase transport failures as cloud unavailable", async () => {
    firestoreMocks.getDocFromServer.mockRejectedValue({ code: "unavailable" });
    const { checkFirebaseReachability, verifyFirebaseConnection } = await loadConnectivity();

    await expect(checkFirebaseReachability()).resolves.toBe(false);
    await expect(verifyFirebaseConnection()).resolves.toMatchObject({
      status: "ERROR",
      errorCode: "unavailable",
      retryable: true,
    });
  });

  it("surfaces permission failures instead of reporting a successful connection", async () => {
    firestoreMocks.getDocFromServer.mockRejectedValue({ code: "firestore/permission-denied" });
    const { checkFirebaseReachability, verifyFirebaseConnection } = await loadConnectivity();

    await expect(checkFirebaseReachability()).resolves.toBe(false);
    await expect(verifyFirebaseConnection()).resolves.toMatchObject({
      status: "ERROR",
      errorCode: "firestore/permission-denied",
      retryable: false,
    });
  });

  it("explains Firestore service-level denials separately from document-rule denials", async () => {
    firestoreMocks.getDocFromServer.mockRejectedValue({
      code: "firestore/permission-denied",
      message: "PERMISSION_DENIED: Permission denied on the service",
    });
    const { verifyFirebaseConnection } = await loadConnectivity();

    await expect(verifyFirebaseConnection()).resolves.toMatchObject({
      status: "ERROR",
      message: expect.stringContaining("API/service level"),
      retryable: false,
    });
  });

  it("returns an explicit timeout instead of staying in a pending check", async () => {
    vi.useFakeTimers();
    firestoreMocks.getDocFromServer.mockImplementation(() => new Promise(() => {}));
    const { verifyFirebaseConnection } = await loadConnectivity();

    const check = verifyFirebaseConnection();
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(check).resolves.toMatchObject({
      status: "ERROR",
      errorCode: "firestore/timeout",
      retryable: true,
    });
  });
});
