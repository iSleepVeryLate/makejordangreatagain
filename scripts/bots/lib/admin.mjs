// THE ONLY MODULE THAT HOLDS THE ADMIN KEY.
//
// It exports exactly three capabilities — make sure the robot accounts exist,
// hand out a one-time sign-in token for a ROBOT account, and clean up what
// robots left behind. Drill files must never import this module (run.mjs and
// session.mjs do); `npm run check:bots` fails the build if one does.
//
// Every function refuses any account that does not match the robot address
// pattern, so even a bug elsewhere in the harness cannot act on a real member.
import { createClient } from '@supabase/supabase-js'
import { loadEnv } from './env.mjs'

export const BOT_COUNT = 16
// .invalid is a reserved top-level domain: mail to it can never be delivered.
export const BOT_DOMAIN = 'bots.jordanstandtall.invalid'
const BOT_EMAIL_RE = new RegExp(`^jst-bot-(0[1-9]|1[0-6])@${BOT_DOMAIN.replaceAll('.', '\\.')}$`)

export const botEmail = (n) => `jst-bot-${String(n).padStart(2, '0')}@${BOT_DOMAIN}`
export function assertBotEmail(email) {
  if (!BOT_EMAIL_RE.test(String(email))) throw new Error(`refusing: "${email}" is not a robot account`)
}

let client
async function admin() {
  if (!client) {
    const { url, serviceKey } = await loadEnv()
    client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
  }
  return client
}

async function listBotUsers() {
  const a = await admin()
  const found = new Map()
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await a.auth.admin.listUsers({ page, perPage: 200 })
    if (error) throw new Error(`listUsers: ${error.message}`)
    for (const u of data.users) if (BOT_EMAIL_RE.test(u.email || '')) found.set(u.email, u)
    if (data.users.length < 200) break
  }
  return found
}

// Create any missing robot accounts and make sure every one is flagged is_bot.
// Idempotent. Returns [{ n, id, email }].
export async function ensureBots(count = BOT_COUNT) {
  if (count < 1 || count > BOT_COUNT) throw new Error(`count must be 1..${BOT_COUNT}`)
  const a = await admin()
  const existing = await listBotUsers()
  const bots = []
  let created = 0
  for (let n = 1; n <= count; n++) {
    const email = botEmail(n)
    assertBotEmail(email)
    let user = existing.get(email)
    if (!user) {
      const nn = String(n).padStart(2, '0')
      // Sign-ups are Discord-only (migration 0030). A robot account may be
      // created only with a one-time slip for its exact address, which the
      // service role asks the database for here.
      const { error: slipErr } = await a.rpc('bot_signup_ticket', { p_n: n })
      if (slipErr) throw new Error(`bot_signup_ticket(${n}): ${slipErr.message}`)
      const { data, error } = await a.auth.admin.createUser({
        email,
        email_confirm: true, // no password is ever set: only a minted token can sign these in
        user_metadata: { user_name: `robot-${nn}`, full_name: `Robot ${nn}`, global_name: `Robot ${nn} (test player)` },
        app_metadata: { is_bot: true },
      })
      if (error) throw new Error(`createUser ${email}: ${error.message}`)
      user = data.user
      created++
    }
    bots.push({ n, id: user.id, email })
  }
  // Flag the profiles (the signup trigger made them with is_bot = false).
  const ids = bots.map((b) => b.id)
  const { error: flagErr } = await a.from('profiles').update({ is_bot: true }).in('id', ids).eq('is_bot', false)
  if (flagErr) throw new Error(`flagging robot profiles: ${flagErr.message}`)
  const { data: rows, error: readErr } = await a.from('profiles').select('id,is_bot').in('id', ids)
  if (readErr) throw new Error(`reading robot profiles: ${readErr.message}`)
  const flagged = new Set((rows || []).filter((r) => r.is_bot).map((r) => r.id))
  const missing = bots.filter((b) => !flagged.has(b.id))
  if (missing.length) throw new Error(`robot profile(s) not flagged: ${missing.map((b) => b.email).join(', ')}`)
  return { bots, created }
}

// A single-use sign-in token for robot n. (No password exists for these accounts.)
export async function mintBotToken(n) {
  const email = botEmail(n)
  assertBotEmail(email)
  const a = await admin()
  const { data, error } = await a.auth.admin.generateLink({ type: 'magiclink', email })
  if (error) throw new Error(`generateLink ${email}: ${error.message}`)
  const token_hash = data?.properties?.hashed_token
  if (!token_hash) throw new Error(`generateLink ${email}: no token returned`)
  return { email, token_hash }
}

// Delete every room in which ALL participants are robots; reset robot stats.
export async function cleanupBots() {
  const a = await admin()
  const { data, error } = await a.rpc('bot_cleanup')
  if (error) throw new Error(`bot_cleanup: ${error.message}`)
  return data
}

// What robots currently have open (for the "nothing left behind" check).
export async function botLeftovers(ids) {
  const a = await admin()
  const count = async (table, col) => {
    const { count: n, error } = await a.from(table).select('*', { count: 'exact', head: true }).in(col, ids)
    if (error) throw new Error(`${table}: ${error.message}`)
    return n || 0
  }
  return {
    matches: await count('matches', 'player1'),
    draw_rooms: await count('draw_rooms', 'host'),
    monopoly_rooms: await count('monopoly_rooms', 'host'),
    mundass_rooms: await count('mundass_rooms', 'host'),
    notifications: await count('notifications', 'user_id'),
  }
}
