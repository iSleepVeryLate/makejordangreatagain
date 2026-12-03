/* Jordan Stand Tall — offline service worker.
 *
 * Goal: after one online visit, the site (especially the emergency numbers and
 * the resource directories) keeps working with no signal. We use RUNTIME
 * caching rather than a precache manifest so it works with Vite's content-hashed
 * asset names without a build step:
 *   - HTML navigations  → network-first (always fresh online; cached shell offline)
 *   - static assets      → cache-first  (hashed files are immutable)
 *   - PUBLIC DIRECTORY reads (emergency numbers, services, tourism)
 *                        → stale-while-revalidate (instant + refreshed online)
 *   - every other Supabase read (matches, rooms, players, profiles, stats,
 *     notifications…)    → NOT handled here at all: straight to the network.
 *
 * That last rule is load-bearing. Until v4 this worker served EVERY Supabase
 * REST read stale-first, so each game's "what's the latest?" poll, reconnect
 * re-read and move nudge got the PREVIOUS answer back — players saw different
 * boards, and Draw & Guess could visibly step backward. It also kept a signed-in
 * member's data on the device after sign-out. Live data must never be cached.
 *
 * Safe by design: online users always get fresh HTML, and any unhandled or
 * failed request falls through to the network/normal browser behaviour.
 */
const VERSION = 'v4'
const SHELL_CACHE = `jst-shell-${VERSION}`
const ASSET_CACHE = `jst-assets-${VERSION}`
const DATA_CACHE = `jst-data-${VERSION}`
const KEEP = [SHELL_CACHE, ASSET_CACHE, DATA_CACHE]

// The only Supabase tables this worker may cache: public, anonymous-readable,
// slow-changing directory data that must survive with no signal. Nothing that
// belongs to a signed-in member or a live game ever goes in here.
const OFFLINE_TABLES = ['emergency_numbers', 'gov_services', 'tourism_spots']

function isOfflineDirectoryRead(url) {
  if (!url.hostname.endsWith('.supabase.co')) return false
  const m = url.pathname.match(/^\/rest\/v1\/([^/?]+)\/?$/)
  return !!m && OFFLINE_TABLES.includes(m[1])
}

// Hosts answer an unknown path with the app's HTML page (so deep links work).
// For a script/style request that means "this file is gone" (an old tab asking
// for a chunk a newer deploy replaced) — never store that page under the file's
// URL, or the broken answer would be replayed from cache forever.
function isHtml(res) {
  const type = (res.headers && res.headers.get('content-type')) || ''
  return type.includes('text/html')
}

// Minimal app-shell precache (these names are stable, unlike hashed JS/CSS).
const PRECACHE = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg', '/og.jpg']

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => Promise.all(PRECACHE.map((u) => cache.add(u).catch(() => null))))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !KEEP.includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

// A cache lookup that can never reject (a corrupt CacheStorage shouldn't take the
// whole fetch handler down). Always resolves to a Response or undefined.
function safeMatch(request) {
  return caches.match(request).catch(() => undefined)
}

// A last-resort Response so event.respondWith() is never handed undefined or a
// rejected promise (either one shows up as "FetchEvent … network error").
function offlineResponse() {
  return new Response('', { status: 504, statusText: 'Offline' })
}

function staleWhileRevalidate(request, cacheName) {
  return caches.open(cacheName).then((cache) =>
    cache.match(request).then((cached) => {
      const network = fetch(request)
        .then((res) => {
          if (res && res.ok) cache.put(request, res.clone()).catch(() => {})
          return res
        })
        // offline with nothing cached → a benign 504, never a rejected promise
        .catch(() => cached || offlineResponse())
      return cached || network
    }),
  )
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)

  // Public directory reads → stale-while-revalidate, so the emergency numbers
  // and listings still open with no signal.
  if (isOfflineDirectoryRead(url)) {
    event.respondWith(staleWhileRevalidate(request, DATA_CACHE))
    return
  }

  // Leave every other cross-origin request to the browser — crucially ALL other
  // Supabase traffic (live game/room/profile reads must always hit the network),
  // plus fonts, Discord, etc.
  if (url.origin !== self.location.origin) return

  // HTML navigations → network-first, fall back to the cached app shell offline.
  // The fallback chain ALWAYS resolves to a Response (cached shell → root → a tiny
  // inline offline page) so a deep link like /monopoly/:id can never reject.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((res) => {
          const copy = res.clone()
          caches.open(SHELL_CACHE).then((c) => c.put('/index.html', copy)).catch(() => {})
          return res
        })
        .catch(async () => {
          const shell = (await safeMatch('/index.html')) || (await safeMatch('/'))
          return (
            shell ||
            new Response(
              '<!doctype html><meta charset="utf-8"><title>Offline</title><body style="font-family:system-ui;padding:2rem">Offline — reconnect to keep playing.</body>',
              { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
            )
          )
        }),
    )
    return
  }

  // Same-origin static assets (hashed JS/CSS/images) → cache-first. A failed fetch
  // (offline, network reset, CORS) resolves to the cached copy if any, else a benign
  // 504 — never a rejected promise (that was the "Failed to fetch at sw.js" error).
  event.respondWith(
    safeMatch(request)
      .then(
        (cached) =>
          cached ||
          fetch(request).then((res) => {
            if (res && res.ok && (res.type === 'basic' || res.type === 'cors') && !isHtml(res)) {
              const copy = res.clone()
              caches.open(ASSET_CACHE).then((c) => c.put(request, copy)).catch(() => {})
            }
            return res
          }),
      )
      .catch(() => offlineResponse()),
  )
})

// ---------------------------------------------------------------------------
// Web Push — "your turn" / challenge pings, delivered even when the tab is shut.
// The send-push Edge Function posts a JSON payload {title, body, url, tag}.
// ---------------------------------------------------------------------------
self.addEventListener('push', (event) => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = {}
  }
  const title = data.title || 'Jordan Stand Tall'
  const options = {
    body: data.body || '',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    // Same tag collapses repeated pings for one match into a single bubble.
    tag: data.tag || 'mjg',
    renotify: true,
    data: { url: data.url || '/play' },
  }
  event.waitUntil(self.registration.showNotification(title, options))
})

// Tapping the notification focuses an open tab (and navigates it to the match)
// or opens a new one. Deep-links like /play/:matchId go straight to the game.
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = (event.notification.data && event.notification.data.url) || '/play'
  const full = new URL(target, self.location.origin).href
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (all) => {
      for (const client of all) {
        if ('focus' in client) {
          await client.focus()
          if ('navigate' in client && client.url !== full) {
            try {
              await client.navigate(full)
            } catch {
              /* cross-origin or detached — ignore */
            }
          }
          return
        }
      }
      if (self.clients.openWindow) await self.clients.openWindow(full)
    }),
  )
})
