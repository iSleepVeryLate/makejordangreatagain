// First-party crash / failed-action reporting.
//
// Before this, nothing recorded what went wrong on a game night. reportEvent()
// writes one small row through the log_client_event RPC (migration 0025): the
// kind of event, the error text, the page, which game, phone vs computer, the
// language and the build. No third-party service, no cookies, nothing a user
// typed. It is strictly best-effort — it can never throw, block, or break a page.
import { supabase, isSupabaseConfigured } from './supabaseClient.js'

/* global __BUILD_ID__ */
const BUILD = typeof __BUILD_ID__ !== 'undefined' ? __BUILD_ID__ : 'dev'

const MAX_PER_PAGE_LOAD = 25 // hard ceiling for one tab's lifetime
const DEDUPE_MS = 30000 // identical event within this window is dropped
let sent = 0
const recent = new Map()

// Noise that says nothing about our code.
const IGNORE = [
  /ResizeObserver loop/i,
  /^Script error\.?$/i, // cross-origin script (usually a browser extension)
  /AbortError|The user aborted a request|signal is aborted/i,
  /extension:\/\//i,
]

function gameFromPath(path) {
  if (path.startsWith('/monopoly')) return 'monopoly'
  if (path.startsWith('/mundass')) return 'mundass'
  if (path.startsWith('/draw')) return 'draw'
  if (path.startsWith('/play/')) return 'match'
  return null
}

function device() {
  try {
    const coarse = window.matchMedia?.('(pointer: coarse)').matches
    const short = Math.min(window.screen?.width || 9999, window.screen?.height || 9999)
    if (coarse && short <= 600) return 'phone'
    if (coarse) return 'tablet'
    return 'computer'
  } catch {
    return 'unknown'
  }
}

// Room / match ids are random uuids, not personal — but keep paths short and
// uniform so identical problems group together.
function cleanPath(path) {
  return String(path || '').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':id').slice(0, 80)
}

export function reportEvent(kind, message, context = {}) {
  try {
    if (!isSupabaseConfigured || import.meta.env.DEV) return
    const msg = String(message ?? '').slice(0, 600)
    if (IGNORE.some((re) => re.test(msg))) return
    if (sent >= MAX_PER_PAGE_LOAD) return

    const key = `${kind}|${msg}`
    const now = Date.now()
    if (now - (recent.get(key) || 0) < DEDUPE_MS) return
    recent.set(key, now)
    sent += 1

    const path = window.location?.pathname || ''
    const ctx = {
      host: window.location?.hostname || null, // tells real visitors from local test runs
      path: cleanPath(path),
      game: gameFromPath(path),
      device: device(),
      lang: document.documentElement?.lang || null,
      online: typeof navigator !== 'undefined' ? navigator.onLine : null,
      hidden: typeof document !== 'undefined' ? document.hidden : null,
      build: BUILD,
      ...context,
    }
    // .then(ok, err) — the supabase builder is a thenable with no .catch.
    supabase.rpc('log_client_event', { p_kind: kind, p_message: msg, p_context: ctx }).then(
      () => {},
      () => {},
    )
  } catch {
    /* reporting must never throw */
  }
}

// A game action came back as an error (or was dropped). `game` and `action` say
// which button; `code` is the short reason ('timeout', 'conflict', a server code…).
export function reportActionFailure(game, action, code, extra = {}) {
  reportEvent('action_failed', `${game}:${action}:${code}`.slice(0, 200), { game, action, code, ...extra })
}

let installed = false
export function installGlobalReporting() {
  if (installed || typeof window === 'undefined') return
  installed = true
  window.addEventListener('error', (e) => {
    // Resource load failures (img/script tags) arrive here with no message.
    if (!e?.message) return
    reportEvent('unhandled', e.message, {
      where: `${String(e.filename || '').split('/').pop()}:${e.lineno || 0}`,
    })
  })
  window.addEventListener('unhandledrejection', (e) => {
    const r = e?.reason
    reportEvent('unhandled', r?.message || String(r ?? 'unhandled rejection'), { rejection: true })
  })
}
