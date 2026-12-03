// Chess and checkers: a move sent at the same moment the opponent resigns must
// never bring the finished game back to life.
//
// The move is checked and saved by a server function in two steps (read the
// game, then write the result). If the resignation lands between those two
// steps, a careless write would put the game back to "in progress", wipe the
// winner, and let the result be scored twice. This drill races the two on
// purpose, many times, with the resignation timed to land all across that gap.
import { sleep } from '../lib/session.mjs'
import { legalMoves, initialBoard } from '../../../src/games/checkersRules.js'

export const title = 'Chess and checkers: a move racing a resignation cannot revive a finished game'
export const needs = 2

const read = async (bot, id) => (await bot.client.from('matches').select('*').eq('id', id).maybeSingle()).data

async function newGame(host, guest, type) {
  const made = await host.rpc('create_room', { p_game_type: type, p_is_private: true })
  if (made.error) throw new Error(`create ${type}: ${made.error}`)
  const joined = await guest.rpc('join_by_id', { p_match_id: made.data.id })
  if (joined.error) throw new Error(`join ${type}: ${joined.error}`)
  return joined.data
}

function firstMove(type, match, mover) {
  if (type === 'chess') return mover.fn('chess-move', { match_id: match.id, from: 'e2', to: 'e4' })
  const m = legalMoves(match.board_state?.board || initialBoard(), 1)[0]
  return mover.fn('checkers-move', { match_id: match.id, path: [m.from, m.to] })
}

export async function run({ bots: [host, guest], report }) {
  for (const type of ['chess', 'checkers']) {
    // ---- the ordinary cases still work ----
    const plain = await newGame(host, guest, type)
    const mv = await firstMove(type, plain, host)
    report.ok(`${type}: a normal move is accepted`, !mv.error && mv.data?.move_count === 1, mv.error)
    const rs = await guest.rpc('resign', { p_match_id: plain.id })
    report.ok(`${type}: resigning ends the game with the other player as winner`,
      !rs.error && rs.data?.status === 'finished' && rs.data?.winner === host.id, rs.error)
    const late = await firstMove(type, { ...plain, board_state: rs.data.board_state }, guest)
    report.ok(`${type}: a move sent after the game is over is refused`, !!late.error, late.error || 'was accepted')

    // ---- the race ----
    const delays = [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 170, 190, 210, 240, 280]
    let revived = 0, moveFirst = 0, resignFirst = 0, wrongWinner = 0
    for (const delay of delays) {
      const match = await newGame(host, guest, type)
      const moving = firstMove(type, match, host)       // host's move goes out…
      await sleep(delay)
      const resigning = guest.rpc('resign', { p_match_id: match.id }) // …and the guest resigns `delay` ms later
      const [m, r] = await Promise.all([moving, resigning])
      await sleep(150)
      const final = await read(host, match.id)
      if (!r.error && final?.status !== 'finished') revived++
      else if (final?.winner !== host.id) wrongWinner++
      if (m.error) resignFirst++
      else moveFirst++
    }
    report.note(`${type}: ${delays.length} races — the move got in first ${moveFirst} times, the resignation ${resignFirst} times`)
    report.ok(`${type}: in ${delays.length} races the resigned game never came back to life`, revived === 0,
      revived ? `${revived} of ${delays.length} finished games were put back "in progress"` : '')
    report.ok(`${type}: the right player is always recorded as the winner`, wrongWinner === 0, wrongWinner ? `${wrongWinner} wrong` : '')
  }
}
