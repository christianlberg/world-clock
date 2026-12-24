const CACHE = "world-clock-v39";
const DATA_CACHE = "world-clock-data-v1";
const KEEP_CACHES = new Set([CACHE, DATA_CACHE]);

// Precache only the lightweight app shell so SW install is fast and never competes
// with first render. Large datasets, Three.js, and individual flags are cached on
// demand in DATA_CACHE and persist across shell updates.
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./css/app.css",
  "./js/app.js",
  "./js/time.js",
  "./data/default-cities.json",
  "./icons/apple-touch-icon-globe.png",
  "./icons/favicon-32.png",
  "./icons/icon-192-globe.png",
  "./icons/icon-512-globe.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => !KEEP_CACHES.has(key)).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

const SHELL_RE = /(\/$|\/index\.html$|\/manifest\.webmanifest$|\/css\/|\/js\/)/;
const STATIC_DATA_RE = /(\/data\/|\/flags\/|\/vendor\/|\/icons\/)/;

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  if (SHELL_RE.test(url.pathname)) {
    // Stale-while-revalidate for app shell: instant load from cache, refresh in background.
    // Falls back to network on cold load.
    event.respondWith(
      caches.open(CACHE).then((cache) =>
        cache.match(event.request).then((cached) => {
          const networkPromise = fetch(event.request)
            .then((response) => {
              if (response && response.ok) cache.put(event.request, response.clone());
              return response;
            })
            .catch(() => cached || cache.match("./index.html"));
          return cached || networkPromise;
        })
      )
    );
    return;
  }

  const targetCache = STATIC_DATA_RE.test(url.pathname) ? DATA_CACHE : CACHE;
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(targetCache).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => caches.match("./index.html"));
    })
  );
});
