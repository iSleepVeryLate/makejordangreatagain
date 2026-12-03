// Mundass with nobody's browser pushing the game, and with players vanishing.
//
//   1. A meeting is called and every robot then does NOTHING. Only the server
//      can move it from discussion to voting to the result and back to play.
//   2. A player presses Leave: they must be taken out of the game at once.
//   3. A player's phone goes silent: after the 2-minute seat hold they must be
//      taken out too (before, they stayed "alive" forever).
//   4. The mundass closes their tab: the game must end with the crew winning
//      (before, it could never end).
import { sleep, until, keepAlive } from '../lib/session.mjs'

export const title = 'Mundass: the server runs meetings, and players who leave are taken out of the game'
export const needs = 6

const LIMIT_S = 10

export async function run({ bots, report }) {
  const [host] = bots
  const mu = await host.rpc('mundass_create_room', { p_discussion_seconds: 15, p_voting_seconds: 15, p_kill_cooldown_seconds: 10, p_tasks_per_player: 2 })
  if (!report.ok('a 6-player Mundass game is set up', !mu.error, mu.error)) return
  const room = mu.data.id
  for (const p of bots.slice(1)) await p.rpc('mundass_join', { p_code: mu.data.code })
  const start = await host.fn('mundass-action', { room_id: room, action: 'start' })
  if (!report.ok('it starts', start.data?.room?.status === 'playing', start.error || start.data?.error)) return
  const roles = await Promise.all(bots.map(async (b) => (await b.rpc('mundass_me', { p_room: room })).data?.role))
  const mundass = bots[roles.indexOf('mundass')]
  const crew = bots.filter((_, i) => roles[i] === 'crew')
  const [caller, leaver, silent, ...staying] = crew
  const read = async () => (await host.client.from('mundass_rooms').select('*').eq('id', room).maybeSingle()).data
  const aliveOf = async (b) => (await read())?.state?.alive?.[b.id]

  // everyone has their tab open…
  const alive = [caller, leaver, mundass, ...staying].map((b) => keepAlive(b, 'mundass', room))
  await silent.rpc('room_beat', { p_system: 'mundass', p_room: room }) // …and this one's phone now goes quiet
  const quietSince = Date.now()

  try {
    // ---- 1. a meeting nobody pushes ----
    const meet = await caller.fn('mundass-action', { room_id: room, action: 'emergency' })
    report.ok('a meeting is called', !meet.error && !meet.data?.rejected, meet.error || meet.data?.error)
    report.note('…every robot now does nothing: only the server can move the meeting on…')
    let prev = await read()
    for (const [from, to] of [['discussion', 'voting'], ['voting', 'reveal'], ['reveal', 'back to play']]) {
      const deadline = prev?.state?.meeting?.endsAt
      const next = await until(async () => {
        const r = await read()
        const stage = r?.state?.meeting?.stage || (r?.state?.phase === 'playing' ? 'back to play' : r?.state?.phase)
        return stage !== from ? r : null
      }, { ms: 45000, every: 400 })
      const late = next ? (Date.parse(next.updated_at) - deadline) / 1000 : null
      report.ok(`the server moves the meeting from ${from} to ${to} within ${LIMIT_S} s of the deadline`, late !== null && late <= LIMIT_S,
        late === null ? 'it never moved (waited 45 s)' : `${late.toFixed(1)} s after the deadline`)
      if (!next) break
      prev = next
    }

    // ---- 2. pressing Leave ----
    const before = await read()
    if (before?.state?.phase === 'playing') {
      await leaver.fn('mundass-action', { room_id: room, action: 'leave' })
      await leaver.rpc('mundass_leave', { p_room: room })
      const after = await read()
      report.ok('a player who presses Leave is out of the game at once', after?.state?.alive?.[leaver.id] === false)
      report.ok('their unfinished tasks no longer count against the crew', after?.state?.tasksTotal < before.state.tasksTotal,
        `tasks needed: ${before.state.tasksTotal} → ${after?.state?.tasksTotal}`)
    } else {
      report.ok('the game is back in play after the meeting', false, `phase: ${before?.state?.phase}`)
    }

    // ---- 3. the silent phone ----
    report.ok('the silent player is still in the game inside the 2-minute hold', await aliveOf(silent) === true,
      `${Math.round((Date.now() - quietSince) / 1000)} s quiet`)
    const wait = quietSince + 122000 - Date.now()
    if (wait > 0) { report.note(`…waiting ${Math.round(wait / 1000)} s for the 2-minute seat hold to run out…`); await sleep(wait) }
    const removed = await until(async () => (await aliveOf(silent)) === false, { ms: 20000, every: 500 })
    report.ok('once the 2 minutes are up, the server takes the silent player out of the game', !!removed,
      removed ? `${Math.round((Date.now() - quietSince) / 1000)} s after going quiet` : 'still "alive" 20 s after the hold ran out')

    // ---- 4. the mundass closes their tab ----
    const mid = await read()
    report.ok('the game is still running', mid?.status === 'playing', mid?.status)
    await mundass.rpc('mundass_leave', { p_room: room }) // the seat is given up, nothing else is sent
    const ended = await until(async () => { const r = await read(); return r?.status === 'finished' ? r : null }, { ms: 20000, every: 500 })
    report.ok('when the mundass disappears the game ends, with the crew winning', ended?.winner === 'crew' || ended?.state?.winner === 'crew',
      ended ? `winner: ${ended.winner || ended.state?.winner}` : 'the game is still running 20 s later')
  } finally {
    alive.forEach((k) => k.stop())
  }
}
