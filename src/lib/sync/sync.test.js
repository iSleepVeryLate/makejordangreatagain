import test from 'node:test'
import assert from 'node:assert/strict'
import { sampleFrom, pickBest, noteServerTime, serverNow, serverOffset, seedFromRowTimestamp, hasServerTime, _resetServerClock } from './serverClock.js'
import { isOlder, latestOnly } from './seqGate.js'

// ---------- server clock ----------
test('the server clock is read from the middle of the round trip', () => {
  // asked at 1000, answer at 1200 (200 ms round trip); server said 6100 → at device time 1100 the server read 6100
  const s = sampleFrom(6100, 1000, 1200)
  assert.deepEqual(s, { offset: 5000, rtt: 200 })
})

test('a device clock that is ahead gives a negative offset', () => {
  assert.equal(sampleFrom(1000, 4000, 4100).offset, -3050)
})

test('nonsense is ignored', () => {
  assert.equal(sampleFrom('not a date', 0, 10), null)
  assert.equal(sampleFrom(1000, 50, 10), null) // answer "before" the question
})

test('the quickest exchange is the one trusted', () => {
  const best = pickBest([{ offset: 5200, rtt: 900 }, { offset: 5010, rtt: 40 }, { offset: 5100, rtt: 300 }])
  assert.equal(best.offset, 5010)
})

test('a slow, misleading exchange does not replace a good one', () => {
  _resetServerClock()
  noteServerTime(100_050, 100_000 - 5000, 100_000 - 5000 + 20)     // 20 ms round trip → offset ≈ +5040
  const good = serverOffset()
  noteServerTime(100_000, 100_000 - 5000, 100_000 - 5000 + 4000)   // 4 s round trip, wildly different answer
  assert.equal(serverOffset(), good)
})

test('with no information the device clock is used as it is', () => {
  _resetServerClock()
  assert.equal(serverOffset(), 0)
  assert.equal(hasServerTime(), false)
  assert.ok(Math.abs(serverNow() - Date.now()) < 50)
})

test('a row timestamp is a stopgap that a real exchange replaces', () => {
  _resetServerClock()
  seedFromRowTimestamp(new Date(Date.now() + 7000).toISOString())
  assert.ok(Math.abs(serverOffset() - 7000) < 100)
  assert.equal(hasServerTime(), false)
  const t0 = Date.now()
  noteServerTime(t0 + 3000, t0, t0 + 10)
  assert.ok(Math.abs(serverOffset() - 2995) < 5)
  assert.equal(hasServerTime(), true)
  seedFromRowTimestamp(new Date(Date.now() + 99000).toISOString()) // ignored once a real one exists
  assert.ok(Math.abs(serverOffset() - 2995) < 5)
})

// ---------- never go backwards ----------
test('an older picture of the game is refused', () => {
  assert.equal(isOlder({ seq: 12 }, { seq: 11 }), true)
})

test('the same or a newer picture is accepted', () => {
  assert.equal(isOlder({ seq: 12 }, { seq: 12 }), false)
  assert.equal(isOlder({ seq: 12 }, { seq: 13 }), false)
})

test('with nothing to compare against, the update is accepted', () => {
  assert.equal(isOlder(null, { seq: 1 }), false)
  assert.equal(isOlder({ seq: 5 }, null), false)
  assert.equal(isOlder({}, { seq: 3 }), false)        // old server without the counter
  assert.equal(isOlder({ seq: 3 }, { phase: 'x' }), false)
})

test('answers that come back out of order: only the newest question counts', () => {
  const gate = latestOnly()
  const slow = gate.ticket()   // asked first…
  const fast = gate.ticket()   // …asked second
  assert.equal(gate.accept(fast), true)   // second answer arrives first: used
  assert.equal(gate.accept(slow), false)  // first answer arrives late: ignored
  const next = gate.ticket()
  assert.equal(gate.accept(next), true)
  assert.equal(gate.accept(next), false)  // never twice
})
