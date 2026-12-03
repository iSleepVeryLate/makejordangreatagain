import { useEffect } from 'react'
import { supabase } from '../lib/supabaseClient.js'
import { noteServerTime } from '../lib/sync/serverClock.js'

// "I am still here" check-in, shared by every room hook.
//
// Calls room_beat() (migration 0031) on a coarse interval. The server uses the
// time of the last check-in for two different things:
//   * CONNECTED — checked in within ~45 s: "the other player is actually there".
//   * SEATED    — the player still holds their seat. A seat is only given up by
//     pressing Leave, or after 2 minutes of silence; and ANY check-in from a
//     member gives the seat straight back. (Before 0031 a seat was dropped after
//     45 s and nothing ever restored it — flipping to the Discord app for a
//     minute quietly removed you from the game.)
//
// This runs ALONGSIDE Supabase Presence (which drives instant in-room UI).
//
// Check-ins stop while the tab is hidden: phones freeze background tabs anyway,
// and a tab that stays away SHOULD eventually lose its seat. Two details make
// the 2 minutes fair:
//   * one last check-in is sent as the tab goes into the background, so the
//     clock starts from the moment the player actually left, not from up to 20 s
//     earlier;
//   * a returning tab checks in immediately (visibility / online), before the
//     next interval tick.
// Errors are swallowed: a missed check-in must never toast or eject a player.
// (supabase.rpc() is a thenable with no .catch — use .then(ok, err).)
const BEAT_MS = 20000

// Flips to true if room_beat is not deployed (code ahead of the database);
// room_heartbeat is the older name and is kept as an alias on the server.
let legacy = false

function checkIn(system, roomId) {
  const args = { p_system: system, p_room: roomId }
  const sentAt = Date.now()
  supabase.rpc(legacy ? 'room_heartbeat' : 'room_beat', args).then(
    ({ data, error }) => {
      // room_beat answers with the server's time: that round trip is what keeps
      // every player's countdown in step (src/lib/sync/serverClock.js).
      if (!error && data?.server_now) noteServerTime(data.server_now, sentAt, Date.now())
      if (!error || legacy) return
      const missing = error.code === 'PGRST202' || error.code === '42883' || /could not find the function/i.test(error.message || '')
      if (missing) {
        legacy = true
        supabase.rpc('room_heartbeat', args).then(() => {}, () => {})
      }
    },
    () => {},
  )
}

export function useHeartbeat(system, roomId, enabled = true) {
  useEffect(() => {
    if (!enabled || !roomId || !system) return undefined

    const beat = () => {
      if (typeof document !== 'undefined' && document.hidden) return
      checkIn(system, roomId)
    }
    // Sent even though the tab is (about to be) hidden — see the note above.
    const farewell = () => checkIn(system, roomId)

    beat() // assert liveness immediately on mount
    const iv = setInterval(beat, BEAT_MS)
    const onVisibility = () => { if (document.hidden) farewell(); else beat() }
    const onOnline = () => beat()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', farewell)
    window.addEventListener('online', onOnline)

    return () => {
      clearInterval(iv)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', farewell)
      window.removeEventListener('online', onOnline)
    }
  }, [system, roomId, enabled])
}
