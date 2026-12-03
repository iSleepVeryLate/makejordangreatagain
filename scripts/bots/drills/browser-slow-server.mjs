// "It gets stuck": a button that stays dead because the server never answered.
// A robot plays tic-tac-toe on the real website while we hold its move back so
// it gets NO answer at all (what a bad connection does). The page must give up
// by itself, say so in plain words, and take the next tap normally.
import { until, sleep } from '../lib/session.mjs'
import { launchBrowser, pageAs, SITE } from '../lib/browser.mjs'

export const title = 'No dead buttons: a move the server never answers gives up, says so, and frees the board'
export const needs = 2

export async function run({ bots: [host, guest], report, openBot }) {
  const browser = await launchBrowser()
  if (!browser) { report.note('skipped: Chrome (or puppeteer-core) is not available on this machine'); return }
  let view
  try {
    const made = await host.rpc('create_room', { p_game_type: 'tictactoe', p_is_private: true })
    if (!report.ok('a tic-tac-toe game is set up', !made.error, made.error)) return
    const id = made.data.id
    const moveCount = async () => ((await host.client.from('matches').select('move_count').eq('id', id).maybeSingle()).data || {}).move_count

    const guestInBrowser = await openBot(guest.n)
    view = await pageAs(browser, guestInBrowser, host.client.supabaseUrl)
    const { page } = view
    await page.setBypassServiceWorker(true)
    await page.setRequestInterception(true)
    let hold = false
    let held = 0
    page.on('request', (r) => {
      if (hold && r.url().includes('/rest/v1/rpc/make_move')) { held++; return } // never answered
      r.continue().catch(() => {})
    })

    await page.goto(`${SITE}/play/${id}`, { waitUntil: 'networkidle2', timeout: 45000 })
    await until(() => page.evaluate(() => document.querySelectorAll('.ttt-cell').length === 9), { ms: 15000 })
    await host.rpc('make_move', { p_match_id: id, p_move: { cell: 4 } })
    report.ok('it is the browser player\'s move', !!(await until(() => page.evaluate(() => document.querySelectorAll('.ttt-cell.filled').length === 1), { ms: 8000 })))

    // ---- the server goes silent ----
    hold = true
    const t0 = Date.now()
    await page.evaluate(() => document.querySelectorAll('.ttt-cell')[0].click())
    await sleep(300)
    // a second, impatient tap while the first is still on its way
    await page.evaluate(() => document.querySelectorAll('.ttt-cell')[1].click())
    await sleep(700)
    report.ok('an impatient second tap is not sent on top of the first', held === 1, `${held} request(s) went out`)

    const said = await until(() => page.evaluate(() => /took too long/i.test(document.body.innerText)), { ms: 20000, every: 250 })
    const gaveUpAfter = (Date.now() - t0) / 1000
    report.ok('the page gives up by itself and says so in plain words', !!said, said ? `after ${gaveUpAfter.toFixed(1)} s` : 'no message after 20 s')
    report.ok('it gives up at about 12 seconds (not minutes)', !!said && gaveUpAfter >= 10 && gaveUpAfter <= 16, `${gaveUpAfter.toFixed(1)} s`)
    report.ok('nothing was recorded for the move that never got through', (await moveCount()) === 1)
    const raw = await page.evaluate(() => /AbortError|TimeoutError|signal is aborted/i.test(document.body.innerText))
    report.ok('the player is not shown technical error text', !raw)

    // ---- the connection comes back ----
    hold = false
    await page.evaluate(() => document.querySelectorAll('.ttt-cell')[0].click())
    report.ok('the very next tap works (the board was not left dead)', !!(await until(async () => (await moveCount()) === 2, { ms: 8000 })))

    report.ok('no errors on the page', view.errors.length === 0, view.errors[0])
    await guestInBrowser.close()
  } finally {
    await view?.close().catch(() => {})
    await browser.close().catch(() => {})
  }
}
