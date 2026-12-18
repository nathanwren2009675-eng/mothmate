// MothMate service worker: lets the app open without a connection.
// It keeps copies of the page, script and icons ONLY. Anything under /api/ (your records, sign-in, lookups) is never
// stored and never answered from storage, so nothing private is kept here and signed-out users see nothing of yours.
const CACHE = 'mothmate-shell-v87';
const SHELL = ['/', '/app.js', '/theme.js', '/dark.css', '/vendor/read-excel-file.min.js', '/favicon.svg', '/logo.png', '/manifest.webmanifest', '/icon-192.png'];
// Code and styles must never be older than the page that asked for them, so these come from the network first.
const CODE = new Set(['/app.js', '/theme.js', '/dark.css', '/vendor/read-excel-file.min.js']);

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

  // Code and styles: the network first, so a new page never runs the previous app.js.
  // The stored copy (keyed by path alone) answers when offline and is refreshed on every fetch.
  const key = url.pathname;
  if (CODE.has(key)) {
    event.respondWith(
      fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); }
        return res;
      }).catch(() => caches.match(key))
    );
    return;
  }

  // Icons and the rest: answer from storage at once, refresh it in the background.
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
