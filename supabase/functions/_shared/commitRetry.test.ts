// Deno tests for commitWithRetry. Run: deno test supabase/functions/_shared/
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { backoffMs, commitWithRetry, DEFAULT_MAX_ATTEMPTS } from './commitRetry.ts'

// A tiny fake game: state = { seq, votes[] }. commit succeeds only at the current seq.
function fakeRoom() {
  const db = { seq: 0, votes: [] as string[] }
  const load = () => Promise.resolve({ seq: db.seq, votes: [...db.votes] })
  const commit = (expected: number, patch: unknown) => {
    if (expected !== db.seq) return Promise.resolve({ conflict: true, seq: db.seq, votes: [...db.votes] })
    db.seq++
    db.votes = (patch as { votes: string[] }).votes
    return Promise.resolve({ seq: db.seq, votes: [...db.votes] })
  }
  return { db, load, commit }
}
const noSleep = () => Promise.resolve()
type S = { seq: number; votes: string[] }
type B = { seq?: number; votes?: string[]; conflict?: boolean; rejected?: boolean; error?: string }

const vote = (who: string) => (s: S) =>
  s.votes.includes(who)
    ? { reply: { rejected: true, error: 'already_voted' } as B }
    : { expectedSeq: s.seq, patch: { votes: [...s.votes, who] } }

Deno.test('an uncontested action commits on the first attempt', async () => {
  const r = fakeRoom()
  const res = await commitWithRetry<S, B>({ first: await r.load(), load: r.load, step: vote('a'), commit: r.commit, retry: true, sleep: noSleep })
  assertEquals(res.outcome, 'ok')
  assertEquals(res.attempts, 1)
  assertEquals(r.db.votes, ['a'])
})

Deno.test('two actions loaded at the same seq: BOTH end up counted', async () => {
  const r = fakeRoom()
  const s0 = await r.load() // both players looked at the same game
  const a = commitWithRetry<S, B>({ first: s0, load: r.load, step: vote('a'), commit: r.commit, retry: true, sleep: noSleep })
  const b = commitWithRetry<S, B>({ first: s0, load: r.load, step: vote('b'), commit: r.commit, retry: true, sleep: noSleep })
  const [ra, rb] = await Promise.all([a, b])
  assertEquals(ra.outcome, 'ok')
  assertEquals(rb.outcome, 'ok')
  assertEquals([...r.db.votes].sort(), ['a', 'b'])
  assertEquals(Math.max(ra.attempts, rb.attempts), 2, 'the loser needed exactly one retry')
})

Deno.test('sixteen at once: every one is counted', async () => {
  const r = fakeRoom()
  const s0 = await r.load()
  const ids = Array.from({ length: 16 }, (_, i) => `p${i}`)
  // real (tiny) waits so the retries interleave the way they do on a server
  const results = await Promise.all(ids.map((id) =>
    commitWithRetry<S, B>({ first: s0, load: r.load, step: vote(id), commit: r.commit, retry: true, maxAttempts: 40, sleep: (ms) => new Promise((x) => setTimeout(x, ms / 20)) })))
  assert(results.every((x) => x.outcome === 'ok'), 'all sixteen committed')
  assertEquals([...r.db.votes].sort(), [...ids].sort())
  assertEquals(r.db.seq, 16)
})

Deno.test('the retry re-validates: an action no longer legal gets the engine\'s reason, not a silent drop', async () => {
  const r = fakeRoom()
  const s0 = await r.load()
  // someone else gets "a"'s vote in first (e.g. the same player's other tab)
  await r.commit(0, { votes: ['a'] })
  const res = await commitWithRetry<S, B>({ first: s0, load: r.load, step: vote('a'), commit: r.commit, retry: true, sleep: noSleep })
  assertEquals(res.outcome, 'reply')
  assertEquals(res.body?.error, 'already_voted')
  assertEquals(res.attempts, 2)
  assertEquals(r.db.votes, ['a'], 'not counted twice')
})

Deno.test('a tick is never retried: losing the race means the work is already done', async () => {
  const r = fakeRoom()
  const s0 = await r.load()
  await r.commit(0, { votes: ['x'] })
  let loads = 0
  const res = await commitWithRetry<S, B>({
    first: s0, load: () => { loads++; return r.load() }, step: (s) => ({ expectedSeq: s.seq, patch: { votes: [...s.votes, 'tick'] } }),
    commit: r.commit, retry: false, sleep: noSleep,
  })
  assertEquals(res.outcome, 'conflict')
  assertEquals(res.body?.conflict, true)
  assertEquals(res.attempts, 1)
  assertEquals(loads, 0)
  assertEquals(r.db.votes, ['x'])
})

Deno.test('it gives up after the limit and returns the latest snapshot', async () => {
  const r = fakeRoom()
  let commits = 0
  const alwaysBeaten = (_e: number, _p: unknown) => { commits++; return Promise.resolve({ conflict: true, seq: 99 }) }
  const res = await commitWithRetry<S, B>({ first: await r.load(), load: r.load, step: vote('a'), commit: alwaysBeaten, retry: true, sleep: noSleep })
  assertEquals(res.outcome, 'conflict')
  assertEquals(res.attempts, DEFAULT_MAX_ATTEMPTS)
  assertEquals(commits, DEFAULT_MAX_ATTEMPTS)
  assertEquals(res.body?.seq, 99)
})

Deno.test('a room that disappears mid-retry is reported as gone', async () => {
  const r = fakeRoom()
  const s0 = await r.load()
  await r.commit(0, { votes: ['x'] })
  const res = await commitWithRetry<S, B>({ first: s0, load: () => Promise.resolve(null), step: vote('a'), commit: r.commit, retry: true, sleep: noSleep })
  assertEquals(res.outcome, 'gone')
})

Deno.test('an engine "nothing to do" answer is returned without committing', async () => {
  const r = fakeRoom()
  let commits = 0
  const res = await commitWithRetry<S, B>({
    first: await r.load(), load: r.load, step: () => ({ reply: { seq: 0 } }),
    commit: (e, p) => { commits++; return r.commit(e, p) }, retry: true, sleep: noSleep,
  })
  assertEquals(res.outcome, 'reply')
  assertEquals(commits, 0)
})

Deno.test('a commit error is not swallowed', async () => {
  const r = fakeRoom()
  let threw = false
  try {
    await commitWithRetry<S, B>({ first: await r.load(), load: r.load, step: vote('a'), commit: () => Promise.reject(new Error('db down')), retry: true, sleep: noSleep })
  } catch (e) { threw = (e as Error).message === 'db down' }
  assert(threw)
})

Deno.test('the wait between attempts is always positive, random, and grows', () => {
  assertEquals(backoffMs(1, () => 0), 20)
  assertEquals(backoffMs(1, () => 1), 100)
  assertEquals(backoffMs(4, () => 1), 340)
  assert(backoffMs(3, () => 0.5) > backoffMs(1, () => 0.5))
})
