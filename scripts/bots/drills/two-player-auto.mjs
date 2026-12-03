// Two-player games that move on by themselves, in real time on the live server.
//   * Tic-tac-toe: the player to move sits there and does nothing. Nobody
//     presses "claim". The server must end the game when their 60 s run out.
//   * Trivia: one player answers, the other does not. The quiz must move to the
//     next question when the 25-second clock runs out — not wait forever.
import { sleep, until, keepAlive } from '../lib/session.mjs'

export const title = 'Two-player games move on by themselves: overdue turns end, trivia questions time out'
export const needs = 4

export async function run({ bots: [a, b, c, d], report }) {
  const read = async (who, id) => (await who.client.from('matches').select('*').eq('id', id).maybeSingle()).data

  // ---- trivia: c answers, d never does ----
  const tr = await c.rpc('create_room', { p_game_type: 'trivia', p_is_private: true })
  await d.rpc('join_by_id', { p_match_id: tr.data.id })
  const t0 = await read(c, tr.data.id)
  report.ok('a trivia question starts with a 25-second clock', t0?.board_state?.round_seconds === 25 && !!t0?.board_state?.round_started_at, JSON.stringify({ secs: t0?.board_state?.round_seconds }))
  const alive = [keepAlive(c, 'match', tr.data.id), keepAlive(d, 'match', tr.data.id)]
  await c.rpc('trivia_answer', { p_match_id: tr.data.id, p_choice: 0 })
  const tStart = Date.parse(t0.board_state.round_started_at)

  // ---- tic-tac-toe: a moves, b (connected) never answers ----
  const tt = await a.rpc('create_room', { p_game_type: 'tictactoe', p_is_private: true })
  await b.rpc('join_by_id', { p_match_id: tt.data.id })
  const moved = await a.rpc('make_move', { p_match_id: tt.data.id, p_move: { cell: 4 } })
  alive.push(keepAlive(a, 'match', tt.data.id), keepAlive(b, 'match', tt.data.id))
  const moveAt = Date.parse(moved.data.last_move_at)
  report.ok('a tic-tac-toe game is under way; the other player (who is there) does not move', !moved.error)
  report.note('…nobody answers, nobody presses "claim"…')

  try {
    // trivia first (25 s)
    const next = await until(async () => { const r = await read(c, tr.data.id); return r?.board_state?.round >= 1 ? r : null }, { ms: 50000, every: 500 })
    const late = next ? (Date.parse(next.last_move_at) - tStart) / 1000 : null
    report.ok('trivia: when the clock runs out the quiz moves to the next question by itself', !!next && late >= 24 && late <= 36,
      next ? `${late.toFixed(1)} s after the question started` : 'still on the same question after 50 s')
    if (next) {
      const r0 = next.board_state.answered['0']
      report.ok('the player who did not answer is marked "no answer"; the one who did keeps their answer',
        r0[d.id]?.timeout === true && r0[c.id]?.choice === 0)
      report.ok('the quiz carries on (it is not forfeited)', next.status === 'active')
    }

    // tic-tac-toe (60 s)
    const wait = moveAt + 45000 - Date.now()
    if (wait > 0) await sleep(wait)
    report.ok('tic-tac-toe at 45 s: still running (inside the 60 s clock)', (await read(a, tt.data.id))?.status === 'active')
    const done = await until(async () => { const r = await read(a, tt.data.id); return r?.status === 'finished' ? r : null }, { ms: 40000, every: 500 })
    const took = done ? (Date.parse(done.finished_at) - moveAt) / 1000 : null
    report.ok('tic-tac-toe: when the 60 s run out the server ends the game, with nobody pressing anything', !!done && took >= 60 && took <= 72,
      done ? `${took.toFixed(1)} s after the last move` : 'still running 85 s after the last move')
    report.ok('the player who was waiting is the winner', done?.winner === a.id && done?.result === 'p1')
  } finally {
    alive.forEach((k) => k.stop())
  }
}
