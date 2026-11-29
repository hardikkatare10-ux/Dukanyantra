/**
 * Cloud sync for Dukan Yantra.
 *
 * localStorage holds app state while the app runs. Synced `billpro_*` keys are mirrored to
 * Firestore under users/{uid}/kv/{key}; invoice submissions use a server transaction before local save.
 *  - On sign-in:  hydrateFromCloud() pulls remote data into localStorage BEFORE the app mounts.
 *  - On change:   queuePush() writes the key to Firestore (debounced).
 *
 * Firestore documents are limited to 1 MiB, so large values (e.g. thousands of invoices) are split
 * into chunks:  {key}  holds part 0 and metadata,  {key}~1, {key}~2 ... hold the remaining parts.
 */
import {
  collection,
  doc,
  getDocs,
  runTransaction,
  deleteDoc,
  waitForPendingWrites,
} from "firebase/firestore";
import { db } from "./firebase";

const SYNC_PREFIX = "billpro_";
const META_KEY = "bp_sync_meta"; // { [key]: lastModifiedMs } — deliberately NOT prefixed, never synced
const PENDING_KEY_PREFIX = "bp_sync_pending_";
const CHUNK_SIZE = 240_000; // characters; keeps every document safely under 1 MiB
const DEBOUNCE_MS = 800;

let activeUid: string | null = null;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
interface PendingWrite {
  value: string | null;
  timestamp: number;
}
const pending = new Map<string, PendingWrite>();
const inFlightWrites = new Map<string, Promise<void>>();
const retryCounts = new Map<string, number>();
const blockedWrites = new Set<string>();
const knownChunkCounts = new Map<string, number>();

const encodeKey = (k: string) => k.replace(/[/~]/g, "_");
const isSyncKey = (k: string) => k.startsWith(SYNC_PREFIX);

function getErrorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : "";
}

function isRetryableWriteError(error: unknown): boolean {
  const code = getErrorCode(error);
  return ["unavailable", "deadline-exceeded", "internal", "unknown", "aborted", "cancelled"]
    .some((knownCode) => code.endsWith(knownCode));
}

function reportSyncError(key: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error("[cloudSync] cloud write failed; local value remains queued:", key, error);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("cloud-sync-error", { detail: { message, key } }));
  }
}

function reportSyncSuccess() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("cloud-sync-success"));
  }
}

function handlePendingWriteError(uid: string, key: string, error: unknown) {
  reportSyncError(key, error);
  if (isRetryableWriteError(error)) {
    schedulePendingRetry(uid, key);
  } else {
    blockedWrites.add(key);
  }
}

function readMeta(): Record<string, number> {
  try { return JSON.parse(localStorage.getItem(META_KEY) || "{}"); } catch { return {}; }
}
function writeMeta(meta: Record<string, number>) {
  try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch { /* noop */ }
}
function touchMeta(key: string, t: number) {
  const meta = readMeta();
  meta[key] = t;
  writeMeta(meta);
}

function nextTimestamp(key: string): number {
  return Math.max(Date.now(), (readMeta()[key] ?? 0) + 1);
}

function pendingStorageKey(uid: string): string {
  return `${PENDING_KEY_PREFIX}${uid}`;
}

function readPending(uid: string): Record<string, PendingWrite> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(pendingStorageKey(uid)) || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, PendingWrite>;
  } catch {
    return {};
  }
}

function persistPending(uid: string) {
  const entries = Object.fromEntries(pending);
  try {
    localStorage.setItem(pendingStorageKey(uid), JSON.stringify(entries));
  } catch (error) {
    console.error("[cloudSync] could not persist pending cloud writes:", error);
  }
}

const kvCol = (uid: string) => collection(db!, "users", uid, "kv");

async function writeKeyTransaction(uid: string, key: string, serialized: string | null, t: number): Promise<boolean> {
  if (!db) throw new Error("Cloud sync is not configured.");
  const id = encodeKey(key);
  const mainRef = doc(kvCol(uid), id);
  const parts: string[] = [];
  if (serialized !== null) {
    for (let i = 0; i < serialized.length; i += CHUNK_SIZE) parts.push(serialized.slice(i, i + CHUNK_SIZE));
    if (parts.length === 0) parts.push("");
  }

  const committed = await runTransaction(db, async (transaction) => {
    const current = await transaction.get(mainRef);
    const currentData = current.exists() ? current.data() : {};
    if (Number(currentData.t ?? 0) > t) return false;

    const previousCount = Math.max(
      knownChunkCounts.get(key) ?? 1,
      Number(currentData.n ?? 1)
    );
    if (serialized === null) {
      transaction.set(mainRef, { key, t, n: 0, deleted: true });
      for (let i = 1; i < previousCount; i++) {
        transaction.delete(doc(kvCol(uid), `${id}~${i}`));
      }
    } else {
      transaction.set(mainRef, { key, t, n: parts.length, p: parts[0] });
      for (let i = 1; i < parts.length; i++) {
        transaction.set(doc(kvCol(uid), `${id}~${i}`), { p: parts[i] });
      }
      for (let i = parts.length; i < previousCount; i++) {
        transaction.delete(doc(kvCol(uid), `${id}~${i}`));
      }
    }
    return true;
  });

  if (committed && serialized === null) knownChunkCounts.delete(key);
  else if (committed) knownChunkCounts.set(key, parts.length);
  return committed;
}

