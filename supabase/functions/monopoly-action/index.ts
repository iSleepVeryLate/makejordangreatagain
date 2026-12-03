// =====================================================================
// Jordan Stand Tall — server-authoritative Jordan Monopoly action handler
// =====================================================================
//
// One Edge Function, dispatched on `action`. Every gameplay mutation flows here:
//   1. authenticate the JWT  → uid
//   2. monopoly_load(room)   → full state INCLUDING the secret deck order
//   3. pure JS engine        → compute the entire next state (server dice RNG)
//   4. monopoly_commit(...)   → apply atomically under a row lock + seq check
//   5. return the client-safe snapshot (no secrets)
//
// Dice (Math.random) and the secret deck never leave this function. A stale /
// duplicate / racing submit fails the seq check inside monopoly_commit and comes
// back tagged {conflict:true} → 409, and the client refetches.
//
// Deploy:  supabase functions deploy monopoly-action
// (SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY are injected.)

import { createClient } from 'npm:@supabase/supabase-js@2'
import { reduce } from '../_shared/monopolyEngine.ts'
import { commitWithRetry } from '../_shared/commitRetry.ts'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

const d6 = () => 1 + Math.floor(Math.random() * 6)
const rollDice = (): [number, number] => [d6(), d6()]

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  const t0 = Date.now()
  try {
    const url = Deno.env.get('SUPABASE_URL')!
    const anon = Deno.env.get('SUPABASE_ANON_KEY')!
    const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

    const body = await req.json().catch(() => null)
    const roomId = body?.room_id
    const action = body?.action
    if (!roomId || !action) return json({ error: 'Missing room_id or action' }, 400)

    // Server-driven deadline pump (pump_monopoly_deadlines, migration 0017): a cron
    // session has no JWT, so it authenticates with a shared secret instead. This path
    // may ONLY drive 'tick' — the engine's tick is membership-exempt (monopolyEngine
    // reduce: `!w.player(id) && a !== 'tick'`) and ignores uid (doTick uses the
    // current seat), so a sentinel uid is safe. Any other action still needs a real JWT.
    const tickSecret = req.headers.get('x-tick-secret')
    const isServerTick =
      body?.server_tick === true &&
      action === 'tick' &&
      !!tickSecret &&
      tickSecret === Deno.env.get('TICK_SECRET')

    let uid: string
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

    // 1) load full state (incl. secret deck order)
    const { data: state, error: loadErr } = await admin.rpc('monopoly_load', { p_room: roomId })
    if (loadErr) return json({ error: loadErr.message }, 500)
    if (!state?.room) return json({ error: 'Game not found' }, 404)

    // warm-up ping: lets the client wake the function on room entry with no effect
    if (action === 'ping') return json({ ok: true })

    // 2) run the pure engine and 3) commit with the optimistic seq lock — redoing
    // the whole thing against fresh state if another action got in first (see
    // _shared/commitRetry.ts). A deadline tick / start is never redone: losing
    // that race means someone else already did the work.
    type Snap = { room: unknown; players: unknown; properties: unknown; secrets?: unknown }
    const res = await commitWithRetry<Snap, Record<string, unknown>>({
      first: state,
      load: async () => {
        const { data, error } = await admin.rpc('monopoly_load', { p_room: roomId })
        if (error) throw new Error(error.message)
        return data?.room ? data : null
      },
      step: (st) => {
        const result = reduce(st as Parameters<typeof reduce>[0], body, { uid, now: Date.now(), roll: rollDice })
        if ('error' in result) {
          // Expected, user-correctable rule rejection (e.g. "Not your turn", "Not
          // enough cash") — NOT an HTTP error. A 4xx here makes the browser print a
          // red console line in every player's tab during normal play. Return 200
          // with a `rejected` flag plus the current snapshot so the client can show
          // the reason AND resync any state that had drifted.
          return { reply: { rejected: true, error: result.error, room: st.room, players: st.players, properties: st.properties } }
        }
        if ('noop' in result) {
          // nothing to do (e.g. a tick before the deadline) — current state, no write
          return { reply: { room: st.room, players: st.players, properties: st.properties } }
        }
        // deno-lint-ignore no-explicit-any
        return { expectedSeq: (st.room as any).seq, patch: result.patch }
      },
      commit: async (expectedSeq, patch) => {
        const { data, error } = await admin.rpc('monopoly_commit', { p_room: roomId, p_expected_seq: expectedSeq, p_patch: patch })
        if (error) throw new Error(error.message)
        return data
      },
      retry: action !== 'tick' && action !== 'start',
    })

    if (res.outcome === 'gone') return json({ error: 'Game not found' }, 404)
    const outcome = res.outcome === 'reply' ? (res.body?.rejected ? 'error' : 'noop') : res.outcome
    console.log(JSON.stringify({
      fn: 'monopoly-action', action, room: roomId, uid, outcome,
      error: res.body?.rejected ? res.body.error : undefined, attempts: res.attempts, ms: Date.now() - t0,
    }))
    // 'conflict' can still reach here for a tick/start, or for an action beaten
    // on every attempt: the body is the latest snapshot with conflict:true, which
    // the client reconciles from (and, for a player's action, re-sends once).
    return json(res.body)
  } catch (e) {
    console.log(JSON.stringify({ fn: 'monopoly-action', outcome: 'throw', error: String((e as Error)?.message || e) }))
    return json({ error: String((e as Error)?.message || e) }, 500)
  }
})
