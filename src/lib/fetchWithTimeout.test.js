// The 12-second limit on server calls: nothing may hang forever.
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeFetchWithTimeout, isNoAnswerError } from './fetchWithTimeout.js'

// a fetch that only settles when its signal aborts (i.e. a server that never answers)
const neverAnswers = (_input, init) => new Promise((_resolve, reject) => {
  init.signal.addEventListener('abort', () => reject(init.signal.reason))
})

test('a server that never answers is given up on after the limit', async () => {
  const f = makeFetchWithTimeout(neverAnswers, 30)
  const started = Date.now()
  await assert.rejects(f('https://x.test/rpc'), (e) => e.name === 'TimeoutError')
  assert.ok(Date.now() - started < 500, 'gave up promptly')
})

test('the give-up is recognised as "no answer" so the player gets the right message', async () => {
  const f = makeFetchWithTimeout(neverAnswers, 20)
  const err = await f('https://x.test/rpc').catch((e) => e)
  assert.equal(isNoAnswerError(err), true)
})

test('a normal answer passes straight through, with the request untouched', async () => {
  let seen
  const f = makeFetchWithTimeout(async (input, init) => { seen = { input, init }; return 'ok' }, 50)
  assert.equal(await f('https://x.test/a', { method: 'POST', body: '{}' }), 'ok')
  assert.equal(seen.input, 'https://x.test/a')
  assert.equal(seen.init.method, 'POST')
  assert.equal(seen.init.body, '{}')
  assert.ok(seen.init.signal, 'a signal was attached')
})

test('a quick answer is not aborted later (the timer is cancelled)', async () => {
  let signal
  const f = makeFetchWithTimeout(async (_i, init) => { signal = init.signal; return 'ok' }, 20)
  await f('https://x.test/a')
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(signal.aborted, false)
})

test('a caller that brings its own signal keeps control (no limit added)', async () => {
  const own = new AbortController()
  let passed
  const f = makeFetchWithTimeout(async (_i, init) => { passed = init.signal; await new Promise((r) => setTimeout(r, 60)); return 'late but fine' }, 10)
  assert.equal(await f('https://x.test/a', { signal: own.signal }), 'late but fine')
  assert.equal(passed, own.signal)
})

test('a failed request still cancels the timer and reports the real error', async () => {
  const f = makeFetchWithTimeout(async () => { throw new TypeError('Failed to fetch') }, 20)
  const err = await f('https://x.test/a').catch((e) => e)
  assert.equal(err.message, 'Failed to fetch')
  assert.equal(isNoAnswerError(err), true)
})

test('ordinary game answers are NOT mistaken for a dropped connection', () => {
  for (const msg of ['Not your turn', 'Room not found', 'Too soon to claim a timeout', 'cap:5', 'Illegal move', 'forbidden']) {
    assert.equal(isNoAnswerError({ message: msg }), false, msg)
    assert.equal(isNoAnswerError(msg), false, msg)
  }
})

test('the wordings different browsers use for a dropped connection are recognised', () => {
  for (const msg of ['TypeError: Failed to fetch', 'NetworkError when attempting to fetch resource.', 'Load failed', 'AbortError: signal is aborted without reason', 'Failed to send a request to the Edge Function']) {
    assert.equal(isNoAnswerError({ message: msg }), true, msg)
  }
  assert.equal(isNoAnswerError({ name: 'FunctionsFetchError', message: 'x' }), true)
  assert.equal(isNoAnswerError(null), false)
})
