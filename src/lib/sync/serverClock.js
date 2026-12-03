// One shared answer to "what time is it on the server?".
//
// Game deadlines (a turn, a drawing round, a meeting stage) are set by the
// server's clock. A phone whose own clock is a few seconds out showed a
// different countdown from everyone else, and pushed the game on too early or
// too late. Each hook used to estimate the difference its own way (from when a
// row happened to ARRIVE, which is late whenever the network is), and Draw &
// Guess simply trusted the device clock.
//
// Here the estimate comes from real round trips: every check-in (room_beat,
// every 20 s) returns the server's time; we know when we asked and when the
// answer came back, so the server's clock at the midpoint is known to within
// half the round trip. The sample with the SHORTEST round trip of the last few
// is the most accurate one, so that is the one used.
const KEEP = 8
let samples = [] // [{ offset, rtt }]
let best = null

// Pure: the offset (server - device, ms) and round trip for one exchange.
export function sampleFrom(serverIso, sentAt, receivedAt) {
  const server = typeof serverIso === 'number' ? serverIso : Date.parse(serverIso)
  if (!Number.isFinite(server) || !(receivedAt >= sentAt)) return null
  return { offset: server - (sentAt + receivedAt) / 2, rtt: receivedAt - sentAt }
}

// Pure: of these samples, the one to trust.
export function pickBest(list) {
  let pick = null
  for (const s of list) if (s && (!pick || s.rtt < pick.rtt)) pick = s
  return pick
}

// Record an exchange with the server. Returns the offset now in use.
export function noteServerTime(serverIso, sentAt, receivedAt = Date.now()) {
  const s = sampleFrom(serverIso, sentAt, receivedAt)
  if (!s) return serverOffset()
  samples = [...samples, s].slice(-KEEP)
  best = pickBest(samples)
  return best.offset
}

// A rough first guess for before any check-in has come back: a timestamp the
// server stamped on a row we just received. Only used while nothing better exists.
export function seedFromRowTimestamp(serverIso, receivedAt = Date.now()) {
  if (best) return
  const server = Date.parse(serverIso)
  if (Number.isFinite(server)) best = { offset: server - receivedAt, rtt: Infinity }
}

export const serverOffset = () => (best ? best.offset : 0)
export const serverNow = () => Date.now() + serverOffset()
export const hasServerTime = () => !!best && Number.isFinite(best.rtt)

// test hook
export function _resetServerClock() {
  samples = []
  best = null
}
