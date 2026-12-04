const shell = 'field-atlas-web-v6';
const assetPaths = /^\/(assets\/|mark\.svg$|atlas-cover\.jpg$)/;

self.addEventListener('install', (event) => event.waitUntil((async () => {
  const cache = await caches.open(shell);
  const index = await fetch('/', { cache: 'reload' });
  if (!index.ok) throw new Error('The atlas shell is unavailable');
  const html = await index.clone().text();
  await cache.put('/', index);
  const linked = [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]))];
  const response = await fetch('/atlas-manifest.json', { cache: 'reload' });
  if (!response.ok) throw new Error('The atlas assets are unavailable');
  const manifest = await response.json();
  const files = Object.values(manifest).flatMap((entry) => [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])]);
  await cache.addAll([...new Set([...linked, ...files.map((file) => '/' + file), '/mark.svg', '/atlas-cover.jpg'])]);
  await self.skipWaiting();
})()));

self.addEventListener('activate', (event) => event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith('field-atlas-web-') && key !== shell) await caches.delete(key);
  await self.clients.claim();
})()));

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/v1/') ||
      url.searchParams.has('code') || url.searchParams.has('error')) return;
  if (event.request.mode === 'navigate' && url.pathname === '/') {
    event.respondWith((async () => {
      try {
        const response = await fetch(event.request);
        if (response.ok && url.pathname === '/' && !url.search) {
          const cache = await caches.open(shell);
          await cache.put('/', response.clone());
        }
        return response;
      } catch {
        return (await caches.match('/')) ?? Response.error();
      }
    })());
  } else if (assetPaths.test(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(shell);
      const existing = await cache.match(event.request);
      if (existing) return existing;
      const response = await fetch(event.request);
      if (response.ok) await cache.put(event.request, response.clone());
      return response;
    })());
  }
});
