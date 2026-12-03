// The seat hold on the real website, in a real browser.
// Going back or switching page during a game must NOT give the seat away (that
// was happening the instant the page changed). Pressing Leave must still leave
// at once. And in a lobby, wandering off should still free the seat.
import { until, sleep } from '../lib/session.mjs'
import { launchBrowser, pageAs, SITE } from '../lib/browser.mjs'

export const title = 'Seat hold in a real browser: leaving the page keeps your seat, pressing Leave gives it up'
export const needs = 3

export async function run({ bots: [host, guest, third], report, openBot }) {
  const browser = await launchBrowser()
  if (!browser) { report.note('skipped: Chrome (or puppeteer-core) is not available on this machine'); return }
  let view
  try {
    const mo = await host.rpc('monopoly_create_room', { p_turn_seconds: 180 })
    if (!report.ok('a Monopoly room is set up', !mo.error, mo.error)) return
    const id = mo.data.id
    await third.rpc('monopoly_join', { p_code: mo.data.code })
    const seated = async () => ((await host.client.from('monopoly_players').select('is_present').eq('room_id', id).eq('profile_id', guest.id).maybeSingle()).data || {}).is_present
    const visit = (path) => view.page.goto(`${SITE}${path}`, { waitUntil: 'networkidle2', timeout: 45000 })
    // move within the site without a full page load, the way a menu link does
    const softNav = (path) => view.page.evaluate((p) => { window.history.pushState({}, '', p); window.dispatchEvent(new PopStateEvent('popstate')) }, path)

    const guestInBrowser = await openBot(guest.n)
    view = await pageAs(browser, guestInBrowser, host.client.supabaseUrl)
    report.note(`opening ${SITE}/monopoly/… as ${guest.name}`)

    // ---- lobby: opening the link joins; wandering off frees the seat ----
    await visit(`/monopoly/${id}`)
    report.ok('opening the room link seats the player in the lobby', !!(await until(async () => (await seated()) === true, { ms: 15000 })))
    await softNav('/play')
    report.ok('in a LOBBY, walking away frees the seat (so lobbies only show who is really there)',
      !!(await until(async () => (await seated()) === false, { ms: 10000 })))
    await softNav(`/monopoly/${id}`)
    report.ok('coming back to the lobby seats them again', !!(await until(async () => (await seated()) === true, { ms: 15000 })))

    // ---- the game starts ----
    const start = await host.fn('monopoly-action', { room_id: id, action: 'start' })
    if (!report.ok('the game starts with all three', start.data?.room?.status === 'playing' && (start.data?.players || []).length === 3, start.error)) return
    await until(() => view.page.evaluate(() => !!document.querySelector('.mono-leave')), { ms: 15000 })
    await sleep(1500)

    // ---- mid-game: switching page keeps the seat ----
    await softNav('/play')
    await sleep(6000)
    report.ok('during a GAME, switching to another page does NOT give the seat away', await seated() === true)
    await softNav(`/monopoly/${id}`)
    const backIn = await until(() => view.page.evaluate(() => !!document.querySelector('.mono-leave')), { ms: 15000 })
    report.ok('going back to the game shows the board again', !!backIn)

    // ---- a full page reload keeps the seat too ----
    await view.page.reload({ waitUntil: 'networkidle2' })
    await sleep(3000)
    report.ok('refreshing the page keeps the seat', await seated() === true)

    // ---- pressing Leave gives it up at once ----
    await until(() => view.page.evaluate(() => !!document.querySelector('.mono-leave')), { ms: 15000 })
    await view.page.evaluate(() => document.querySelector('.mono-leave').click())
    report.ok('pressing the Leave button gives the seat up straight away',
      !!(await until(async () => (await seated()) === false, { ms: 10000 })))

    report.ok('no errors on the page', view.errors.length === 0, view.errors[0])
    await guestInBrowser.close()
  } finally {
    await view?.close().catch(() => {})
    await browser.close().catch(() => {})
  }
}
