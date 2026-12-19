// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OfflineBanner } from "../components/OfflineBanner.js";
import {
  detectZoomCapability,
  parseQrRoute,
  QrScanner,
} from "../components/QrScanner.js";
import {
  clearQueuedScans,
  enqueueOfflineScan,
  getQueuedScanCount,
  getQueuedScans,
  OFFLINE_QUEUE_DB_NAME,
  OFFLINE_QUEUE_STORE_NAME,
  OFFLINE_SYNC_TAG,
  replayOfflineScans,
} from "../lib/offline-queue.js";

const pushMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: pushMock,
  }),
}));

/** Creates an in-memory IndexedDB mock for jsdom unit tests. */
function installInMemoryIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>();

  function getStoreMap(name: string) {
    let map = stores.get(name);
    if (!map) {
      map = new Map();
      stores.set(name, map);
    }
    return map;
  }

  function makeRequest<T>(executor: () => T) {
    const req: {
      result?: T;
      error?: Error | null;
      onsuccess: ((ev: Event) => void) | null;
      onerror: ((ev: Event) => void) | null;
    } = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.(new Event("success"));
      } catch (err) {
        req.error = err instanceof Error ? err : new Error(String(err));
        req.onerror?.(new Event("error"));
      }
    });
    return req;
  }

  const fakeIndexedDb = {
    open: vi.fn((dbName: string) => {
      const openReq: {
        result?: unknown;
        error?: Error | null;
        onupgradeneeded: ((ev: Event) => void) | null;
        onsuccess: ((ev: Event) => void) | null;
        onerror: ((ev: Event) => void) | null;
      } = {
        result: undefined,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };

      const db = {
        objectStoreNames: {
          contains: (storeName: string) => stores.has(`${dbName}:${storeName}`),
        },
        createObjectStore: (storeName: string) => {
          getStoreMap(`${dbName}:${storeName}`);
          return {};
        },
        transaction: (storeName: string) => {
          const map = getStoreMap(`${dbName}:${storeName}`);
          return {
            objectStore: () => ({
              put: (item: { id: string }) =>
                makeRequest(() => {
                  map.set(item.id, item);
                  return item.id;
                }),
              getAll: () => makeRequest(() => Array.from(map.values())),
              count: () => makeRequest(() => map.size),
              delete: (id: string) =>
                makeRequest(() => {
                  map.delete(id);
                }),
              clear: () =>
                makeRequest(() => {
                  map.clear();
                }),
            }),
          };
        },
        close: vi.fn(),
      };

      queueMicrotask(() => {
        openReq.result = db;
        openReq.onupgradeneeded?.(new Event("upgradeneeded"));
        openReq.onsuccess?.(new Event("success"));
      });

      return openReq;
    }),
  };

  vi.stubGlobal("indexedDB", fakeIndexedDb);
  return { stores };
}

