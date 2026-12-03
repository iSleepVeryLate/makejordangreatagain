// المندس (Al-Mundass) — server-authoritative action handler.
// Deploy: supabase functions deploy mundass-action   (JWT verification stays ON)
//
// Same shape as monopoly-action: verify the caller's JWT, load the full room
// (including per-player secrets) via the service-role-only mundass_load RPC, run
// the pure engine, and commit through the seq-gated mundass_commit. Rule
// rejections and seq conflicts return 200 with a client-safe snapshot so
// browsers never log red 4xx during normal play.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4'
import { commitWithRetry } from '../_shared/commitRetry.ts'
import {
  applyAbsences,
  applyAction,
  startGame,
  MIN_PLAYERS,
  type Action,
  type Ctx,
  type PublicState,
  type Secret,
  type Settings,
} from '../_shared/mundassEngine.ts'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  })

// deno-lint-ignore no-explicit-any
function settingsOf(room: any): Settings {
  return {
    discussionSecs: room.discussion_seconds ?? 45,
    votingSecs: room.voting_seconds ?? 30,
    killCooldownSecs: room.kill_cooldown_seconds ?? 25,
    tasksPerPlayer: room.tasks_per_player ?? 4,
    // fair play: nobody "finishes" two tasks within 3 s (see mundassEngine Settings)
    taskMinGapSecs: 3,
  }
}

