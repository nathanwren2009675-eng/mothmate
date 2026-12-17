// MothMate service worker: lets the app open without a connection.
// It keeps copies of the page, script and icons ONLY. Anything under /api/ (your records, sign-in, lookups) is never
// stored and never answered from storage, so nothing private is kept here and signed-out users see nothing of yours.
const CACHE = 'mothmate-shell-v77';
const SHELL = ['/', '/app.js', '/theme.js', '/dark.css', '/vendor/read-excel-file.min.js', '/favicon.svg', '/logo.png', '/manifest.webmanifest', '/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => {}))))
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

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  // Pages: the network first (so a new version always arrives), the stored copy only when offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then((res) => {
        if (res.ok && url.pathname === '/') { const copy = res.clone(); caches.open(CACHE).then((c) => c.put('/', copy)); }
        return res;
      }).catch(() => caches.match(url.pathname === '/' || url.pathname === '/index.html' ? '/' : req).then((hit) => hit || caches.match('/')))
    );
    return;
  }

  // Script, icons and so on: answer from storage at once, refresh it in the background.
  // The cache key is the path alone, so /app.js?v=76 replaces the copy stored for the
  // previous version instead of leaving one more dead entry behind on every release.
  const key = url.pathname;
  event.respondWith(
    caches.match(key).then((hit) => {
      const fresh = fetch(req).then((res) => {
        if (res.ok && SHELL.includes(key)) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); }
        return res;
      }).catch(() => hit || caches.match(key));
      return hit || fresh;
    })
  );
});
