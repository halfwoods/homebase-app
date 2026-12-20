// Lets the app open with no signal. It never decides what's current: with a connection, the page and its answers always
// come from the server, so this can't hold anyone on an old build. The saved copies are only used when that fails.
const SHELL = "homebase-shell-v1";
const DATA = "homebase-data-v1";
const SHELL_FILES = /^\/(?:assets\/|favicon\.svg$|icon-|apple-touch-icon\.png$|manifest\.webmanifest$)/;
// Only what reading needs. Everything else needs a connection anyway, and answers with private data stay out of here.
const READS = /^\/hb\/api\/(?:session|pages(?:\/[\w-]+)?|home|today|sidebar|databases\/[\w-]+(?:\/rows)?|rows\/[\w-]+|files\/[0-9a-f]{64})$/;
const NETWORK_LIMIT_MS = 4000;

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) if (name !== SHELL && name !== DATA) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

// A video or large download would fill the browser's allowance for no use on a hike.
const worthKeeping = (response, url) => response.status === 200 && response.type === "basic" && (!url.pathname.startsWith("/hb/api/files/") || (response.headers.get("content-type") ?? "").startsWith("image/"));

async function fromNetwork(request, cacheName, limit) {
  const cache = await caches.open(cacheName);
  try {
    const controller = new AbortController();
    const timer = limit ? setTimeout(() => controller.abort(), limit) : undefined;
    const response = await fetch(request, { signal: controller.signal });
    clearTimeout(timer);
    if (worthKeeping(response, new URL(request.url))) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const saved = await cache.match(request);
    if (saved) return saved;
    throw error;
  }
}

// The newest page lists the only assets worth keeping, so older builds don't pile up.
async function pruneAssets(html) {
  const wanted = new Set([...html.matchAll(/\/assets\/[^"']+/g)].map((match) => match[0]));
  const cache = await caches.open(SHELL);
  for (const request of await cache.keys()) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/assets/") && !wanted.has(pathname)) await cache.delete(request);
  }
}

self.addEventListener("message", (event) => {
  // The lists and rows kept for reading go on signing out. See signOut in App.tsx for what stays.
  if (event.data === "signed-out") event.waitUntil(caches.delete(DATA));
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== location.origin) return;

  // A saved copy or a file opened in its own tab is not the app, and keeping it as the app's page would replace it.
  if (request.mode === "navigate" && (url.pathname.startsWith("/hb/") || SHELL_FILES.test(url.pathname))) return;

  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL);
        try {
          const response = await fetch(request);
          if (response.ok) {
            const copy = response.clone();
            await cache.put("/index.html", response.clone());
            event.waitUntil(copy.text().then(pruneAssets));
          }
          return response;
        } catch {
          const saved = await cache.match("/index.html");
          if (saved) return saved;
          return new Response("Homebase needs a connection the first time it opens.", { status: 503, headers: { "Content-Type": "text/plain" } });
        }
      })(),
    );
    return;
  }

  if (SHELL_FILES.test(url.pathname)) {
    // Hashed names never change, so a saved one is always right. Fresh copies of everything else come when they can.
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL);
        const saved = await cache.match(request);
        if (saved && url.pathname.startsWith("/assets/")) return saved;
        return fromNetwork(request, SHELL);
      })(),
    );
    return;
  }

  if (READS.test(url.pathname) && !url.search.includes("trashed")) {
    event.respondWith(fromNetwork(request, DATA, NETWORK_LIMIT_MS));
  }
});
