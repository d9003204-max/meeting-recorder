// 會議記錄 PWA：自己的範圍 (./meeting/)，不與「週末去哪玩」共用快取。
// 同源檔案：網路優先、離線用快取；CDN 上固定版本的程式庫：快取優先。
const CACHE = "meeting-rec-v1.4.0";
const SHELL = ["./", "index.html", "app.js", "whisper-worker.js", "translate-worker.js", "local-summary.js", "zh-polish.js", "manifest.webmanifest",
  "icons/icon-180.png", "icons/icon-192.png", "icons/favicon-32.png"];
const CDN_LIBS = ["cdn.jsdelivr.net/npm/@anthropic-ai/sdk@", "cdn.jsdelivr.net/npm/opencc-js@"];

self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith("meeting-rec-") && k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (url.origin === location.origin) {
    e.respondWith(
      fetch(e.request).then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; })
        .catch(() => caches.match(e.request, { ignoreSearch: true }))
    );
  } else if (CDN_LIBS.some(p => e.request.url.includes(p))) {
    e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
      return r;
    })));
  }
});
