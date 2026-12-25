/* myterm service worker — keeps the app shell available for instant loads.
   Network-first so deploys take effect; the cache is only an offline
   fallback. API/WebSocket traffic is never intercepted. */
const CACHE = 'myterm-v1';
const ASSETS = [
  './',
  './index.html',
  './main.js',
  './xterm/xterm.min.js',
  './xterm/xterm.min.css',
  './xterm/addon-fit.min.js',
  './xterm/addon-webgl.min.js',
  './icon.svg',
  './manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Completion notifications shown from here are not clickable by default: the
// click must focus an existing tab (and tell it which session finished), or
// open the app when none is around.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const session = event.notification.data && event.notification.data.session;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) {
          client.focus();
          if (session) client.postMessage({ type: 'myterm-notify-click', session });
          return;
        }
      }
      return self.clients.openWindow('./');
    })
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/ws') || url.pathname.startsWith('/cc/') ||
      url.pathname.startsWith('/fs') || url.pathname.startsWith('/upload') ||
      url.pathname.startsWith('/download') || url.pathname.startsWith('/share') ||
      url.pathname.startsWith('/system') || url.pathname.startsWith('/sessions') ||
      url.pathname.startsWith('/staging')) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        return res;
      })
      .catch(() => caches.match(req).then((r) => r || caches.match('./index.html')))
  );
});