// deno-lint-ignore no-explicit-any
function buildPatch(state: PublicState, secrets: Record<string, Secret>): any {
  return {
    state,
    status: state.phase === 'ended' ? 'finished' : state.phase === 'lobby' ? 'lobby' : 'playing',
    winner: state.winner,
    phase_ends_at: state.meeting ? new Date(state.meeting.endsAt).toISOString() : null,
    secrets,
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  const t0 = Date.now()
  let outcome = 'error'
  let action = ''
  let roomId = ''
  let uid = ''
  let attempts = 1
  try {
    const body = await req.json().catch(() => ({}))
    roomId = body?.room_id || ''
    action = body?.action || ''
    if (!roomId || !action) return json({ error: 'room_id and action are required' }, 400)

    const url = Deno.env.get('SUPABASE_URL')!
    const anon = Deno.env.get('SUPABASE_ANON_KEY')!
    const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

    // Server-driven tick (pump_mundass_deadlines, migration 0032): the database's
    // 5-second timer has no user, so it authenticates with a shared secret
    // instead. This path may ONLY drive 'tick' — which advances an overdue
    // meeting stage and takes out players whose seat has lapsed, and never acts
    // "as" anyone. Every other action still needs a real signed-in member.
    const tickSecret = req.headers.get('x-tick-secret')
    const isServerTick =
      body?.server_tick === true &&
      action === 'tick' &&
      !!tickSecret &&
      tickSecret === Deno.env.get('TICK_SECRET')

    if (isServerTick) {
      uid = '00000000-0000-0000-0000-000000000000'
    } else {
      const authHeader = req.headers.get('Authorization') || ''
      const jwt = authHeader.replace('Bearer ', '').trim()
      if (!jwt) return json({ error: 'Not authenticated' }, 401)
      const userClient = createClient(url, anon, { global: { headers: { Authorization: authHeader } } })
      const { data: { user }, error: userErr } = await userClient.auth.getUser(jwt)
      if (userErr || !user) return json({ error: 'Not authenticated' }, 401)
      uid = user.id
    }

    const admin = createClient(url, service)
    const { data: snap, error: loadErr } = await admin.rpc('mundass_load', { p_room: roomId })
    if (loadErr) return json({ error: loadErr.message }, 500)
    if (!snap?.room) return json({ error: 'Game not found' }, 404)

    if (action === 'ping') {
      outcome = 'ok'
      return json({ ok: true })
    }

    const room = snap.room
    // deno-lint-ignore no-explicit-any
    const players: any[] = snap.players || []
    if (!isServerTick && !players.some((p) => p.profile_id === uid)) {
      outcome = 'rejected'
      return json({ rejected: true, error: 'not_in_room', room, players })
    }

    const expectedSeq = room.seq
    const settings = settingsOf(room)
    const now = Date.now()

    // ---- start: assigns secret roles + tasks (host-only, lobby-only) ----
    if (action === 'start') {
      if (room.host !== uid) {
        outcome = 'rejected'
        return json({ rejected: true, error: 'not_host', room, players })
      }
      if (room.status !== 'lobby') {
        outcome = 'rejected'
        return json({ rejected: true, error: 'already_started', room, players })
      }
      const ids = players.filter((p) => p.is_present).map((p) => p.profile_id)
      if (ids.length < MIN_PLAYERS) {
        outcome = 'rejected'
        return json({ rejected: true, error: 'not_enough_players', room, players })
      }
      const started = startGame(ids, settings, now, Math.random)
      const { data: committed, error: commitErr } = await admin.rpc('mundass_commit', {
        p_room: roomId,
        p_expected_seq: expectedSeq,
        p_patch: buildPatch(started.state, started.secrets),
      })
      if (commitErr) return json({ error: commitErr.message }, 500)
      outcome = committed?.conflict ? 'conflict' : 'ok'
      return json(committed)
    }

    // ---- everything else runs through the pure engine ----
    // The engine run + seq-gated commit are redone against FRESH state when
    // another action got in first (see _shared/commitRetry.ts). With 12-16
    // players, votes / finished tasks / reports constantly arrive in the same
    // instant; before this, all but the first were dropped. A tick is never
    // redone: losing that race means the stage already advanced.
    // deno-lint-ignore no-explicit-any
    const res = await commitWithRetry<any, Record<string, unknown>>({
      first: snap,
      load: async () => {
        const { data, error } = await admin.rpc('mundass_load', { p_room: roomId })
        if (error) throw new Error(error.message)
        return data?.room ? data : null
      },
      step: (st) => {
        const r = st.room
        // deno-lint-ignore no-explicit-any
        const ps: any[] = st.players || []
        if (!isServerTick && !ps.some((p) => p.profile_id === uid)) {
          return { reply: { rejected: true, error: 'not_in_room', room: r, players: ps } }
        }
        const ctx: Ctx = {
          state: r.state as PublicState,
          secrets: (st.secrets || {}) as Record<string, Secret>,
          settings: settingsOf(r),
          now: Date.now(),
          rand: Math.random,
        }
        // A tick (from the server's timer, or from any player's screen) also takes
        // out of the game anyone whose seat is gone but who is still "alive": they
        // pressed Leave, or went silent past the 2-minute seat hold. Without this
        // a closed tab stayed alive forever and the game could not finish.
        let leftChanged = false
        if (action === 'tick') {
          const absent = ps.filter((p) => p.is_present === false).map((p) => p.profile_id as string)
          leftChanged = applyAbsences(ctx, absent)
        }
        const result = applyAction(ctx, uid, { type: action, ...body } as Action)
        if (!result.ok) {
          // (a tick on a game that the absences just ended reports game_over: the end still has to be saved)
          if (leftChanged) return { expectedSeq: r.seq, patch: buildPatch(ctx.state, ctx.secrets) }
          return { reply: { rejected: true, error: result.error, room: r, players: ps } }
        }
        if (!result.changed && !leftChanged) return { reply: { room: r, players: ps } }
        return { expectedSeq: r.seq, patch: buildPatch(ctx.state, ctx.secrets) }
      },
      commit: async (seq, patch) => {
        const { data, error } = await admin.rpc('mundass_commit', { p_room: roomId, p_expected_seq: seq, p_patch: patch })
        if (error) throw new Error(error.message)
        return data
      },
      retry: action !== 'tick',
    })
    attempts = res.attempts
    if (res.outcome === 'gone') return json({ error: 'Game not found' }, 404)
    outcome = res.outcome === 'reply' ? (res.body?.rejected ? 'rejected' : 'noop') : res.outcome
    return json(res.body)
  } catch (e) {
    return json({ error: (e as Error)?.message || 'Unexpected error' }, 500)
  } finally {
    console.log(JSON.stringify({
      fn: 'mundass-action', action, room: roomId, uid, outcome, attempts, ms: Date.now() - t0,
    }))
  }
})
