// Draw & Guess sends the drawer's pen movements to everyone as a stream of small
// messages. How many of them actually arrive when someone draws fast?
// A robot "draws" at three speeds and another robot counts what reaches it.
import { sleep } from '../lib/session.mjs'

export const title = 'Pen strokes: how much of a fast drawing reaches the other players'
export const needs = 2

async function open(bot, name) {
  const ch = bot.client.channel(name, { config: { broadcast: { self: false } } })
  await new Promise((resolve) => { const t = setTimeout(resolve, 8000); ch.subscribe((s) => { if (s === 'SUBSCRIBED') { clearTimeout(t); resolve() } }) })
  return ch
}

export async function run({ bots: [drawer, viewer], report }) {
  const name = `draw:pen-test-${Date.now()}`
  const out = await open(drawer, name)
  const inn = await open(viewer, name)
  const got = new Set()
  inn.on('broadcast', { event: 'draw' }, ({ payload }) => got.add(payload.n))
  await sleep(500)

  let n = 0
  for (const [label, perSecond, seconds] of [['a slow, careful line (20 points a second)', 20, 3], ['normal drawing (60 a second)', 60, 3], ['a fast scribble (120 a second)', 120, 3]]) {
    const first = n
    const total = perSecond * seconds
    const gap = 1000 / perSecond
    const t0 = Date.now()
    for (let i = 0; i < total; i++) {
      out.send({ type: 'broadcast', event: 'draw', payload: { t: 'seg', n: n++, a: { x: 0.1, y: 0.1 }, b: { x: 0.2, y: 0.2 }, color: '#000', size: 7, id: 'x' } })
      const due = t0 + (i + 1) * gap
      const wait = due - Date.now()
      if (wait > 0) await sleep(wait)
    }
    await sleep(2500)
    let arrived = 0
    for (let k = first; k < n; k++) if (got.has(k)) arrived++
    const pct = Math.round((arrived / total) * 100)
    report.ok(`${label}: every point arrives`, arrived === total, `${arrived} of ${total} arrived (${pct}%)`)
  }
  await drawer.client.removeChannel(out)
  await viewer.client.removeChannel(inn)
}
