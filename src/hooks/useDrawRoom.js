import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabaseClient.js'
import { reportActionFailure } from '../lib/report.js'
import { useAuth } from '../context/AuthContext.jsx'
import { useHeartbeat } from './useHeartbeat.js'
import { isOlder, latestOnly } from '../lib/sync/seqGate.js'
import { serverNow, seedFromRowTimestamp } from '../lib/sync/serverClock.js'

// Real-time sync for a Draw & Guess room. Mirrors useMatch.js's transport (row
// subscription + a safety-net poll + presence) but for an N-player room, and adds
// two things the 1v1 games don't need:
//
//   1. A second, EPHEMERAL realtime BROADCAST channel for drawing strokes + chat.
//      These are high-frequency and worthless once seen, so they never touch
//      Postgres. All messages use a single broadcast event name ('draw') with the
//      kind in the payload (.t), so components can register before subscribe and
//      still fan out by type.
//
//   2. A timer driver: a 1s tick that calls the idempotent draw_advance() RPC
//      once the SERVER's clock passes phase_ends_at. Any player's screen may do
//      this (the server re-checks the deadline and the row lock makes concurrent
//      calls safe), and the server's own 5-second timer does it too if no screen
//      does (migration 0029).
//
// Three rules keep every player looking at the same game (migration 0033):
//   * never go backwards — a room row older than the one on screen is ignored
//     (draw_rooms.seq), and a slow player-list read never replaces a newer one;
//   * one clock — deadlines are compared with the server's time, not the phone's;
//   * a link is a way in — opening a room you are not in joins it (draw_enter),
//     even after the game has started.

const PLAYER_SEL = '*, profile:profiles(id,username,global_name,avatar_url)'
const POLL_MS = 4000
const HEARTBEAT = 3 // when 'live', only reconcile every 3rd tick (~12s)

