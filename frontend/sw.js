const APP_CACHE = "pulse-pwa-shell-v1";
const AUDIO_CACHE = "pulse-offline-audio-v1";
const SHELL_URLS = ["/mobile", "/static/mobile.js", "/manifest.json"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(APP_CACHE).then((cache) => cache.addAll(SHELL_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // Офлайн-аудиофайлы: сначала ищем в локальном кэше телефона
  if (url.pathname.startsWith("/api/offline/audio/")) {
    event.respondWith(
      caches.open(AUDIO_CACHE).then(async (cache) => {
        const cached = await cache.match(url.pathname);
        if (cached) return cached;
        return fetch(event.request);
      })
    );
    return;
  }

  // Оболочка мобильного приложения: кэш-приоритет при отсутствии сети
  if (SHELL_URLS.includes(url.pathname)) {
    event.respondWith(
      fetch(event.request)
        .then((resp) => {
          const clone = resp.clone();
          caches.open(APP_CACHE).then((c) => c.put(url.pathname, clone));
          return resp;
        })
        .catch(() => caches.match(url.pathname))
    );
  }
});
