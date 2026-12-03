// Open the REAL website in Chrome, signed in as a robot.
//
// The site keeps its sign-in in the browser's localStorage; we place a robot's
// session there before the page loads, so the site starts up exactly as it does
// for a signed-in member — same code, same screens — without going through Discord.
//
//   JST_SITE_URL   which site to open (default: the live site). Use
//                  http://localhost:4173 with `npm run preview` to test a build
//                  before it is published.
//   CHROME_PATH    Chrome/Edge executable (defaults to the usual install paths).
import fs from 'node:fs'

export const SITE = (process.env.JST_SITE_URL || 'https://www.makejordangreatagain.com').replace(/\/$/, '')

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean)

export async function launchBrowser() {
  const executablePath = CANDIDATES.find((p) => fs.existsSync(p))
  if (!executablePath) return null
  let puppeteer
  try {
    puppeteer = (await import('puppeteer-core')).default
  } catch {
    return null
  }
  return puppeteer.launch({ executablePath, headless: 'new', args: ['--window-size=1280,900'] })
}

// A fresh, isolated browser profile signed in as `bot`. `device` is an optional
// puppeteer KnownDevices entry (phone emulation).
export async function pageAs(browser, bot, supabaseUrl, { device } = {}) {
  const ref = new URL(supabaseUrl).hostname.split('.')[0]
  const ctx = await browser.createBrowserContext()
  const page = await ctx.newPage()
  if (device) await page.emulate(device)
  else await page.setViewport({ width: 1280, height: 900 })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.evaluateOnNewDocument((key, value) => {
    try { localStorage.setItem(key, value) } catch { /* ignore */ }
  }, `sb-${ref}-auth-token`, JSON.stringify(bot.session))
  return { page, errors, close: () => ctx.close() }
}