export function useDrawRoom(roomId) {
  const { profile } = useAuth()
  const myId = profile?.id

  // Server presence heartbeat → lets the sweep reap players who vanish without
  // calling draw_leave (so host-migration + "all present guessed" stay honest).
  useHeartbeat('draw', roomId, !!roomId && !!myId)

  const [room, setRoom] = useState(null)
  const [players, setPlayers] = useState([])
  const [online, setOnline] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [connState, setConnState] = useState('connecting')

  const roomRef = useRef(null)
  const connRef = useRef('connecting')
  const bcastRef = useRef(null) // the broadcast channel
  const listenersRef = useRef(new Set()) // inbound broadcast handlers
  // the deadline we last asked the server to act on, and when we asked
  const pumpRef = useRef({ deadline: null, at: 0, busy: false })
  const playersGate = useRef(latestOnly())
  const enterTriedRef = useRef(false)

  const setConn = useCallback((s) => {
    connRef.current = s
    setConnState(s)
  }, [])

  const applyRoom = useCallback((row) => {
    if (!row) return
    seedFromRowTimestamp(row.updated_at)
    setRoom((prev) => {
      if (isOlder(prev, row)) return prev // an older picture of the game: ignore it
      const next = { ...(prev || {}), ...row }
      roomRef.current = next
      return next
    })
  }, [])

  const fetchPlayers = useCallback(async () => {
    const ticket = playersGate.current.ticket()
    const { data } = await supabase
      .from('draw_players')
      .select(PLAYER_SEL)
      .eq('room_id', roomId)
      .order('joined_at', { ascending: true })
    // a slow read that lands after a newer one must not put the scores back
    if (data && playersGate.current.accept(ticket)) setPlayers(data)
  }, [roomId])

  const fetchRoom = useCallback(
    async ({ silent = false } = {}) => {
      const { data, error: err } = await supabase
        .from('draw_rooms')
        .select('*')
        .eq('id', roomId)
        .maybeSingle()
      if (err) {
        if (!silent) {
          setError(err.message)
          setLoading(false)
        }
        return
      }
      if (!data) {
        // A room I am not in is invisible to me once its game has started. If I
        // got here by a link, the link is my way in: ask to enter (once), then
        // read again. The reason for a refusal is shown in the player's language.
        if (!roomRef.current && myId && !enterTriedRef.current) {
          enterTriedRef.current = true
          const { data: entry, error: enterErr } = await supabase.rpc('draw_enter', { p_room: roomId })
          if (!enterErr && entry?.ok) {
            const again = await supabase.from('draw_rooms').select('*').eq('id', roomId).maybeSingle()
            if (again.data) {
              applyRoom(again.data)
              fetchPlayers()
              setError('')
              setLoading(false)
              return
            }
          }
          setError(entry?.reason || 'not_found') // 'full' | 'ended' | 'not_found'
          setLoading(false)
          return
        }
        if (!silent && !roomRef.current) {
          setError('not_found')
          setLoading(false)
        }
        return
      }
      applyRoom(data) // goes through the never-go-backwards check
      if (!silent) setLoading(false)
    },
    [roomId, myId, applyRoom, fetchPlayers],
  )

  const refetch = useCallback(async () => {
    await Promise.all([fetchRoom({ silent: true }), fetchPlayers()])
  }, [fetchRoom, fetchPlayers])

  // ---- broadcast API exposed to the canvas + guess panel ----
  const sendBroadcast = useCallback((payload) => {
    bcastRef.current?.send({ type: 'broadcast', event: 'draw', payload })
  }, [])
  const onMessage = useCallback((fn) => {
    listenersRef.current.add(fn)
    return () => listenersRef.current.delete(fn)
  }, [])

  // ---- data channel: row + player changes, presence ----
  useEffect(() => {
    if (!roomId) return
    setLoading(true)
    setConn('connecting')
    roomRef.current = null
    setRoom(null)
    setError('')
    pumpRef.current = { deadline: null, at: 0, busy: false }
    enterTriedRef.current = false
    fetchRoom()
    fetchPlayers()

    let debounce
    const refreshPlayers = () => {
      clearTimeout(debounce)
      debounce = setTimeout(fetchPlayers, 250)
    }

    const ch = supabase.channel(`draw-room:${roomId}`, {
      config: { presence: { key: myId || 'anon' } },
    })
    ch.on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'draw_rooms', filter: `id=eq.${roomId}` },
      (payload) => applyRoom(payload.new),
    )
    ch.on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'draw_players', filter: `room_id=eq.${roomId}` },
      refreshPlayers,
    )
    ch.on('presence', { event: 'sync' }, () => setOnline(Object.keys(ch.presenceState())))
    ch.subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        setConn('live')
        refetch()
        ch.track({ at: new Date().toISOString() })
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        setConn('reconnecting')
      }
    })

    // ---- broadcast channel: strokes + chat (ephemeral, never persisted) ----
    const bc = supabase.channel(`draw:${roomId}`, { config: { broadcast: { self: false } } })
    bc.on('broadcast', { event: 'draw' }, ({ payload }) => {
      listenersRef.current.forEach((fn) => fn(payload))
    })
    bc.subscribe()
    bcastRef.current = bc

    // ---- safety-net poll + timer driver ----
    let ticks = 0
    const tick = () => {
      if (typeof document !== 'undefined' && document.hidden) return
      // reconcile cadence
      ticks += 1
      if (!(connRef.current === 'live' && ticks % HEARTBEAT !== 0)) refetch()
    }
    const interval = setInterval(tick, POLL_MS)

    // 1s tick purely to pump the deadline-driven state machine. Uses the SERVER's
    // clock. Asks again if the game has not moved on a moment later: the old code
    // marked a deadline "done" before asking and never retried, so one failed
    // request (or a phone clock a few seconds fast) froze the phase.
    const driver = setInterval(() => {
      const r = roomRef.current
      if (!r || r.status === 'finished' || !r.phase_ends_at) return
      if (!['choosing', 'drawing', 'reveal'].includes(r.phase)) return
      const now = serverNow()
      if (now < new Date(r.phase_ends_at).getTime()) return
      const pump = pumpRef.current
      if (pump.busy) return
      if (pump.deadline === r.phase_ends_at && Date.now() - pump.at < 1500) return // just asked; give it a moment
      pumpRef.current = { deadline: r.phase_ends_at, at: Date.now(), busy: true }
      supabase.rpc('draw_advance', { p_room: roomId }).then(
        ({ data, error }) => {
          pumpRef.current.busy = false
          if (error) reportActionFailure('draw', 'advance', error.message)
          if (data) applyRoom(data)
        },
        () => {
          pumpRef.current.busy = false
          reportActionFailure('draw', 'advance', 'unreachable')
        },
      )
    }, 1000)

    const onVisible = () => {
      if (!document.hidden) refetch()
    }
    const onOnline = () => refetch()
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onOnline)

    return () => {
      clearTimeout(debounce)
      clearInterval(interval)
      clearInterval(driver)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onOnline)
      supabase.removeChannel(ch)
      supabase.removeChannel(bc)
      bcastRef.current = null
    }
  }, [roomId, myId, fetchRoom, fetchPlayers, refetch, applyRoom, setConn])

  return {
    room,
    players,
    online,
    loading,
    error,
    connState,
    myId,
    applyRoom,
    refetch,
    sendBroadcast,
    onMessage,
  }
}