describe("#320 Offline scan queue & Service Worker routing", () => {
  beforeEach(() => {
    installInMemoryIndexedDb();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("queues scans in IndexedDB, registers veritag-scan-sync, and replays them", async () => {
    const syncRegisterMock = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", {
      onLine: false,
      serviceWorker: {
        ready: Promise.resolve({
          sync: { register: syncRegisterMock },
        }),
      },
    });

    const item = await enqueueOfflineScan("/v/brand1/batch1/serial1");
    expect(item?.url).toBe("/v/brand1/batch1/serial1");
    expect(syncRegisterMock).toHaveBeenCalledWith(OFFLINE_SYNC_TAG);
    expect(await getQueuedScanCount()).toBe(1);
    expect((await getQueuedScans())[0]?.url).toBe("/v/brand1/batch1/serial1");

    const fetcher = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const result = await replayOfflineScans(fetcher as unknown as typeof fetch);
    expect(result).toEqual({ synced: 1, failed: 0 });
    expect(fetcher).toHaveBeenCalledWith("/v/brand1/batch1/serial1", { method: "GET" });
    expect(await getQueuedScanCount()).toBe(0);

    await enqueueOfflineScan("/01/01234567890128/21/SER-1");
    expect(await getQueuedScanCount()).toBe(1);
    await clearQueuedScans();
    expect(await getQueuedScanCount()).toBe(0);
    expect(OFFLINE_QUEUE_DB_NAME).toBe("veritag-offline-queue");
    expect(OFFLINE_QUEUE_STORE_NAME).toBe("scans");
  });

  it("guards origins and separates /v/ HTML navigations from /v1/verify JSON API in sw.js", async () => {
    const swPath = path.resolve(__dirname, "../public/sw.js");
    const swSource = fs.readFileSync(swPath, "utf8");

    const listeners = new Map<string, (event: unknown) => void>();
    const fakeSelf = {
      location: { origin: "https://app.veritag.io" },
      __VERITAG_API_ORIGIN__: "https://api.veritag.io",
      addEventListener: (type: string, cb: (event: unknown) => void) => {
        listeners.set(type, cb);
      },
      skipWaiting: vi.fn(),
      clients: {
        claim: vi.fn(),
        matchAll: vi.fn().mockResolvedValue([]),
      },
    };

    const fakeCache = {
      match: vi.fn().mockResolvedValue(undefined),
      put: vi.fn(),
      addAll: vi.fn().mockResolvedValue(undefined),
    };
    const fakeCaches = {
      open: vi.fn().mockResolvedValue(fakeCache),
      match: vi.fn().mockResolvedValue(undefined),
      keys: vi.fn().mockResolvedValue([]),
      delete: vi.fn(),
    };

    const fetchMock = vi.fn().mockRejectedValue(new Error("Offline"));

    const runner = new Function(
      "self",
      "caches",
      "fetch",
      "indexedDB",
      `${swSource}; return { classifyFetchRequest };`,
    );
    const { classifyFetchRequest } = runner(fakeSelf, fakeCaches, fetchMock, globalThis.indexedDB) as {
      classifyFetchRequest: (
        req: { method: string; url: string; mode?: string },
        selfOrigin: string,
        apiOrigin: string | null,
      ) => string | null;
    };

    expect(
      classifyFetchRequest(
        { method: "GET", url: "https://app.veritag.io/v/brand/batch/serial", mode: "navigate" },
        "https://app.veritag.io",
        "https://api.veritag.io",
      ),
    ).toBe("networkFirstNav");

    expect(
      classifyFetchRequest(
        { method: "GET", url: "https://api.veritag.io/v1/verify/brand/batch/serial" },
        "https://app.veritag.io",
        "https://api.veritag.io",
      ),
    ).toBe("staleWhileRevalidate");

    expect(
      classifyFetchRequest(
        { method: "GET", url: "https://evil.example.com/v/brand/batch/serial" },
        "https://app.veritag.io",
        "https://api.veritag.io",
      ),
    ).toBeNull();

    // Verify /v/ offline navigation returns text/html rather than JSON { offline: true }
    const fetchListener = listeners.get("fetch");
    expect(fetchListener).toBeDefined();
    let respondedWith: Promise<Response> | undefined;
    fetchListener?.({
      request: {
        method: "GET",
        url: "https://app.veritag.io/v/brand/batch/serial",
        mode: "navigate",
      },
      respondWith: (p: Promise<Response>) => {
        respondedWith = p;
      },
    });
    const navRes = await respondedWith;
    expect(navRes?.headers.get("Content-Type")).toBe("text/html");
    expect(navRes?.status).toBe(503);

    // Verify sync listener handles veritag-scan-sync
    const syncListener = listeners.get("sync");
    expect(syncListener).toBeDefined();
    let syncPromise: Promise<unknown> | undefined;
    syncListener?.({
      tag: "veritag-scan-sync",
      waitUntil: (p: Promise<unknown>) => {
        syncPromise = p;
      },
    });
    await expect(syncPromise).resolves.toBeUndefined();
  });
});

