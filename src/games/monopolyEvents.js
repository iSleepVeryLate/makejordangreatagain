// Which entries in the Monopoly game log are NEW since the screen last looked?
//
// The server keeps only the latest 40 log entries. The screen used to find new
// ones by counting — "everything after the first N" — which works until the log
// is full: from then on its length never changes, so nothing ever counted as
// new, and for the rest of the game there were no dice read-outs, no event
// sounds and no celebrations.
//
// Every entry is stamped with the server time of the action that wrote it (`ts`),
// and all entries from one action share one stamp, so "newer than the last stamp
// I have seen" is exact however long the game runs.

// The newest stamp in a log (0 for an empty one).
export function latestStamp(log) {
  let max = 0
  if (Array.isArray(log)) for (const e of log) if (e && e.ts > max) max = e.ts
  return max
}

// Entries newer than `sinceStamp`, in order. Returns { events, stamp } where
// `stamp` is what to remember for next time.
export function newLogEvents(log, sinceStamp = 0) {
  if (!Array.isArray(log) || !log.length) return { events: [], stamp: sinceStamp }
  const events = log.filter((e) => e && e.ts > sinceStamp)
  return { events, stamp: Math.max(sinceStamp, latestStamp(log)) }
}
