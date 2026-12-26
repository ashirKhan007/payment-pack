// Keeps the app itself on the phone, so that it opens without internet. Money and data always come from the server.
const CACHE = 'app-1'
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE)
    const page = await fetch('/', { cache: 'reload' })
    const files = [...(await page.clone().text()).matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((match) => match[1])
    await cache.put('/', page)
    await cache.addAll(files)
    await self.skipWaiting()
  })())
})
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (event) => {
  const { pathname } = new URL(event.request.url)
  if (event.request.method !== 'GET' || pathname.startsWith('/api/') || pathname.startsWith('/shop')) return
  event.respondWith((async () => {
    const cache = await caches.open(CACHE)
    const saved = await cache.match(event.request)
    // Files in /assets have a fingerprint in their name and never change. The page itself may have a new version.
    if (saved && pathname !== '/') return saved
    try {
      const fresh = await fetch(event.request, { signal: AbortSignal.timeout(2500) })
      if (fresh.ok) await cache.put(event.request, fresh.clone())
      return fresh
    } catch (error) {
      if (saved) return saved
      throw error
    }
  })())
})
