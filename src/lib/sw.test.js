// Guards the one rule in public/sw.js that game reliability depends on:
// the offline service worker must NEVER answer a live Supabase read from cache.
//
// Until v4 it served every REST read stale-first, so each game's poll / reconnect
// re-read got the PREVIOUS answer — players saw different boards. These tests
// load the real worker file into a fake ServiceWorker scope and fire fetch
// events at it, so the rule can't quietly regress.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const SW_SOURCE = fs.readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8')
const SUPA = 'https://abcdefgh.supabase.co'
const ORIGIN = 'https://www.example.test'

const urlOf = (req) => (typeof req === 'string' ? req : req.url)

function fakeResponse(body, { type = 'cors', contentType = 'application/json', ok = true } = {}) {
  const res = {
    ok,
    type,
    body,
    headers: new Headers({ 'content-type': contentType }),
    clone: () => res,
  }
  return res
}

function loadWorker(fetchImpl) {
  const listeners = {}
  const store = new Map() // cache name -> Map(url -> response)
  const open = async (name) => {
    if (!store.has(name)) store.set(name, new Map())
    const m = store.get(name)
    return {
      match: async (req) => m.get(urlOf(req)),
      put: async (req, res) => void m.set(urlOf(req), res),
      add: async () => {},
      keys: async () => [...m.keys()],
    }
  }
  const caches = {
    open,
    match: async (req) => {
      for (const m of store.values()) if (m.has(urlOf(req))) return m.get(urlOf(req))
      return undefined
    },
    keys: async () => [...store.keys()],
    delete: async (k) => store.delete(k),
  }
  const calls = []
  const self = {
    addEventListener: (type, fn) => void (listeners[type] = fn),
    location: { origin: ORIGIN },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
    registration: {},
  }
  const fetch = (req) => {
    calls.push(urlOf(req))
    return fetchImpl(req)
  }
  vm.runInContext(SW_SOURCE, vm.createContext({ self, caches, fetch, URL, Response, Headers, Promise, console }))

  // Fire a fetch event; resolves to { handled, response }.
  const request = async (url, { mode = 'cors', method = 'GET' } = {}) => {
    let responded
    const event = { request: { url, method, mode }, respondWith: (p) => void (responded = p) }
    listeners.fetch(event)
    return { handled: responded !== undefined, response: responded ? await responded : undefined }
  }
  const cached = (suffix) => [...store.entries()].flatMap(([name, m]) => [...m.keys()].map((u) => `${name} ${u}`)).filter((k) => k.includes(suffix))
  // let fire-and-forget cache.put() chains settle
  const settle = () => new Promise((r) => setTimeout(r, 0))
  return { request, calls, cached, settle, store }
}

const LIVE_READS = [
  '/rest/v1/matches?select=*&id=eq.123',
  '/rest/v1/monopoly_rooms?select=*&id=eq.1',
  '/rest/v1/monopoly_players?select=*&room_id=eq.1',
  '/rest/v1/monopoly_properties?select=*&room_id=eq.1',
  '/rest/v1/mundass_rooms?select=*&id=eq.1',
  '/rest/v1/mundass_players?select=*&room_id=eq.1',
  '/rest/v1/draw_rooms?select=*&id=eq.1',
  '/rest/v1/draw_players?select=*&room_id=eq.1',
  '/rest/v1/profiles?select=*&id=eq.1',
  '/rest/v1/notifications?select=*',
  '/rest/v1/leaderboard?select=*',
  '/rest/v1/game_stats?select=*',
  '/rest/v1/trivia_public?select=*',
  '/rest/v1/rpc/live_game_counts',
  '/auth/v1/user',
  '/functions/v1/discord-stats',
]

test('live game / member reads are never intercepted or cached', async () => {
  const sw = loadWorker(async () => fakeResponse('[]'))
  for (const path of LIVE_READS) {
    const { handled } = await sw.request(SUPA + path)
    assert.equal(handled, false, `${path} must go straight to the network`)
  }
  await sw.settle()
  assert.deepEqual(sw.calls, [], 'the worker must not fetch these itself')
  assert.deepEqual(sw.cached('supabase.co'), [], 'nothing from Supabase may be stored')
})

test('a lookalike table name is not treated as a directory table', async () => {
  const sw = loadWorker(async () => fakeResponse('[]'))
  for (const path of ['/rest/v1/emergency_numbers_private', '/rest/v1/rpc/emergency_numbers', '/rest/v1/tourism_spots/extra']) {
    const { handled } = await sw.request(SUPA + path)
    assert.equal(handled, false, path)
  }
  const elsewhere = await sw.request('https://evil.example/rest/v1/emergency_numbers')
  assert.equal(elsewhere.handled, false, 'only *.supabase.co counts')
})

test('public directory reads work offline after one online visit', async () => {
  let online = true
  let version = 1
  const sw = loadWorker(async () => {
    if (!online) throw new TypeError('Failed to fetch')
    return fakeResponse(`v${version}`)
  })
  for (const table of ['emergency_numbers', 'gov_services', 'tourism_spots']) {
    const url = `${SUPA}/rest/v1/${table}?select=*&order=sort.asc`
    const first = await sw.request(url)
    assert.equal(first.handled, true, `${table} is handled`)
    assert.equal(first.response.body, 'v1')
    await sw.settle()
    assert.equal(sw.cached(table).length, 1, `${table} stored for offline`)

    online = false
    const offline = await sw.request(url)
    assert.equal(offline.response.body, 'v1', `${table} still opens with no signal`)
    online = true
  }
})

test('non-GET requests are left alone', async () => {
  const sw = loadWorker(async () => fakeResponse('{}'))
  const { handled } = await sw.request(`${SUPA}/rest/v1/emergency_numbers`, { method: 'POST' })
  assert.equal(handled, false)
})

test('a missing script answered with the HTML page is not cached as that script', async () => {
  const sw = loadWorker(async (req) =>
    urlOf(req).includes('Old-')
      ? fakeResponse('<!doctype html>', { type: 'basic', contentType: 'text/html; charset=utf-8' })
      : fakeResponse('export default 1', { type: 'basic', contentType: 'text/javascript' }),
  )
  await sw.request(`${ORIGIN}/assets/Old-abc123.js`, { mode: 'cors' })
  await sw.request(`${ORIGIN}/assets/Lobby-def456.js`, { mode: 'cors' })
  await sw.settle()
  assert.deepEqual(sw.cached('Old-abc123.js'), [], 'the HTML fallback must not be stored under the script URL')
  assert.equal(sw.cached('Lobby-def456.js').length, 1, 'a real script is still cached')
})
