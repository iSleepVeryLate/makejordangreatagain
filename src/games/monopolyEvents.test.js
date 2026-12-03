import test from 'node:test'
import assert from 'node:assert/strict'
import { newLogEvents, latestStamp } from './monopolyEvents.js'

// the server's log: newest 40 entries, each stamped with the time of its action
function serverLog(steps) {
  const log = []
  for (const [ts, ...kinds] of steps) for (const k of kinds) log.push({ ts, k })
  return log.slice(-40)
}

test('new entries are picked out of a short log', () => {
  const log = serverLog([[100, 'roll'], [200, 'buy'], [300, 'roll', 'pass_go']])
  const { events, stamp } = newLogEvents(log, 200)
  assert.deepEqual(events.map((e) => e.k), ['roll', 'pass_go'])
  assert.equal(stamp, 300)
})

test('nothing new means nothing reported', () => {
  const log = serverLog([[100, 'roll'], [200, 'buy']])
  assert.deepEqual(newLogEvents(log, 200), { events: [], stamp: 200 })
})

test('it keeps working once the log is full (the bug: after 40 entries nothing was ever "new")', () => {
  // 60 moves, one log entry each → the log holds entries 21..60, length stuck at 40
  const steps = Array.from({ length: 60 }, (_, i) => [1000 + i, 'roll'])
  let seen = 0
  let heard = 0
  for (let n = 1; n <= 60; n++) {
    const log = serverLog(steps.slice(0, n))
    assert.ok(log.length <= 40)
    const { events, stamp } = newLogEvents(log, seen)
    heard += events.length
    seen = stamp
  }
  assert.equal(heard, 60, 'every one of the 60 rolls was noticed')
})

test('counting by length — the old way — goes deaf at 40', () => {
  const steps = Array.from({ length: 60 }, (_, i) => [1000 + i, 'roll'])
  let lastLen = 0
  let heard = 0
  for (let n = 1; n <= 60; n++) {
    const log = serverLog(steps.slice(0, n))
    heard += log.slice(lastLen).length
    lastLen = log.length
  }
  assert.equal(heard, 40, 'the old method hears only the first 40')
})

test('several entries written by one action arrive together', () => {
  const log = serverLog([[100, 'roll'], [200, 'roll', 'pass_go', 'card', 'pay']])
  assert.equal(newLogEvents(log, 100).events.length, 4)
})

test('a new game (log cleared) starts clean', () => {
  assert.deepEqual(newLogEvents([], 5000), { events: [], stamp: 5000 })
  const fresh = serverLog([[6000, 'roll']])
  assert.equal(newLogEvents(fresh, 5000).events.length, 1)
})

test('first look at a game: remember where the log is, replay nothing', () => {
  const log = serverLog([[100, 'roll'], [200, 'buy']])
  assert.equal(latestStamp(log), 200)
  assert.deepEqual(newLogEvents(log, latestStamp(log)).events, [])
})

test('bad input is harmless', () => {
  assert.deepEqual(newLogEvents(null, 7), { events: [], stamp: 7 })
  assert.equal(latestStamp(undefined), 0)
  assert.equal(newLogEvents([null, { k: 'x' }, { ts: 9, k: 'y' }], 0).events.length, 1)
})
