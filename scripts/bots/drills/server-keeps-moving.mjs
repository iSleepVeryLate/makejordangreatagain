// When nobody's browser pushes the game on, does the server?
//
// A turn or phase has a deadline. An awake player's browser normally moves the
// game past it instantly. If that browser is asleep (phone locked, tab in the
// background), the server has to do it. The robots here deliberately do NOTHING
// at the deadline — they never push — so only the server's own timer can move
// the game. We measure how late it is, using the server's own clock.
//
// Then the opposite case: a table with nobody at it must be left alone, not
// played by the server for hours.
import { sleep, until } from '../lib/session.mjs'

export const title = 'The server keeps games moving when no browser does (and leaves empty tables alone)'
export const needs = 3

const LIMIT_S = 10 // 2 s grace + 5 s timer + engine start-up, with margin

async function waitForServer(read, before, { ms = 80000 } = {}) {
  const row = await until(async () => {
    const r = await read()
    return r && (r.phase_ends_at !== before.phase_ends_at || r.phase !== before.phase || r.seq !== before.seq) ? r : null
  }, { ms, every: 400 })
  if (!row) return null
  // how long after the deadline the server acted — both times are the server's
  return (Date.parse(row.updated_at) - Date.parse(before.phase_ends_at)) / 1000
}

export async function run({ bots: [a, b, c], report }) {
  // ---- Draw & Guess: nobody picks a word ----
  const dr = await a.rpc('draw_create_room', { p_lang: 'en', p_total_rounds: 1, p_round_seconds: 30 })
  if (!report.ok('a Draw & Guess game is set up', !dr.error, dr.error)) return
  for (const p of [b, c]) await p.rpc('draw_join', { p_code: dr.data.code })
  const dStart = await a.rpc('draw_start', { p_room: dr.data.id })
  const readDraw = async () => (await a.client.from('draw_rooms').select('*').eq('id', dr.data.id).maybeSingle()).data
  if (report.ok('it starts, with 20 seconds to pick a word', !dStart.error && dStart.data?.phase === 'choosing', dStart.error)) {
    report.note('…every robot now sits on its hands until the deadline passes…')
    const late = await waitForServer(readDraw, { ...dStart.data, seq: undefined })
    report.ok(`Draw & Guess: the server moves the game on within ${LIMIT_S} s of the deadline`, late !== null && late <= LIMIT_S,
      late === null ? 'it never moved in 80 s' : `${late.toFixed(1)} s after the deadline`)
  }

  // ---- Monopoly: the player whose turn it is never rolls ----
  const mo = await a.rpc('monopoly_create_room', { p_turn_seconds: 20 })
  if (!report.ok('a Monopoly game is set up (20-second turns)', !mo.error, mo.error)) return
  for (const p of [b, c]) await p.rpc('monopoly_join', { p_code: mo.data.code })
  const mStart = await a.fn('monopoly-action', { room_id: mo.data.id, action: 'start' })
  const readMono = async () => (await a.client.from('monopoly_rooms').select('*').eq('id', mo.data.id).maybeSingle()).data
  if (!report.ok('it starts', mStart.data?.room?.status === 'playing', mStart.error)) return
  let room = await readMono()
  report.note('…nobody rolls…')
  const late = await waitForServer(readMono, room)
  report.ok(`Monopoly: the server takes the missed turn within ${LIMIT_S} s of the deadline`, late !== null && late <= LIMIT_S,
    late === null ? 'it never moved in 80 s' : `${late.toFixed(1)} s after the deadline`)

  // ---- an empty table is left alone ----
  for (const p of [a, b, c]) await p.rpc('monopoly_leave', { p_room: mo.data.id })
  room = await readMono()
  const present = (await a.client.from('monopoly_players').select('is_present').eq('room_id', mo.data.id)).data || []
  report.ok('all three players leave the table', present.length === 3 && present.every((p) => !p.is_present))
  const waitMs = Math.max(0, Date.parse(room.phase_ends_at) - Date.now()) + 68000
  report.note(`…watching the empty table for ${Math.round(waitMs / 1000)} s (past its deadline and a full minute beyond)…`)
  await sleep(waitMs)
  const idle = await readMono()
  report.ok('the server does NOT keep playing a game nobody is at', idle.seq === room.seq,
    idle.seq === room.seq ? `still on step ${idle.seq}` : `it played on by itself: step ${room.seq} → ${idle.seq}`)

  // ---- someone comes back: the game picks up again ----
  const back = await b.rpc('monopoly_join', { p_code: mo.data.code })
  report.ok('a player comes back with the room code', !back.error, back.error)
  const resumed = await until(async () => { const r = await readMono(); return r && r.seq > idle.seq ? r : null }, { ms: 20000, every: 400 })
  report.ok(`and the game is moving again within ${LIMIT_S} s`, !!resumed,
    resumed ? `step ${idle.seq} → ${resumed.seq}` : 'still frozen after 20 s')
}
