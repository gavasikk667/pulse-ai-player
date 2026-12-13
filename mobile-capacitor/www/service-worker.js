const SHELL_CACHE = "pulse-pwa-shell-v4";
const MEDIA_CACHE = "pulse-offline-media-v2";
const SHELL_URLS = ["/mobile", "/static/i18n.js", "/static/audio_engine.js", "/static/mobile.js", "/manifest.json"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // Офлайн-аудио и обложки (ищем по pathname в локальном Cache Storage)
  if (url.pathname.startsWith("/api/sync/file/") || url.pathname.startsWith("/api/offline/audio/")) {
    event.respondWith(
      caches.open(MEDIA_CACHE).then(async (cache) => {
        const cached = await cache.match(url.pathname);
        if (cached) return cached;
        return fetch(event.request);
      })
    );
    return;
  }

  // Оболочка PWA: при отсутствии сети отдаём из кэша
  if (SHELL_URLS.includes(url.pathname)) {
    event.respondWith(
      fetch(event.request)
        .then((resp) => {
          const clone = resp.clone();
          caches.open(SHELL_CACHE).then((c) => c.put(url.pathname, clone));
          return resp;
        })
        .catch(() => caches.match(url.pathname))
    );
  }
});