async function pushKey(uid: string, key: string, entry: PendingWrite): Promise<boolean> {
  return writeKeyTransaction(uid, key, entry.value, entry.timestamp);
}

function schedulePendingRetry(uid: string, key: string) {
  if (activeUid !== uid || timers.has(key) || !pending.has(key)) return;
  const attempt = retryCounts.get(key) ?? 0;
  const delay = Math.min(1_000 * (2 ** attempt), 60_000);
  retryCounts.set(key, attempt + 1);
  timers.set(key, setTimeout(() => {
    timers.delete(key);
    void pushPendingKey(uid, key).catch((error) => {
      handlePendingWriteError(uid, key, error);
    });
  }, delay));
}

async function pushPendingKey(uid: string, key: string): Promise<void> {
  if (activeUid !== uid) return;
  const existing = inFlightWrites.get(key);
  if (existing) {
    await existing.catch(() => undefined);
    if (activeUid !== uid) return;
  }
  const entry = pending.get(key);
  if (!entry) return;

  const operation = pushKey(uid, key, entry).then((committed) => {
    if (pending.get(key) !== entry) return;
    if (!committed) {
      reportSyncError(key, new Error(`The cloud already has a newer value for ${key}; the stale local write was skipped.`));
    } else {
      reportSyncSuccess();
    }
    pending.delete(key);
    retryCounts.delete(key);
    persistPending(uid);
  }).finally(() => {
    if (inFlightWrites.get(key) === operation) inFlightWrites.delete(key);
  });
  inFlightWrites.set(key, operation);
  await operation;

  if (pending.has(key)) await pushPendingKey(uid, key);
}

/** Call whenever a synced key changes. Safe to call when sync is off (does nothing). */
export function queuePush(key: string, value: unknown | undefined) {
  if (!activeUid || !db || !isSyncKey(key)) return;
  const serialized = value === undefined ? null : JSON.stringify(value);
  const timestamp = nextTimestamp(key);
  const entry = { value: serialized, timestamp };
  touchMeta(key, timestamp);
  pending.set(key, entry);
  retryCounts.delete(key);
  blockedWrites.delete(key);
  persistPending(activeUid);
  const existing = timers.get(key);
  if (existing) clearTimeout(existing);
  const uid = activeUid;
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      void pushPendingKey(uid, key).catch((error) => {
        handlePendingWriteError(uid, key, error);
      });
    }, DEBOUNCE_MS)
  );
}

/** Commit a cloud value with a server transaction that fails rather than queuing offline. */
export async function pushCloudValueNow(key: string, value: unknown | undefined): Promise<void> {
  if (!activeUid || !db || !isSyncKey(key)) {
    throw new Error("Cloud sync is not active. Sign in before saving this change.");
  }
  const timer = timers.get(key);
  if (timer) clearTimeout(timer);
  timers.delete(key);

  const timestamp = nextTimestamp(key);
  let committed: boolean;
  try {
    committed = await writeKeyTransaction(
      activeUid,
      key,
      value === undefined ? null : JSON.stringify(value),
      timestamp
    );
  } catch (error) {
    if (pending.has(key)) handlePendingWriteError(activeUid, key, error);
    else reportSyncError(key, error);
    throw error;
  }
  if (!committed) {
    const error = new Error("The cloud already has a newer value for this data. Refresh and resolve the conflict before retrying.");
    reportSyncError(key, error);
    throw error;
  }
  const queued = pending.get(key);
  if (!queued || queued.timestamp <= timestamp) {
    pending.delete(key);
    retryCounts.delete(key);
    blockedWrites.delete(key);
    persistPending(activeUid);
  } else {
    schedulePendingRetry(activeUid, key);
  }
  touchMeta(key, timestamp);
  reportSyncSuccess();
}

/** Push anything still waiting on a debounce timer right now. */
async function flushDebounced() {
  const uid = activeUid;
  if (!uid) return;
  for (const [key, timer] of timers) {
    clearTimeout(timer);
    timers.delete(key);
  }
  await Promise.all([...pending.keys()]
    .filter((key) => !blockedWrites.has(key))
    .map((key) => pushPendingKey(uid, key)));
}

/**
 * Make sure everything has reached the server. Returns false if it could not finish in time
 * (usually: no internet) so the caller can warn before wiping local data.
 */
