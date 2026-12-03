// Two-player games, end to end through the same calls a member's browser makes:
// the invite link seats a friend, a whole game is played, both screens agree,
// and nothing a robot does is visible to real members.
import { until, watchRow } from '../lib/session.mjs'

export const title = 'Two-player game: invite link, a full game, both screens agree'
export const needs = 3

const readMatch = async (bot, id) => (await bot.client.from('matches').select('*').eq('id', id).maybeSingle()).data

export async function run({ bots: [host, guest, third], botIds, report }) {
  // ---- the invite link ----
  const made = await host.rpc('create_room', { p_game_type: 'tictactoe', p_is_private: true })
  if (!report.ok('host opens a private room', !made.error && made.data?.status === 'waiting', made.error)) return
  const id = made.data.id

  report.ok('the friend cannot see the room just by reading it', (await readMatch(guest, id)) === null)

  // The host's screen relies on a live update to notice the friend arriving.
  const watch = await watchRow(host, { channel: `match:${id}`, table: 'matches', filter: `id=eq.${id}` })
  const hostEvents = watch.events
  report.ok('host is listening for live updates', watch.ready)

  const joined = await guest.rpc('join_by_id', { p_match_id: id })
  report.ok('following the invite link seats the friend and starts the game',
    !joined.error && joined.data?.status === 'active' && joined.data?.player2 === guest.id, joined.error)

  const joinedAt = Date.now()
  const sawJoin = await until(() => hostEvents.find((e) => e.row.status === 'active'), { ms: 6000, every: 25 })
  report.ok('the host is told live that the friend arrived', !!sawJoin, sawJoin ? `${sawJoin.at - joinedAt} ms later` : 'no live update within 6 s')

  const again = await guest.rpc('join_by_id', { p_match_id: id })
  report.ok('opening the link a second time is harmless', !again.error && again.data?.player2 === guest.id, again.error)

  const stranger = await third.rpc('join_by_id', { p_match_id: id })
  report.ok('a third person is turned away cleanly', /Room not available/.test(stranger.error || ''), stranger.error || 'was let in')

  // ---- a whole game: host takes the top row ----
  const early = await guest.rpc('make_move', { p_match_id: id, p_move: { cell: 4 } })
  report.ok('moving out of turn is refused', !!early.error, early.error || 'was accepted')

  const script = [[host, 0], [guest, 3], [host, 1], [guest, 4], [host, 2]]
  let step = 0
  let inStep = true
  for (const [mover, cell] of script) {
    step++
    const other = mover === host ? guest : host
    let res
    if (step === 3) {
      // double tap: the same move sent twice in the same instant
      const [a, b] = await Promise.all([
        mover.rpc('make_move', { p_match_id: id, p_move: { cell } }),
        mover.rpc('make_move', { p_match_id: id, p_move: { cell } }),
      ])
      report.ok('a double tap counts once', [a, b].filter((r) => !r.error).length === 1,
        `${[a, b].filter((r) => !r.error).length} of 2 accepted`)
      res = a.error ? b : a
    } else {
      res = await mover.rpc('make_move', { p_match_id: id, p_move: { cell } })
    }
    if (res.error) { report.ok(`move ${step} is accepted`, false, res.error); inStep = false; break }
    const seen = await until(async () => {
      const row = await readMatch(other, id)
      return row && row.move_count === step ? row : null
    }, { ms: 5000 })
    if (!seen) { inStep = false; report.ok(`after move ${step} the other player sees it`, false, 'still on the old board after 5 s'); break }
  }
  report.ok('all five moves reached the other player', inStep)

  const [h, g] = [await readMatch(host, id), await readMatch(guest, id)]
  report.ok('the game ended with the host winning', h?.status === 'finished' && h?.winner === host.id, `${h?.status}`)
  report.ok('both players see exactly the same finished game',
    !!h && !!g && JSON.stringify(h.board_state) === JSON.stringify(g.board_state) && h.move_count === g.move_count && h.winner === g.winner)
  // join + 5 moves = 6 changes; live updates trail the server by a few hundred ms
  await until(() => hostEvents.length >= 6, { ms: 5000, every: 50 })
  report.ok('the host received a live update for every change', hostEvents.length >= 6, `${hostEvents.length} of 6`)
  await watch.close()

  const late = await guest.rpc('make_move', { p_match_id: id, p_move: { cell: 8 } })
  report.ok('a move after the game is over is refused', !!late.error, late.error || 'was accepted')

  // ---- robots stay out of members' sight ----
  const { data: board } = await guest.client.from('leaderboard').select('profile_id').eq('game_type', 'tictactoe')
  report.ok('robots are not on the leaderboard', (board || []).every((r) => !botIds.includes(r.profile_id)),
    `${(board || []).length} real players listed`)

  const pub = await third.rpc('create_room', { p_game_type: 'tictactoe', p_is_private: false })
  report.ok("a robot's room is forced private (never in the open-rooms list)", !pub.error && pub.data?.is_private === true, pub.error)

  const quick = await guest.rpc('join_open_room', { p_game_type: 'tictactoe' })
  const seatedWithHuman = quick.data && [quick.data.player1, quick.data.player2].filter(Boolean).some((p) => !botIds.includes(p))
  report.ok('quick match never seats a robot with a real member', !seatedWithHuman,
    quick.error ? `refused: ${quick.error}` : 'got a robot-only room')
}
