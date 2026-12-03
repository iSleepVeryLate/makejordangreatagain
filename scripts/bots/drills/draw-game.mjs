// Draw & Guess, the rules side, against the live server.
//   * the room's change counter only ever goes up (it is what lets a screen
//     refuse an out-of-date update);
//   * a friend opening the room LINK after the game has started is let in;
//   * a player who has left is not handed the pen;
//   * the game runs to its end.
import { until } from '../lib/session.mjs'

export const title = 'Draw & Guess: link works mid-game, an absent drawer is skipped, the counter never goes back'
export const needs = 5

export async function run({ bots: [host, b, c, late, outsider], report }) {
  const made = await host.rpc('draw_create_room', { p_lang: 'en', p_total_rounds: 1, p_round_seconds: 30 })
  if (!report.ok('a room is set up', !made.error, made.error)) return
  const id = made.data.id
  for (const p of [b, c]) await p.rpc('draw_join', { p_code: made.data.code })
  const started = await host.rpc('draw_start', { p_room: id })
  if (!report.ok('the game starts', started.data?.phase === 'choosing', started.error)) return
  const three = [host, b, c]
  const read = async (who = host) => (await who.client.from('draw_rooms').select('*').eq('id', id).maybeSingle()).data
  const seqs = [Number(started.data.seq)]
  const note = (r) => { if (r) seqs.push(Number(r.seq)) }

  // ---- a friend follows the link after the start ----
  report.ok('someone not in the game cannot see it', (await read(late)) === null)
  const enter = await late.rpc('draw_enter', { p_room: id })
  report.ok('opening the room link mid-game lets them in', enter.data?.ok === true && enter.data?.joined === true, enter.error || JSON.stringify(enter.data))
  report.ok('and now they can see the game', !!(await read(late)))

  // ---- first turn: the drawer picks, everyone guesses ----
  let room = await read(); note(room)
  const order = room.turn_order
  const drawer1 = three.find((x) => x.id === room.drawer)
  const pick = await drawer1.rpc('draw_choose_word', { p_room: id, p_choice_idx: 0 })
  report.ok('the drawer picks a word', !pick.error && !!pick.data?.word, pick.error)
  note(pick.data?.room)
  const word = pick.data?.word
  const lateGuess = await late.rpc('draw_guess', { p_room: id, p_text: word })
  report.ok('the late joiner can guess', lateGuess.data?.correct === true, lateGuess.error)

  // the player who is next in line for the pen leaves before their turn
  const nextId = order[(order.indexOf(room.drawer) + 1) % order.length]
  const leaver = three.find((x) => x.id === nextId)
  const afterId = order.find((x) => x !== room.drawer && x !== nextId)
  await leaver.rpc('draw_leave', { p_room: id })
  for (const g of three.filter((x) => x !== drawer1 && x !== leaver)) await g.rpc('draw_guess', { p_room: id, p_text: word })

  // nobody pushes: the server reveals, then starts the next turn
  const next = await until(async () => { const r = await read(); note(r); return r && (r.phase === 'choosing' && r.drawer !== drawer1.id || r.status === 'finished') ? r : null }, { ms: 40000, every: 500 })
  const order2 = next?.turn_order || order
  const expectSkip = order.indexOf(nextId) > order.indexOf(drawer1.id) // only meaningful if the leaver's turn was still to come
  if (expectSkip && order.indexOf(afterId) > order.indexOf(nextId)) {
    report.ok('the player who left is skipped: the pen goes to the one after', next?.drawer === afterId, next ? `drawer is ${next.drawer === nextId ? 'the player who left' : next.drawer === afterId ? 'the next one present' : next.status}` : 'the game did not move on')
  } else if (expectSkip) {
    report.ok('the player who left is skipped (nobody else was left to draw, so the game ends)', next?.status === 'finished', next?.status)
  } else {
    report.ok('the game moves on to the next present drawer', !!next && next.drawer !== nextId, next?.status)
  }
  void order2

  // ---- run it out ----
  const done = await until(async () => { const r = await read(); note(r); return r?.status === 'finished' ? r : null }, { ms: 90000, every: 800 })
  report.ok('the game runs to its end with no browser pushing it', !!done)

  const up = seqs.every((s, i) => i === 0 || s >= seqs[i - 1])
  report.ok('the room\'s change counter never went backwards', up && seqs[seqs.length - 1] > seqs[0], `${seqs[0]} … ${seqs[seqs.length - 1]} over ${seqs.length} readings`)

  const gone = await outsider.rpc('draw_enter', { p_room: id })
  report.ok('a link to a finished game says it has ended', gone.data?.ok === false && gone.data?.reason === 'ended', JSON.stringify(gone.data))
}
