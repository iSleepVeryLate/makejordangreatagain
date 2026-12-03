// Recover a tab that was left open across a deploy.
//
// Every build renames its JS/CSS files. A tab loaded before a deploy still
// holds the OLD names, so the first time it lazy-loads a page it hasn't visited
// yet, that file no longer exists and the import fails — the visitor used to get
// "Something went wrong" until they thought to refresh. One reload fixes it (the
// HTML is fetched network-first, so it comes back with the new names).
//
// Guarded to a single automatic reload per minute so a genuinely broken deploy
// can never put a tab into a reload loop; after that the normal error screen
// (with its manual Reload button) shows.
const KEY = 'jst:stale-reload'
const WINDOW_MS = 60000

const STALE_RE = new RegExp(
  [
    'Failed to fetch dynamically imported module', // Chrome / Edge
    'error loading dynamically imported module', // Firefox
    'Importing a module script failed', // Safari
    'Unable to preload CSS', // Vite's own preload helper
    'is not a valid JavaScript MIME type', // host answered a missing file with HTML
    'ChunkLoadError',
  ].join('|'),
  'i',
)

// Set the moment an automatic reload starts. While the page is on its way out,
// whatever else throws (a lazy import that resolved to nothing, a half-rendered
// route) is fallout from the same cause — callers show a spinner, not an error.
let reloading = false
export const reloadInProgress = () => reloading

export function isStaleChunkError(err) {
  return STALE_RE.test(String(err?.message || err || ''))
}

// Returns true if a reload was started (the caller should then render nothing).
export function reloadOnceForStaleChunk() {
  try {
    const last = Number(sessionStorage.getItem(KEY) || 0)
    if (Date.now() - last < WINDOW_MS) return false
    sessionStorage.setItem(KEY, String(Date.now()))
  } catch {
    return false // no sessionStorage → can't guard against a loop → don't auto-reload
  }
  reloading = true
  window.location.reload()
  return true
}

// True once, on the page load that follows an automatic reload — so the reload
// can be recorded. (Reporting it BEFORE reloading doesn't work: the browser
// cancels the request as the page unloads.)
export function consumeStaleReload() {
  try {
    const last = Number(sessionStorage.getItem(KEY) || 0)
    if (!last || Date.now() - last > 15000) return false
    if (sessionStorage.getItem(KEY + ':reported') === String(last)) return false
    sessionStorage.setItem(KEY + ':reported', String(last))
    return true
  } catch {
    return false
  }
}

export function installStaleChunkRecovery() {
  if (typeof window === 'undefined') return
  // Vite dispatches this when a lazy chunk (or its CSS/JS deps) fails to load.
  window.addEventListener('vite:preloadError', (event) => {
    if (reloadOnceForStaleChunk()) event.preventDefault()
  })
}
