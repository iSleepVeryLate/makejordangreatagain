// Signed-in robot players. Each one is an ordinary supabase-js client holding a
// real session for a robot account — it can do exactly what a member's browser
// can do, through the same RPCs, Edge Functions and realtime channels.
import { createClient } from '@supabase/supabase-js'
import { loadEnv } from './env.mjs'
import { mintBotToken, assertBotEmail, BOT_COUNT } from './admin.mjs'

export async function openBot(n) {
  const { url, anonKey } = await loadEnv()
  const { email, token_hash } = await mintBotToken(n)
  const client = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data, error } = await client.auth.verifyOtp({ token_hash, type: 'email' })
  if (error || !data?.session) throw new Error(`robot ${n} could not sign in: ${error?.message || 'no session'}`)

  // HARD GUARD: the signed-in account must be a robot — by address AND by the
  // server-side flag. Anything else is signed straight back out.
  const { data: prof, error: profErr } = await client.from('profiles').select('id,is_bot,username,global_name').eq('id', data.user.id).maybeSingle()
  try {
    assertBotEmail(data.user.email)
    if (profErr || !prof?.is_bot) throw new Error(`refusing: ${email} is not flagged as a robot on the server`)
  } catch (e) {
    await client.auth.signOut().catch(() => {})
    throw e
  }

  const bot = {
    n,
    id: data.user.id,
    name: prof.global_name || prof.username,
    client,
    token: data.session.access_token,
    // The raw session, for opening the real website as this robot (lib/browser.mjs).
    session: data.session,
    // rpc that returns { data, error } with the error flattened to its message
    async rpc(fn, args) {
      const { data: d, error: e } = await client.rpc(fn, args)
      return { data: d, error: e ? e.message : null }
    },
    // Edge Function call that returns { data, error, status } and never throws
    async fn(name, body) {
      const { data: d, error: e } = await client.functions.invoke(name, { body })
      if (!e) return { data: d, error: null, status: 200 }
      let msg = e.message
      let status = e.context?.status || 0
      try {
        const j = await e.context?.json?.()
        if (j?.error) msg = j.error
      } catch { /* not json */ }
      return { data: null, error: msg, status }
    },
    async close() {
      await client.removeAllChannels().catch(() => {})
      await client.auth.signOut().catch(() => {})
    },
  }
  return bot
}

export async function openBots(count) {
  if (count > BOT_COUNT) throw new Error(`only ${BOT_COUNT} robots exist`)
  const bots = []
  for (let n = 1; n <= count; n++) bots.push(await openBot(n)) // sequential: gentle on the sign-in rate limit
  return bots
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Check in every 15 s the way an open browser tab does ("I am still here").
// Returns stop(): after that the robot is "quiet", like a phone flipped to
// another app. beat() checks in once (what a returning tab does).
export function keepAlive(bot, system, roomId) {
  const beat = () => bot.rpc('room_beat', { p_system: system, p_room: roomId })
  const first = beat()
  const iv = setInterval(beat, 15000)
  return { ready: first, beat, stop: () => clearInterval(iv) }
}

// Listen to one table row's live updates the way the website does. Resolves once
// the database change feed is actually flowing (a little after the connection
// itself opens — changes made in that gap are not delivered, which is why the
// website also re-reads on connect). Returns { events, ready, close }.
export async function watchRow(bot, { channel, table, filter }) {
  const events = []
  let feedOn = false
  const ch = bot.client.channel(channel)
  ch.on('postgres_changes', { event: 'UPDATE', schema: 'public', table, filter }, (p) => events.push({ at: Date.now(), row: p.new }))
  ch.on('system', {}, (m) => { if (/PostgreSQL/i.test(m?.message || '') && m?.status === 'ok') feedOn = true })
  const subscribed = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 8000)
    ch.subscribe((s) => { if (s === 'SUBSCRIBED') { clearTimeout(t); resolve(true) } })
  })
  const ready = subscribed && !!(await until(() => feedOn, { ms: 8000, every: 50 }))
  return { events, ready, channel: ch, close: () => bot.client.removeChannel(ch) }
}

// Wait until fn() returns something truthy (polling), or give up after `ms`.
export async function until(fn, { ms = 8000, every = 250 } = {}) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() >= end) return null
    await sleep(every)
  }
}
