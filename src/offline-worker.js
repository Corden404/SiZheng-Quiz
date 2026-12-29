// The build injects the revision and the public asset paths. No API, account,
// auth-link, or third-party requests pass through this worker's cache.
const cacheName = "sizheng-assets-v1";
const home = new URL("./", self.registration.scope);
const shellKey = new URL("?offline=" + revision, home);

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    const response = await fetch(home, { credentials: "omit", cache: "no-cache" });
    if (!response.ok || response.redirected || !(await response.clone().text()).includes(revision)) {
      throw new Error("Homepage revision mismatch");
    }
    await cache.put(shellKey, response);
  })());
});

// Wait until older pages finish before retiring their static assets.
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    const keep = new Set([shellKey.href, ...paths.map(path => new URL(path, home).href)]);
    for (const request of await cache.keys()) {
      if (!keep.has(request.url)) await cache.delete(request);
    }
    await self.clients.claim();
  })());
});

async function navigate(request) {
  const controller = new AbortController();
  const cached = caches.match(shellKey, { cacheName }).catch(() => undefined);
  const timer = setTimeout(async () => {
    if (await cached) controller.abort();
  }, 3500);
  try {
    const response = await fetch(request, { signal: controller.signal });
    if (response.ok || response.status < 500) return response;
    return await cached || response;
  } catch {
    return await cached || Response.error();
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener("fetch", event => {
  const { request } = event;
  if (request.method !== "GET" || request.mode !== "navigate") return;
  const url = new URL(request.url);
  // Quiz history uses these two fragments. Keep auth callbacks out of the fallback.
  if (url.hash === "#quiz" || url.hash === "#result") url.hash = "";
  if (url.href !== home.href && url.href !== new URL("index.html", home).href) return;
  event.respondWith(navigate(request));
});
