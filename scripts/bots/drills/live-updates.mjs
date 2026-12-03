// How fast does a move reach the other player's screen?
//
// The site pushes each change to players over a live connection, two ways:
//   - the database's own change feed (reliable, can be slow), and
//   - a direct "I just moved" nudge between players (fast, best-effort).
// This drill measures both on a real two-player game, and checks that no
// change goes missing.
import { sleep, until } from '../lib/session.mjs'

export const title = 'Live updates: every move reaches the other screen, and how fast'
export const needs = 2

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

export async function run({ bots: [host, guest], report }) {
  const made = await host.rpc('create_room', { p_game_type: 'connect_four', p_is_private: true })
  if (!report.ok('a game is set up', !made.error, made.error)) return
  const id = made.data.id
  await guest.rpc('join_by_id', { p_match_id: id })

  // The guest's screen listens exactly the way the website does.
  const feed = new Map() // move_count -> arrival time
  const nudges = []
  let feedReady = false
  const ch = guest.client.channel(`match:${id}`)
  ch.on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'matches', filter: `id=eq.${id}` }, (p) => {
    if (!feed.has(p.new.move_count)) feed.set(p.new.move_count, Date.now())
  })
  ch.on('broadcast', { event: 'move' }, ({ payload }) => nudges.push({ mc: payload?.mc, at: Date.now() }))
  ch.on('system', {}, (m) => { if (/PostgreSQL/i.test(m?.message || '') && m?.status === 'ok') feedReady = true })
  const t0 = Date.now()
  const subscribed = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 8000)
    ch.subscribe((s) => { if (s === 'SUBSCRIBED') { clearTimeout(t); resolve(true) } })
  })
  report.ok('the live connection opens', subscribed)
  const joinedAt = Date.now()
  await until(() => feedReady, { ms: 8000, every: 50 })
  report.note(`connection opened in ${joinedAt - t0} ms; database change feed ready ${feedReady ? `${Date.now() - joinedAt} ms later` : 'NOT confirmed within 8 s'}`)

  // The host's side sends the same nudge the website sends after each move.
  const hostCh = host.client.channel(`match:${id}`)
  await new Promise((resolve) => { const t = setTimeout(resolve, 8000); hostCh.subscribe((s) => { if (s === 'SUBSCRIBED') { clearTimeout(t); resolve() } }) })

  // Ten moves, alternating, a second apart (columns chosen so nobody wins early).
  const cols = [0, 1, 2, 3, 4, 5, 6, 0, 1, 2]
  const sent = new Map()
  let accepted = 0
  for (let i = 0; i < cols.length; i++) {
    const mover = i % 2 === 0 ? host : guest
    const before = Date.now()
    const res = await mover.rpc('make_move', { p_match_id: id, p_move: { col: cols[i] } })
    if (res.error) { report.note(`move ${i + 1} refused: ${res.error}`); break }
    accepted++
    sent.set(res.data.move_count, { at: Date.now(), took: Date.now() - before, byHost: mover === host })
    if (mover === host) hostCh.send({ type: 'broadcast', event: 'move', payload: { by: host.id, mc: res.data.move_count } })
    await sleep(1000)
  }
  report.ok('ten moves are accepted by the server', accepted === 10, `${accepted} accepted`)
  await until(() => feed.size >= accepted, { ms: 10000 }) // give stragglers time

  const rpcTimes = [...sent.values()].map((s) => s.took)
  report.note(`the server takes ${median(rpcTimes)} ms (typical) / ${Math.max(...rpcTimes)} ms (slowest) to accept a move`)

  const missing = [...sent.keys()].filter((mc) => !feed.has(mc))
  report.ok('the change feed delivers every move', missing.length === 0,
    missing.length ? `${missing.length} of ${accepted} never arrived (moves ${missing.join(', ')})` : `${accepted} of ${accepted}`)
  const lags = [...sent.entries()].filter(([mc]) => feed.has(mc)).map(([mc, s]) => feed.get(mc) - s.at)
  if (lags.length) {
    report.note(`change feed delay after the server accepted the move: ${median(lags)} ms typical, ${Math.max(...lags)} ms slowest`)
    report.ok('the change feed shows a move within 2 seconds', Math.max(...lags) <= 2000, `slowest ${Math.max(...lags)} ms`)
  }

  const hostMoves = [...sent.entries()].filter(([, s]) => s.byHost)
  const nudgeLags = hostMoves.map(([mc, s]) => { const n = nudges.find((x) => x.mc === mc); return n ? n.at - s.at : null })
  const gotNudges = nudgeLags.filter((x) => x !== null)
  report.ok('the direct "I moved" nudge arrives for every host move', gotNudges.length === hostMoves.length, `${gotNudges.length} of ${hostMoves.length}`)
  if (gotNudges.length) report.note(`nudge delay: ${median(gotNudges)} ms typical, ${Math.max(...gotNudges)} ms slowest`)

  await guest.client.removeChannel(ch)
  await host.client.removeChannel(hostCh)
}
