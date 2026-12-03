// Cache only an explicit list of public static assets. No HTML/API/data caching.
const CACHE = 'tc-local-first-shell-v1';
const PUBLIC_ASSETS = ['/assets/style.css','/assets/web.mjs','/assets/widgets.mjs','/assets/crypto.mjs','/assets/icon.svg'];
self.addEventListener('install', event => event.waitUntil(caches.open(CACHE).then(c => c.addAll(PUBLIC_ASSETS)).then(() => self.skipWaiting())));
self.addEventListener('activate', event => event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('tc-local-first-shell-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !PUBLIC_ASSETS.includes(url.pathname) || url.search) return;
  event.respondWith(fetch(event.request).catch(() => caches.match(event.request)));
});
