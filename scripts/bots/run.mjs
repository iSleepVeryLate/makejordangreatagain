// Robot-player drills against the live project.
//
//   node scripts/bots/run.mjs                 run every drill
//   node scripts/bots/run.mjs match           run one (or several, space-separated)
//   node scripts/bots/run.mjs --provision     only make sure the robot accounts exist
//   node scripts/bots/run.mjs --cleanup       only remove what robots left behind
//
// Robots are real accounts flagged is_bot. The database (migration 0027) keeps
// them out of every real member's game; this script cleans up before and after.
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { loadEnv, REPO } from './lib/env.mjs'
import { ensureBots, cleanupBots, botLeftovers, BOT_COUNT } from './lib/admin.mjs'
import { openBots, openBot } from './lib/session.mjs'
import { createReport } from './lib/check.mjs'

const DRILLS = {
  match: () => import('./drills/match.mjs'),
  'monopoly-lobby': () => import('./drills/monopoly-lobby.mjs'),
  'monopoly-absent': () => import('./drills/monopoly-absent.mjs'),
  'live-updates': () => import('./drills/live-updates.mjs'),
  'pen-strokes': () => import('./drills/pen-strokes.mjs'),
  'resign-race': () => import('./drills/resign-race.mjs'),
  'two-player-auto': () => import('./drills/two-player-auto.mjs'),
  'every-button': () => import('./drills/every-button.mjs'),
  'server-keeps-moving': () => import('./drills/server-keeps-moving.mjs'),
  'seat-hold': () => import('./drills/seat-hold.mjs'),
  'same-instant': () => import('./drills/same-instant.mjs'),
  'mundass-leavers': () => import('./drills/mundass-leavers.mjs'),
  'draw-game': () => import('./drills/draw-game.mjs'),
  'browser-seat': () => import('./drills/browser-seat.mjs'),
  'browser-slow-server': () => import('./drills/browser-slow-server.mjs'),
  'browser-mundass': () => import('./drills/browser-mundass.mjs'),
  'browser-draw': () => import('./drills/browser-draw.mjs'),
  'browser-invite': () => import('./drills/browser-invite.mjs'),
}

const args = process.argv.slice(2)
const flags = new Set(args.filter((a) => a.startsWith('--')))
const wanted = args.filter((a) => !a.startsWith('--'))
const names = wanted.length ? wanted : Object.keys(DRILLS)
for (const n of names) if (!DRILLS[n]) { console.error(`Unknown drill "${n}". Known: ${Object.keys(DRILLS).join(', ')}`); process.exit(2) }

const report = createReport()
let open = []
let exit = 0
try {
  const { url, anonKey } = await loadEnv()

  // Preflight: the database must have every migration this checkout expects.
  const latest = fs.readdirSync(path.join(REPO, 'supabase', 'migrations')).map((f) => f.slice(0, 4)).filter((n) => /^\d{4}$/.test(n)).sort().at(-1)
  const anon = createClient(url, anonKey, { auth: { persistSession: false } })
  const { data: live, error: verErr } = await anon.rpc('schema_version')
  if (verErr) throw new Error(`could not read the database version: ${verErr.message}`)
  if (String(live) < latest) throw new Error(`the database is at migration ${live} but this code expects ${latest} — apply the missing migration(s) first`)
  console.log(`Database at migration ${live} (code expects ${latest}).`)

  const { bots: accounts, created } = await ensureBots(BOT_COUNT)
  const botIds = accounts.map((b) => b.id)
  console.log(`${accounts.length} robot accounts ready${created ? ` (${created} newly created)` : ''}.`)
  if (flags.has('--provision')) process.exit(0)

  const before = await cleanupBots()
  if (Object.values(before).some((n) => n > 0)) console.log(`Cleared leftovers from an earlier run: ${JSON.stringify(before)}`)
  if (flags.has('--cleanup')) process.exit(0)

  // Sign the robots in ONCE for the whole run (the sign-in service allows only a
  // few dozen sign-ins every five minutes) and hand each drill as many as it needs.
  const drills = []
  for (const name of names) drills.push(await DRILLS[name]())
  open = await openBots(Math.max(...drills.map((d) => d.needs)))

  for (const drill of drills) {
    report.section(drill.title)
    try {
      await drill.run({ bots: open.slice(0, drill.needs), botIds, report, openBot })
    } catch (e) {
      report.ok('the drill ran to the end', false, e.message)
    }
    // each drill starts from a clean slate: no rooms, no listeners left over
    await Promise.all(open.map((b) => b.client.removeAllChannels().catch(() => {})))
    await cleanupBots().catch(() => {})
  }
  await Promise.all(open.map((b) => b.close()))
  open = []

  report.section('Tidy up')
  await cleanupBots()
  const left = await botLeftovers(botIds)
  report.ok('nothing a robot made is left on the live site', Object.values(left).every((n) => n === 0), JSON.stringify(left))
} catch (e) {
  console.error(`\nABORTED: ${e.message}`)
  exit = 2
} finally {
  await Promise.all(open.map((b) => b.close().catch(() => {})))
  await cleanupBots().catch(() => {}) // always, even after an abort: never leave robot rooms behind
}

if (exit === 0) {
  const failed = report.failed
  console.log(`\n${report.total - failed.length} of ${report.total} checks passed.`)
  if (failed.length) {
    console.log('Failed:')
    for (const f of failed) console.log(`  - [${f.section}] ${f.label}`)
    exit = 1
  }
}
process.exit(exit)
