"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  getQueuedScanCount,
  OFFLINE_QUEUE_EVENT,
  replayOfflineScans,
} from "@/lib/offline-queue";

/**
 * Displays a sticky banner when the browser is offline, shows any queued scans
 * awaiting Background Sync, and shows a brief "Back online — synced" toast on
 * reconnection. Registers the service worker on first mount.
 */
export function OfflineBanner() {
  const [offline, setOffline] = useState(false);
  const [queuedCount, setQueuedCount] = useState(0);
  const [justSynced, setJustSynced] = useState(false);
  const wasOfflineRef = useRef(false);
  const syncToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refreshQueueCount = useCallback(async () => {
    try {
      const count = await getQueuedScanCount();
      setQueuedCount(count);
    } catch {
      // Ignore IndexedDB read errors in restricted contexts
    }
  }, []);

  useEffect(() => {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker
        .register("/sw.js", { scope: "/" })
        .catch((err) => console.warn("SW registration failed:", err));
    }

    const initialOffline = !navigator.onLine;
    setOffline(initialOffline);
    wasOfflineRef.current = initialOffline;
    void refreshQueueCount();

    const handleOffline = () => {
      wasOfflineRef.current = true;
      setJustSynced(false);
      setOffline(true);
    };

    const handleOnline = () => {
      setOffline(false);
      void replayOfflineScans()
        .catch(() => ({ synced: 0, failed: 0 }))
        .finally(() => {
          void refreshQueueCount();
        });

      if (wasOfflineRef.current) {
        wasOfflineRef.current = false;
        setJustSynced(true);
        if (syncToastTimerRef.current) {
          clearTimeout(syncToastTimerRef.current);
        }
        syncToastTimerRef.current = setTimeout(() => {
          setJustSynced(false);
        }, 4000);
      }
    };

    const handleQueueChanged = () => {
      void refreshQueueCount();
    };

    const handleSwMessage = (event: MessageEvent) => {
      if (event.data?.type === "VERITAG_SYNC_COMPLETE") {
        void refreshQueueCount();
      }
    };

    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    window.addEventListener(OFFLINE_QUEUE_EVENT, handleQueueChanged);
    if ("serviceWorker" in navigator && typeof navigator.serviceWorker.addEventListener === "function") {
      navigator.serviceWorker.addEventListener("message", handleSwMessage);
    }

    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener(OFFLINE_QUEUE_EVENT, handleQueueChanged);
      if (
        "serviceWorker" in navigator &&
        typeof navigator.serviceWorker.removeEventListener === "function"
      ) {
        navigator.serviceWorker.removeEventListener("message", handleSwMessage);
      }
      if (syncToastTimerRef.current) {
        clearTimeout(syncToastTimerRef.current);
      }
    };
  }, [refreshQueueCount]);

  if (!offline && !justSynced) return null;

  if (!offline && justSynced) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="sticky top-[57px] z-20 w-full border-b border-emerald-300 bg-emerald-50 px-4 py-2.5 text-center text-sm font-medium text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/90 dark:text-emerald-200"
      >
        <span className="mr-1.5 inline-block h-2 w-2 rounded-full bg-emerald-500 align-middle" />
        Back online — synced
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="sticky top-[57px] z-20 w-full border-b border-amber-300 bg-amber-50 px-4 py-2.5 text-center text-sm font-medium text-amber-900 dark:border-amber-800 dark:bg-amber-950/90 dark:text-amber-200"
    >
      <span className="mr-1.5 inline-block h-2 w-2 rounded-full bg-amber-500 align-middle" />
      You are offline. Showing cached authenticity records.
      {queuedCount > 0 && (
        <span className="ml-2 inline-flex items-center rounded-full bg-amber-200/80 px-2 py-0.5 text-xs font-semibold text-amber-950 dark:bg-amber-900 dark:text-amber-100">
          {queuedCount} {queuedCount === 1 ? "scan" : "scans"} queued
        </span>
      )}
    </div>
  );
}
