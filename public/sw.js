const CACHE_NAME = 'reelbox-shell-v2';
const APP_SHELL = ['/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys
        .filter(key => key.startsWith('reelbox-shell-') && key !== CACHE_NAME)
        .map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    // Never revive old index.html that can point at removed JS chunks.
    // On network failure show an explicit offline screen rather than stale app HTML.
    event.respondWith(fetch(request).catch(() => new Response(
      '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ReelBox offline</title><body style="margin:0;background:#101010;color:#eee;font:16px system-ui;display:grid;min-height:100vh;place-items:center;text-align:center"><main style="padding:28px"><h1>ReelBox is offline</h1><p>Connect to the internet, then reopen ReelBox.</p><button onclick="location.reload()" style="padding:12px 20px">Retry</button></main></body></html>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
    )));
  }
});
