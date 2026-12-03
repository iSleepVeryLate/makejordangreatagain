// The two-minute seat hold, in real time, against the live server.
//
// One robot "flips to another app": it checks in once and then goes quiet, the
// way a phone tab does when its owner opens Discord. Meanwhile the others keep
// checking in. We watch the clock:
//   -  45 s quiet: a two-player opponent must NOT be able to claim the win
//   - 100 s quiet: still seated at the Monopoly table
//   - 125 s quiet: the two-player opponent MAY now claim
//   - 135 s quiet: the Monopoly seat has been released
//   - then the robot comes back and gets its seat straight back
import { sleep, until, keepAlive } from '../lib/session.mjs'

export const title = 'Two-minute seat hold: quiet players keep their seat, and get it back on return'
export const needs = 4

export async function run({ bots: [a, b, c, d], report }) {
  // ---- a Monopoly game: a and c stay, b goes quiet ----
  const mo = await a.rpc('monopoly_create_room', { p_turn_seconds: 180 })
  if (!report.ok('a Monopoly game is set up', !mo.error, mo.error)) return
  for (const p of [b, c]) await p.rpc('monopoly_join', { p_code: mo.data.code })
  const start = await a.fn('monopoly-action', { room_id: mo.data.id, action: 'start' })
  if (!report.ok('it starts', start.data?.room?.status === 'playing', start.error)) return
  const seated = async (who) => ((await a.client.from('monopoly_players').select('is_present').eq('room_id', mo.data.id).eq('profile_id', who.id).maybeSingle()).data || {}).is_present

  // ---- a tic-tac-toe game: d (to move) goes quiet, a waits ----
  const ttt = await a.rpc('create_room', { p_game_type: 'tictactoe', p_is_private: true })
  await d.rpc('join_by_id', { p_match_id: ttt.data.id })
  const moved = await a.rpc('make_move', { p_match_id: ttt.data.id, p_move: { cell: 4 } })
  report.ok('a tic-tac-toe game is under way, and it is the other player\'s move', !moved.error, moved.error)

  const alive = [keepAlive(a, 'monopoly', mo.data.id), keepAlive(c, 'monopoly', mo.data.id), keepAlive(a, 'match', ttt.data.id)]
  // b and d check in once (their tab was open) and then go quiet
  const bBeat = await b.rpc('room_beat', { p_system: 'monopoly', p_room: mo.data.id })
  await d.rpc('room_beat', { p_system: 'match', p_room: ttt.data.id })
  report.ok('the check-in answers with the seat-hold length', bBeat.data?.ok === true && bBeat.data?.seat_hold_seconds === 120, bBeat.error || JSON.stringify(bBeat.data))
  const t0 = Date.now()
  const at = async (sec) => { const wait = t0 + sec * 1000 - Date.now(); if (wait > 0) await sleep(wait) }
  report.note('…two robots have gone quiet; watching the clock…')

  try {
    await at(45)
    const early = await a.rpc('claim_timeout', { p_match_id: ttt.data.id })
    report.ok('45 s quiet: the opponent CANNOT claim the win (this used to be allowed after 30 s)', !!early.error, early.error || 'THE WIN WAS CLAIMED')
    const grace = await a.rpc('match_grace_status', { p_match: ttt.data.id })
    report.ok('the waiting player is told the opponent is away, not that they can claim', grace.data?.opp_present === false && grace.data?.ready === false,
      grace.error || `opponent present: ${grace.data?.opp_present}, can claim: ${grace.data?.ready}`)

    await at(100)
    report.ok('100 s quiet: still seated at the Monopoly table (used to be dropped after 45 s)', await seated(b) === true)

    await at(126)
    const late = await a.rpc('claim_timeout', { p_match_id: ttt.data.id })
    report.ok('just past 2 minutes quiet: the opponent may now claim the win', !late.error && late.data?.status === 'finished' && late.data?.winner === a.id, late.error)

    await at(134)
    const released = await until(async () => (await seated(b)) === false, { ms: 12000, every: 500 })
    report.ok('just past 2 minutes quiet: the Monopoly seat is released', !!released, `${Math.round((Date.now() - t0) / 1000)} s after going quiet`)
    report.ok('the players who stayed are still seated', await seated(a) === true && await seated(c) === true)

    // ---- the phone comes back ----
    const back = await b.rpc('room_beat', { p_system: 'monopoly', p_room: mo.data.id })
    report.ok('coming back restores the seat in one check-in', back.data?.restored === true && await seated(b) === true, back.error || JSON.stringify(back.data))
    const again = await b.rpc('room_beat', { p_system: 'monopoly', p_room: mo.data.id })
    report.ok('a second check-in changes nothing', again.data?.ok === true && again.data?.restored === false)

    // ---- an outsider cannot hold or take a seat by checking in ----
    const outsider = await d.rpc('room_beat', { p_system: 'monopoly', p_room: mo.data.id })
    report.ok('someone not in the game cannot check in to it', outsider.data?.ok === false, JSON.stringify(outsider.data))
  } finally {
    alive.forEach((k) => k.stop())
  }
}
