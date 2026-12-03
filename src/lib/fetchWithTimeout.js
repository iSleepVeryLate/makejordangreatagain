// Every request to the server gives up after a fixed time.
//
// The browser's own fetch has no time limit: on a bad connection a request can
// sit unanswered for minutes. The games put a "busy" lock on their buttons while
// an action is in flight, so an unanswered request meant a dead button — the
// "it gets stuck" report — with no message and no way out but a refresh.
//
// Wrapping fetch here covers every Supabase call at once (table reads, RPCs, Edge
// Functions, auth): after REQUEST_TIMEOUT_MS the request is aborted, the caller's
// normal error path runs, the lock is released and the player is told what
// happened. A caller that passes its own AbortSignal keeps full control.
export const REQUEST_TIMEOUT_MS = 12000

function timeoutError() {
  const message = 'The server took too long to answer'
  if (typeof DOMException === 'function') return new DOMException(message, 'TimeoutError')
  return Object.assign(new Error(message), { name: 'TimeoutError' })
}

export function makeFetchWithTimeout(baseFetch, ms = REQUEST_TIMEOUT_MS) {
  return function fetchWithTimeout(input, init) {
    if (init && init.signal) return baseFetch(input, init)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(timeoutError()), ms)
    return baseFetch(input, { ...(init || {}), signal: controller.signal }).finally(() => clearTimeout(timer))
  }
}

// Does this error (object or text) mean "the request never got an answer"?
// Covers our timeout plus the browsers' various wordings for a dropped connection.
const NO_ANSWER_RE = new RegExp(
  [
    'TimeoutError', 'took too long', 'AbortError', 'signal is aborted', 'aborted',
    'Failed to fetch', 'NetworkError', 'Load failed', 'network error', 'fetch failed',
    'FunctionsFetchError', 'Failed to send a request',
  ].join('|'),
  'i',
)
export function isNoAnswerError(err) {
  if (!err) return false
  const text = typeof err === 'string' ? err : `${err.name || ''} ${err.message || ''} ${err.details || ''}`
  return NO_ANSWER_RE.test(text)
}
