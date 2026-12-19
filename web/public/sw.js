/**
 * Veritag Service Worker — offline-first caching & Background Sync.
 *
 * Cache strategy:
 *  - Static shell (HTML, JS, CSS, fonts, icons): Cache-First with network fallback.
 *  - API /v1/verify/* requests: StaleWhileRevalidate, cached for offline Merkle proof replay.
 *  - Verification page navigations (/v/*): Network-First with cached page / offline shell fallback.
 *  - Everything else: Network-First with cache fallback.
 */

const CACHE_NAME = "veritag-v1";
const OFFLINE_URL = "/";
const SYNC_TAG = "veritag-scan-sync";
const IDB_NAME = "veritag-offline-queue";
const IDB_STORE = "scans";

/** Assets pre-cached at install time (app shell). */
const PRECACHE_ASSETS = [
  "/",
  "/owner",
  "/brand",
  "/service",
  "/manifest.json",
  "/icons/icon-192.svg",
  "/icons/icon-512.svg",
];

/**
 * Classifies a fetch request into a caching strategy.
 * Returns null if the request should not be intercepted by the Service Worker.
 */
function classifyFetchRequest(request, selfOrigin, apiOrigin) {
  if (!request || request.method !== "GET") return null;

  const url = new URL(request.url, selfOrigin);
  const isSameOrigin = url.origin === selfOrigin;
  const isExplicitApiOrigin = Boolean(apiOrigin && url.origin === apiOrigin);

  if (!isSameOrigin && !isExplicitApiOrigin) return null;

  // Verification JSON API calls: StaleWhileRevalidate so offline users see cached results.
  if (url.pathname.startsWith("/v1/verify")) {
    return "staleWhileRevalidate";
  }

  // Cross-origin API requests other than /v1/verify should pass through untouched.
  if (!isSameOrigin) return null;

  // Verification HTML page navigations (/v/...): Network-First HTML fallback.
  if (url.pathname.startsWith("/v/")) {
    return "networkFirstNav";
  }

  // Static assets and app shell: Cache-First.
  if (
    url.pathname.startsWith("/_next/static/") ||
    url.pathname.startsWith("/icons/") ||
    url.pathname === "/manifest.json" ||
    url.pathname.endsWith(".js") ||
    url.pathname.endsWith(".css") ||
    url.pathname.endsWith(".woff2") ||
    url.pathname.endsWith(".svg")
  ) {
    return "cacheFirst";
  }

  // Navigation requests: Network-First, fallback to cached page or offline shell.
  if (request.mode === "navigate") {
    return "networkFirstNav";
  }

  // Everything else: Network-First with cache fallback.
  return "networkFirst";
}

// ─── Install ──────────────────────────────────────────────────────────────────

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

// ─── Activate ─────────────────────────────────────────────────────────────────

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

// ─── Fetch ────────────────────────────────────────────────────────────────────

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const strategy = classifyFetchRequest(
    request,
    self.location.origin,
    self.__VERITAG_API_ORIGIN__ || null,
  );
  if (!strategy) return;

  switch (strategy) {
    case "staleWhileRevalidate":
      event.respondWith(staleWhileRevalidate(request));
      break;
    case "networkFirstNav":
      event.respondWith(networkFirstNav(request));
      break;
    case "cacheFirst":
      event.respondWith(cacheFirst(request));
      break;
    case "networkFirst":
      event.respondWith(networkFirst(request));
      break;
  }
});

// ─── Background Sync ──────────────────────────────────────────────────────────

self.addEventListener("sync", (event) => {
  if (event.tag === SYNC_TAG) {
    event.waitUntil(replayQueuedScansInSw());
  }
});

function openQueueDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function replayQueuedScansInSw() {
  let db;
  try {
    db = await openQueueDb();
  } catch {
    return;
  }

  const items = await new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readonly");
    const store = tx.objectStore(IDB_STORE);
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });

  let syncedCount = 0;
  for (const item of items) {
    try {
      const res = await fetch(item.url, { method: "GET" });
      if (res.ok) {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(IDB_STORE, "readwrite");
          const store = tx.objectStore(IDB_STORE);
          const del = store.delete(item.id);
          del.onsuccess = () => resolve();
          del.onerror = () => reject(del.error);
        });
        syncedCount += 1;
      }
    } catch {
      // Keep item in queue for next sync attempt
    }
  }

  db.close();

  if (syncedCount > 0 && self.clients && typeof self.clients.matchAll === "function") {
    const clients = await self.clients.matchAll();
    for (const client of clients) {
      client.postMessage({ type: "VERITAG_SYNC_COMPLETE", syncedCount });
    }
  }
}

// ─── Strategies ───────────────────────────────────────────────────────────────

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    return new Response("Asset unavailable offline.", { status: 503 });
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);

  const fetchPromise = fetch(request)
    .then((response) => {
      if (response.ok) cache.put(request, response.clone());
      return response;
    })
    .catch(() => null);

  return (
    cached ??
    (await fetchPromise) ??
    new Response(JSON.stringify({ offline: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  );
}

async function networkFirst(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    const cached = await caches.match(request);
    return cached ?? new Response("Unavailable offline.", { status: 503 });
  }
}

async function networkFirstNav(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    // Try the exact URL, then fall back to the offline shell.
    const cached =
      (await caches.match(request)) ?? (await caches.match(OFFLINE_URL));
    return (
      cached ??
      new Response("You are offline.", {
        status: 503,
        headers: { "Content-Type": "text/html" },
      })
    );
  }
}
