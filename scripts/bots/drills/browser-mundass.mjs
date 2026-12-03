// Mundass on the real website, in a real browser.
//   * A player who was away when the game started must come in as a spectator
//     (a ghost), not as a living player nobody dealt in.
//   * Pressing the Leave button in a game must take the player out of the game
//     itself at once — not just off the page.
import { until, sleep } from '../lib/session.mjs'
import { launchBrowser, pageAs, SITE } from '../lib/browser.mjs'

export const title = 'Mundass in a real browser: Leave takes you out of the game; latecomers are spectators'
export const needs = 6

export async function run({ bots, report, openBot }) {
  const browser = await launchBrowser()
  if (!browser) { report.note('skipped: Chrome (or puppeteer-core) is not available on this machine'); return }
  const [host, inBrowser, away, ...others] = bots
  let view, view2
  try {
    const mu = await host.rpc('mundass_create_room', { p_discussion_seconds: 15, p_voting_seconds: 15, p_kill_cooldown_seconds: 10, p_tasks_per_player: 2 })
    if (!report.ok('a Mundass room is set up', !mu.error, mu.error)) return
    const room = mu.data.id
    for (const p of [inBrowser, away, ...others]) await p.rpc('mundass_join', { p_code: mu.data.code })
    // one member wanders off before the start (their seat is given up)
    await away.rpc('mundass_leave', { p_room: room })
    const start = await host.fn('mundass-action', { room_id: room, action: 'start' })
    if (!report.ok('the game starts without the one who was away', start.data?.room?.status === 'playing', start.error || start.data?.error)) return
    const read = async () => (await host.client.from('mundass_rooms').select('state,status').eq('id', room).maybeSingle()).data
    const st0 = (await read()).state
    report.ok('the away member was not dealt in', st0.alive[away.id] === undefined && Object.keys(st0.alive).length === 5)

    // ---- the latecomer opens the game ----
    const awaySession = await openBot(away.n)
    view2 = await pageAs(browser, awaySession, host.client.supabaseUrl)
    await view2.page.goto(`${SITE}/mundass/${room}`, { waitUntil: 'networkidle2', timeout: 45000 })
    const ghost = await until(() => view2.page.evaluate(() => !!document.querySelector('.mun-ghost-banner')), { ms: 15000 })
    report.ok('the latecomer is shown as a spectator (ghost banner), not as a living player', !!ghost)
    const card = await view2.page.evaluate(() => /you were killed|قُتلت/i.test(document.body.innerText))
    report.ok('they are not shown a "you were killed" card', !card)
    report.ok('no errors on the spectator\'s page', view2.errors.length === 0, view2.errors[0])

    // ---- a living player presses Leave ----
    const session = await openBot(inBrowser.n)
    view = await pageAs(browser, session, host.client.supabaseUrl)
    await view.page.goto(`${SITE}/mundass/${room}`, { waitUntil: 'networkidle2', timeout: 45000 })
    const hud = await until(() => view.page.evaluate(() => !!document.querySelector('.mun-hud-quit')), { ms: 15000 })
    report.ok('a dealt-in player sees the game', !!hud)
    const notGhost = await view.page.evaluate(() => !document.querySelector('.mun-ghost-banner'))
    report.ok('and is NOT shown as a spectator', notGhost)
    await sleep(1500)
    const before = (await read()).state
    await view.page.evaluate(() => document.querySelector('.mun-hud-quit').click())
    const out = await until(async () => { const r = await read(); return r?.state?.alive?.[inBrowser.id] === false || r?.status === 'finished' ? r : null }, { ms: 10000, every: 300 })
    report.ok('pressing Leave takes the player out of the game itself, at once', !!out,
      out ? `tasks needed: ${before.tasksTotal} → ${out.state.tasksTotal}` : 'still "alive" in the game 10 s after leaving')
    const left = await until(() => view.page.evaluate(() => location.pathname === '/mundass'), { ms: 8000 })
    report.ok('and returns them to the Mundass home page', !!left)
    report.ok('no errors on the page', view.errors.length === 0, view.errors[0])
    await session.close(); await awaySession.close()
  } finally {
    await view?.close().catch(() => {})
    await view2?.close().catch(() => {})
    await browser.close().catch(() => {})
  }
}
