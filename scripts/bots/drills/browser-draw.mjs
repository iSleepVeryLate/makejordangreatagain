// Draw & Guess on the real website, in real browsers: does a player who
// refreshes (or comes back) get the drawing back, or a blank board?
// Two robots play in two Chrome windows, for TWO turns — the second turn is the
// one that used to break (only the very first drawer ever answered).
import { until, sleep } from '../lib/session.mjs'
import { launchBrowser, pageAs, SITE } from '../lib/browser.mjs'

export const title = 'Draw & Guess in real browsers: a player who refreshes gets the drawing back (both turns)'
export const needs = 2

// how much of the board has ink on it (pixels that are not the paper colour)
const ink = (page) => page.evaluate(() => {
  const cv = document.querySelector('.draw-canvas')
  if (!cv || !cv.width) return -1
  const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data
  let n = 0
  for (let i = 0; i < d.length; i += 16) if (Math.abs(d[i] - 251) > 12 || Math.abs(d[i + 1] - 251) > 12 || Math.abs(d[i + 2] - 247) > 12) n++
  return n
})

async function scribble(page) {
  const box = await (await page.$('.draw-canvas')).boundingBox()
  const at = (fx, fy) => [box.x + box.width * fx, box.y + box.height * fy]
  for (const path of [[[0.2, 0.3], [0.5, 0.6], [0.8, 0.3]], [[0.3, 0.7], [0.7, 0.7]], [[0.5, 0.2], [0.5, 0.8]]]) {
    await page.mouse.move(...at(...path[0]))
    await page.mouse.down()
    for (const p of path.slice(1)) await page.mouse.move(...at(...p), { steps: 12 })
    await page.mouse.up()
    await sleep(120)
  }
}

export async function run({ bots: [a, b], report, openBot }) {
  const browser = await launchBrowser()
  if (!browser) { report.note('skipped: Chrome (or puppeteer-core) is not available on this machine'); return }
  const views = {}
  try {
    const made = await a.rpc('draw_create_room', { p_lang: 'en', p_total_rounds: 1, p_round_seconds: 60 })
    if (!report.ok('a room is set up', !made.error, made.error)) return
    const id = made.data.id
    await b.rpc('draw_join', { p_code: made.data.code })
    for (const bot of [a, b]) {
      const session = await openBot(bot.n)
      views[bot.id] = await pageAs(browser, session, a.client.supabaseUrl)
      await views[bot.id].page.goto(`${SITE}/draw/${id}`, { waitUntil: 'networkidle2', timeout: 45000 })
    }
    const start = await a.rpc('draw_start', { p_room: id })
    if (!report.ok('the game starts', start.data?.phase === 'choosing', start.error)) return
    const read = async () => (await a.client.from('draw_rooms').select('*').eq('id', id).maybeSingle()).data
    const bots = { [a.id]: a, [b.id]: b }

    for (const turn of [1, 2]) {
      const room = await until(async () => { const r = await read(); return r?.phase === 'choosing' ? r : null }, { ms: 30000, every: 400 })
      if (!report.ok(`turn ${turn}: a drawer is chosen`, !!room)) return
      const drawer = bots[room.drawer]
      const viewer = drawer === a ? b : a
      const D = views[drawer.id].page
      const V = views[viewer.id].page
      const pick = await drawer.rpc('draw_choose_word', { p_room: id, p_choice_idx: 0 })
      await until(() => D.evaluate(() => !!document.querySelector('.draw-tools')), { ms: 12000 })
      await sleep(800)
      await scribble(D)
      const seen = await until(async () => ((await ink(V)) > 40), { ms: 6000, every: 250 })
      report.ok(`turn ${turn}: the drawing appears on the other player's screen`, !!seen, `${await ink(V)} inked samples`)

      await V.reload({ waitUntil: 'networkidle2' })
      const back = await until(async () => ((await ink(V)) > 40), { ms: 8000, every: 300 })
      report.ok(`turn ${turn}: after a refresh, the other player gets the drawing back`, !!back, back ? `${await ink(V)} inked samples` : 'the board stayed blank')

      // the drawer refreshes too: someone else must hand the drawing back to them
      await D.reload({ waitUntil: 'networkidle2' })
      const drawerBack = await until(async () => ((await ink(D)) > 40), { ms: 8000, every: 300 })
      report.ok(`turn ${turn}: the DRAWER can refresh and still gets their drawing back`, !!drawerBack, drawerBack ? '' : 'their board came back blank')

      // end the turn: the viewer guesses the word
      await viewer.rpc('draw_guess', { p_room: id, p_text: pick.data?.word })
      await until(async () => { const r = await read(); return r && (r.phase === 'reveal' || r.drawer !== room.drawer || r.status === 'finished') }, { ms: 15000, every: 400 })
    }
    for (const v of Object.values(views)) report.ok('no errors on the page', v.errors.length === 0, v.errors[0])
  } finally {
    for (const v of Object.values(views)) await v.close().catch(() => {})
    await browser.close().catch(() => {})
  }
}
