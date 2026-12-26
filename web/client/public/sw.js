// Minimal app-shell service worker for MCView PWA installability and fast repeat launches.
// Strictly bypasses /api/, /cdn-cgi/, /desktop/, and redirects so Cloudflare Access auth always works cleanly.
const CACHE = "mcview-shell-v1";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => /^(mycad|mcview)-shell-/.test(k) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const p = url.pathname;
  // Never intercept API calls, Cloudflare Access endpoints, desktop VNC, manifest, or the SW itself.
  if (
    p.includes("/api/") ||
    p.startsWith("/cdn-cgi/") ||
    p.includes("/desktop/") ||
    p.endsWith("/sw.js") ||
    p.endsWith("/manifest.webmanifest")
  ) {
    return;
  }

  const isStaticAsset =
    p.includes("/assets/") ||
    p.endsWith("/favicon-32.png") ||
    p.endsWith("/icon-192.png") ||
    p.endsWith("/icon-512.png") ||
    p.endsWith("/icon-maskable-512.png") ||
    p.endsWith("/apple-touch-icon.png");

  if (isStaticAsset) {
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok && !res.redirected && res.type === "basic") {
          cache.put(req, res.clone());
        }
        return res;
      }),
    );
    return;
  }

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok && !res.redirected && res.type === "basic") {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(async () => {
          const cached = await caches.match(req);
          if (cached) return cached;
          return new Response(
            "<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><title>MCView — Offline</title>" +
              "<body style='margin:0;height:100dvh;display:grid;place-items:center;background:#12151a;color:#e7ebf1;font:15px system-ui;text-align:center;padding:24px'>" +
              "<div><h2 style='margin:0 0 8px'>MCView is offline</h2><p style='color:#8e99aa;margin:0 0 16px'>Reconnect to the network to open CAD designs.</p>" +
              "<button onclick='location.reload()' style='background:#4c9dff;color:#fff;border:0;border-radius:8px;padding:9px 16px;font:inherit;cursor:pointer'>Retry</button></div></body>",
            { status: 503, headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }),
    );
  }
});
