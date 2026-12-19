"use client";

export const OFFLINE_QUEUE_DB_NAME = "veritag-offline-queue";
export const OFFLINE_QUEUE_STORE_NAME = "scans";
export const OFFLINE_SYNC_TAG = "veritag-scan-sync";
export const OFFLINE_QUEUE_EVENT = "veritag:offline-queue-changed";

export interface QueuedScan {
  id: string;
  url: string;
  queuedAt: number;
}

function notifyQueueChanged(): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(OFFLINE_QUEUE_EVENT));
  }
}

function openOfflineQueueDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not available in this environment."));
      return;
    }
    const request = indexedDB.open(OFFLINE_QUEUE_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(OFFLINE_QUEUE_STORE_NAME)) {
        db.createObjectStore(OFFLINE_QUEUE_STORE_NAME, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Failed to open IndexedDB."));
  });
}

async function registerBackgroundSync(): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.ready;
    const syncManager = (
      registration as ServiceWorkerRegistration & {
        sync?: { register: (tag: string) => Promise<void> };
      }
    ).sync;
    if (syncManager && typeof syncManager.register === "function") {
      await syncManager.register(OFFLINE_SYNC_TAG);
    }
  } catch {
    // Background Sync may be unsupported or denied; online event replay handles fallback.
  }
}

/**
 * Queues a scanned QR URL in IndexedDB for replay when connectivity returns,
 * and registers a Service Worker Background Sync task (`veritag-scan-sync`).
 */
export async function enqueueOfflineScan(url: string): Promise<QueuedScan | null> {
  const trimmed = url.trim();
  if (!trimmed || typeof indexedDB === "undefined") return null;

  const item: QueuedScan = {
    id:
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    url: trimmed,
    queuedAt: Date.now(),
  };

  const db = await openOfflineQueueDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OFFLINE_QUEUE_STORE_NAME, "readwrite");
      const store = tx.objectStore(OFFLINE_QUEUE_STORE_NAME);
      const req = store.put(item);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error("Failed to queue scan."));
    });
  } finally {
    db.close();
  }

  notifyQueueChanged();
  await registerBackgroundSync();
  return item;
}

/** Returns all queued offline scans from IndexedDB. */
export async function getQueuedScans(): Promise<QueuedScan[]> {
  if (typeof indexedDB === "undefined") return [];

  const db = await openOfflineQueueDb();
  try {
    return await new Promise<QueuedScan[]>((resolve, reject) => {
      const tx = db.transaction(OFFLINE_QUEUE_STORE_NAME, "readonly");
      const store = tx.objectStore(OFFLINE_QUEUE_STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => resolve((req.result as QueuedScan[]) ?? []);
      req.onerror = () => reject(req.error ?? new Error("Failed to read queued scans."));
    });
  } finally {
    db.close();
  }
}

/** Returns the number of queued offline scans. */
export async function getQueuedScanCount(): Promise<number> {
  if (typeof indexedDB === "undefined") return 0;

  const db = await openOfflineQueueDb();
  try {
    return await new Promise<number>((resolve, reject) => {
      const tx = db.transaction(OFFLINE_QUEUE_STORE_NAME, "readonly");
      const store = tx.objectStore(OFFLINE_QUEUE_STORE_NAME);
      const req = store.count();
      req.onsuccess = () => resolve(req.result ?? 0);
      req.onerror = () => reject(req.error ?? new Error("Failed to count queued scans."));
    });
  } finally {
    db.close();
  }
}

/** Removes a single queued scan by its ID. */
export async function removeQueuedScan(id: string): Promise<void> {
  if (typeof indexedDB === "undefined") return;

  const db = await openOfflineQueueDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OFFLINE_QUEUE_STORE_NAME, "readwrite");
      const store = tx.objectStore(OFFLINE_QUEUE_STORE_NAME);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error("Failed to remove queued scan."));
    });
  } finally {
    db.close();
  }

  notifyQueueChanged();
}

/** Clears all queued offline scans. */
export async function clearQueuedScans(): Promise<void> {
  if (typeof indexedDB === "undefined") return;

  const db = await openOfflineQueueDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OFFLINE_QUEUE_STORE_NAME, "readwrite");
      const store = tx.objectStore(OFFLINE_QUEUE_STORE_NAME);
      const req = store.clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error("Failed to clear queued scans."));
    });
  } finally {
    db.close();
  }

  notifyQueueChanged();
}

/**
 * Replays all queued offline scans using the provided fetch implementation.
 * Successfully replayed scans are removed from IndexedDB.
 */
export async function replayOfflineScans(
  fetcher: typeof fetch = globalThis.fetch,
): Promise<{ synced: number; failed: number }> {
  const items = await getQueuedScans();
  if (items.length === 0) {
    return { synced: 0, failed: 0 };
  }

  let synced = 0;
  let failed = 0;

  for (const item of items) {
    try {
      const res = await fetcher(item.url, { method: "GET" });
      if (res.ok) {
        await removeQueuedScan(item.id);
        synced += 1;
      } else {
        failed += 1;
      }
    } catch {
      failed += 1;
    }
  }

  return { synced, failed };
}