describe("#310 OfflineBanner service worker registration & online/offline indicator", () => {
  beforeEach(() => {
    installInMemoryIndexedDb();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("registers /sw.js with scope '/', toggles on offline/online, and shows synced toast", async () => {
    const registerMock = vi.fn().mockResolvedValue({});
    let isOnline = true;

    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      get: () => isOnline,
    });
    Object.defineProperty(window.navigator, "serviceWorker", {
      configurable: true,
      value: {
        register: registerMock,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    render(React.createElement(OfflineBanner));

    expect(registerMock).toHaveBeenCalledWith("/sw.js", { scope: "/" });
    expect(screen.queryByRole("status")).toBeNull();

    // Go offline
    isOnline = false;
    await act(async () => {
      window.dispatchEvent(new Event("offline"));
    });

    expect(
      screen.getByText(/You are offline\. Showing cached authenticity records\./i),
    ).toBeTruthy();

    // Come back online -> shows "Back online — synced" toast
    isOnline = true;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });

    await waitFor(() => {
      expect(screen.getByText(/Back online — synced/i)).toBeTruthy();
    });
  });
});

describe("#311 QrScanner camera controls, unmount cleanup, and GS1 QR parsing", () => {
  beforeEach(() => {
    pushMock.mockReset();
    installInMemoryIndexedDb();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("parses GS1 Digital Link /01/:gtin/21/:serial and Veritag /v/ QR payloads", () => {
    expect(parseQrRoute("https://veritag.io/01/01234567890128/21/CH-2026-000101")).toBe(
      "/01/01234567890128/21/CH-2026-000101",
    );
    expect(parseQrRoute("/01/01234567890128/21/CH-2026-000101#s=abc")).toBe(
      "/01/01234567890128/21/CH-2026-000101#s=abc",
    );
    expect(parseQrRoute("invalid-qr-payload")).toBeNull();
  });

  it("wires camera selector, torch toggle, zoom slider, and stops tracks on unmount", async () => {
    const stopMock = vi.fn();
    const applyConstraintsMock = vi.fn().mockResolvedValue(undefined);
    const fakeTrack = {
      stop: stopMock,
      getCapabilities: () => ({ torch: true, zoom: { min: 1, max: 4, step: 0.5 } }),
      getSettings: () => ({ deviceId: "cam-back", zoom: 1 }),
      applyConstraints: applyConstraintsMock,
    } as unknown as MediaStreamTrack;

    expect(detectZoomCapability(fakeTrack)).toEqual({
      supported: true,
      min: 1,
      max: 4,
      step: 0.5,
      current: 1,
    });

    const fakeStream = {
      getTracks: () => [fakeTrack],
      getVideoTracks: () => [fakeTrack],
    } as unknown as MediaStream;

    const enumerateDevicesMock = vi.fn().mockResolvedValue([
      { kind: "videoinput", deviceId: "cam-back", label: "Back Camera" },
      { kind: "videoinput", deviceId: "cam-front", label: "Front Camera" },
    ]);

    Object.defineProperty(window.navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue(fakeStream),
        enumerateDevices: enumerateDevicesMock,
      },
    });
    Object.defineProperty(HTMLMediaElement.prototype, "play", {
      configurable: true,
      value: vi.fn().mockResolvedValue(undefined),
    });

    const { unmount } = render(React.createElement(QrScanner));

    // Route GS1 payload via paste input
    const input = screen.getByLabelText("QR payload URL");
    fireEvent.change(input, {
      target: { value: "https://veritag.io/01/01234567890128/21/CH-2026-000101" },
    });
    fireEvent.click(screen.getByLabelText("Parse pasted QR URL"));
    expect(pushMock).toHaveBeenCalledWith("/01/01234567890128/21/CH-2026-000101");

    // Start camera and verify selector, torch, and zoom render
    fireEvent.click(screen.getByLabelText("Open camera QR scanner"));

    await waitFor(() => {
      expect(screen.getByLabelText("Select camera")).toBeTruthy();
      expect(screen.getByLabelText("Turn on flashlight")).toBeTruthy();
      expect(screen.getByLabelText("Camera zoom")).toBeTruthy();
    });

    // Toggle torch
    fireEvent.click(screen.getByLabelText("Turn on flashlight"));
    await waitFor(() => {
      expect(applyConstraintsMock).toHaveBeenCalledWith({
        advanced: [{ torch: true }],
      });
    });

    // Change zoom
    fireEvent.change(screen.getByLabelText("Camera zoom"), { target: { value: "2.5" } });
    await waitFor(() => {
      expect(applyConstraintsMock).toHaveBeenCalledWith({
        advanced: [{ zoom: 2.5 }],
      });
    });

    // Unmount should stop camera tracks cleanly
    unmount();
    expect(stopMock).toHaveBeenCalled();
  });
});
