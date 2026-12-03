// The invite link, on the real website, in a real browser.
// A robot host opens a private game; a second robot opens the invite link in
// Chrome exactly as a friend would. They must land in the game — not on
// "Match not found" — and the site must recognise who they are.
import { until, sleep } from '../lib/session.mjs'
import { launchBrowser, pageAs, SITE } from '../lib/browser.mjs'

export const title = 'Invite link in a real browser: the friend lands in the game'
export const needs = 2

export async function run({ bots: [host, guest], report, openBot }) {
  const browser = await launchBrowser()
  if (!browser) {
    report.note('skipped: Chrome (or puppeteer-core) is not available on this machine')
    return
  }
  let view
  try {
    const made = await host.rpc('create_room', { p_game_type: 'tictactoe', p_is_private: true })
    if (!report.ok('host opens a private room', !made.error, made.error)) return
    const id = made.data.id

    // A separate sign-in for the browser, so it has its own session to refresh.
    const guestInBrowser = await openBot(guest.n)
    view = await pageAs(browser, guestInBrowser, host.client.supabaseUrl)
    report.note(`opening ${SITE}/play/… as ${guest.name}`)
    await view.page.goto(`${SITE}/play/${id}`, { waitUntil: 'networkidle2', timeout: 45000 })

    const seated = await until(async () => {
      const { data } = await host.client.from('matches').select('status,player2').eq('id', id).maybeSingle()
      return data?.status === 'active' && data.player2 === guest.id ? data : null
    }, { ms: 15000 })
    report.ok('opening the link seats the friend (the game starts)', !!seated)

    await sleep(1500)
    const screen = await view.page.evaluate(() => ({
      path: location.pathname,
      text: document.body.innerText,
      board: document.querySelectorAll('.ttt-cell').length,
      name: document.querySelector('.uname')?.textContent || '',
    }))
    report.ok('the friend sees the game board, not "Match not found"',
      screen.board === 9 && !/Match not found/i.test(screen.text), `${screen.board} squares on screen`)
    report.ok('the site knows who they are (their name is in the menu bar)', screen.name.includes('Robot'), screen.name || 'no name shown')
    report.ok('they stay on the game page (not bounced to sign-in)', screen.path === `/play/${id}`, screen.path)

    // The host plays a move through the server; it must appear on the friend's screen.
    const move = await host.rpc('make_move', { p_match_id: id, p_move: { cell: 4 } })
    report.ok('the host makes the first move', !move.error, move.error)
    const shown = await until(() => view.page.evaluate(() => document.querySelectorAll('.ttt-cell.filled').length === 1), { ms: 8000, every: 100 })
    report.ok("the host's move appears on the friend's screen without refreshing", !!shown)

    // And the friend can answer by clicking a square on the real page.
    await view.page.evaluate(() => document.querySelectorAll('.ttt-cell')[0].click())
    const answered = await until(async () => {
      const { data } = await host.client.from('matches').select('move_count').eq('id', id).maybeSingle()
      return data?.move_count === 2
    }, { ms: 8000 })
    report.ok('the friend clicks a square and the server records their move', !!answered)

    report.ok('no errors on the page', view.errors.length === 0, view.errors[0])
    await guestInBrowser.close()
  } finally {
    await view?.close().catch(() => {})
    await browser.close().catch(() => {})
  }
}
