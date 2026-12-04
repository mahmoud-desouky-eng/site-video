const CACHE = 'vidcut-v3';
const ASSETS = ['./', './index.html', './app.js', './engine.js', './caption-worker.js', './mp4-muxer.mjs', './manifest.json', './icon.svg'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== 'vidcut-cdn').map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const cdn = new URL(req.url).origin === 'https://cdn.jsdelivr.net';
  if (req.method !== 'GET' || (new URL(req.url).origin !== location.origin && !cdn)) return;
  e.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok && res.status === 200) { const copy = res.clone(); caches.open(cdn ? 'vidcut-cdn' : CACHE).then((c) => c.put(req, copy)).catch(() => {}); }
      return res;
    }).catch(() => caches.match('./index.html')))
  );
});