export async function flushPending(timeoutMs = 6000): Promise<boolean> {
  if (!db) return false;
  if (!activeUid) return pending.size === 0;
  for (const [key, entry] of Object.entries(readPending(activeUid))) {
    if (!pending.has(key)) pending.set(key, entry);
  }
  if (pending.size === 0) return true;
  if ([...pending.keys()].some((key) => blockedWrites.has(key))) return false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => { await flushDebounced(); await waitForPendingWrites(db!); })(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function retryPendingWrites(): Promise<void> {
  const uid = activeUid;
  if (!db || !uid) return;
  for (const [key, entry] of Object.entries(readPending(uid))) {
    if (!pending.has(key)) pending.set(key, entry);
  }
  await Promise.all([...pending.keys()].map(async (key) => {
    if (blockedWrites.has(key)) return;
    const timer = timers.get(key);
    if (timer) clearTimeout(timer);
    timers.delete(key);
    try {
      await pushPendingKey(uid, key);
    } catch (error) {
      handlePendingWriteError(uid, key, error);
    }
  }));
}

/** Pull the user's cloud data into localStorage, merge by last-modified time, upload local-only data. */
export async function hydrateFromCloud(uid: string): Promise<void> {
  if (!db) return;
  activeUid = uid;
  blockedWrites.clear();
  for (const [key, entry] of Object.entries(readPending(uid))) {
    pending.set(key, entry);
  }

  const snap = await getDocs(kvCol(uid));
  const mains = new Map<string, { key: string; t: number; n: number; p: string; deleted?: boolean }>();
  const extras = new Map<string, Map<number, string>>();

  snap.forEach((d) => {
    const data = d.data() as any;
    const m = d.id.match(/^(.*)~(\d+)$/);
    if (m) {
      const base = m[1];
      if (!extras.has(base)) extras.set(base, new Map());
      extras.get(base)!.set(Number(m[2]), data.p ?? "");
    } else {
      mains.set(d.id, {
        key: data.key,
        t: data.t ?? 0,
        n: data.n ?? 1,
        p: data.p ?? "",
        deleted: data.deleted === true,
      });
    }
  });

  const meta = readMeta();
  const remoteKeys = new Set<string>();

  for (const [id, main] of mains) {
    const key = main.key;
    if (!key || !isSyncKey(key)) continue;
    remoteKeys.add(key);
    knownChunkCounts.set(key, main.n);
    if (pending.has(key)) continue;
    if (main.deleted) {
      if ((meta[key] ?? 0) < main.t) {
        try {
          localStorage.removeItem(key);
          meta[key] = main.t;
        } catch { /* storage blocked */ }
      }
      continue;
    }

    let text = main.p;
    let complete = true;
    for (let i = 1; i < main.n; i++) {
      const part = extras.get(id)?.get(i);
      if (part === undefined) { complete = false; break; }
      text += part;
    }
    if (!complete) continue; // never apply a half-downloaded value

    const localRaw = localStorage.getItem(key);
    const localT = meta[key] ?? 0;
    if (localRaw === null || main.t > localT) {
      if (localRaw !== null && localRaw !== text && meta[key] === undefined) {
        // Pre-Firebase local data that differs from the cloud copy: keep it, don't destroy it.
        try { localStorage.setItem(`bp_preSync_${key}`, localRaw); } catch { /* noop */ }
      }
      try { localStorage.setItem(key, text); meta[key] = main.t; } catch { /* quota */ }
    }
  }

  // Local data the cloud doesn't have (first sign-in on a device that already had data).
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    // Local invoices require an explicit online save; never replay an unsynced invoice on sign-in.
    if (!key || !isSyncKey(key) || key.endsWith("_invoices")) continue;
    const raw = localStorage.getItem(key);
    if (raw === null) continue;
    const remoteMissing = !remoteKeys.has(key);
    const localNewer = (meta[key] ?? 0) > (mains.get(encodeKey(key))?.t ?? 0);
    if (remoteMissing || localNewer) {
      const t = meta[key] ?? Date.now();
      meta[key] = t;
      pending.set(key, { value: raw, timestamp: t });
    }
  }
  writeMeta(meta);
  persistPending(uid);
  await Promise.all([...pending.keys()].map(async (key) => {
    const timer = timers.get(key);
    if (timer) clearTimeout(timer);
    timers.delete(key);
    try {
      await pushPendingKey(uid, key);
    } catch (error) {
      handlePendingWriteError(uid, key, error);
    }
  }));
}

/** Remove this device's copy of the business data (used on sign-out; data stays safe in the cloud). */
export function clearLocalBusinessData() {
  const toRemove: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && (isSyncKey(k) || k.startsWith("bp_") || k === "billpilot_local_account")) toRemove.push(k);
  }
  toRemove.forEach((k) => localStorage.removeItem(k));
}

export function stopSync() {
  timers.forEach((t) => clearTimeout(t));
  timers.clear();
  pending.clear();
  retryCounts.clear();
  blockedWrites.clear();
  inFlightWrites.clear();
  knownChunkCounts.clear();
  activeUid = null;
}

/** Delete ALL of this user's cloud business data (used by "reset all data"). */
export async function wipeCloudData(): Promise<void> {
  if (!db || !activeUid) return;
  const uid = activeUid;
  stopSync();
  const snap = await getDocs(kvCol(uid));
  const ops: Promise<void>[] = [];
  snap.forEach((d) => ops.push(deleteDoc(d.ref)));
  await Promise.all(ops);
  activeUid = null;
}

export const isCloudSyncActive = () => activeUid !== null;
