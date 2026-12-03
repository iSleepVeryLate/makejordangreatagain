// Which Monopoly board a device starts on. Phones start flat (the 3D scene is the
// main cause of choppy play there); a saved choice always wins.
import test from 'node:test'
import assert from 'node:assert/strict'

let n = 0
// Fresh module per case — capability.js caches its WebGL probe.
async function load({ coarse = false, screen = { width: 1920, height: 1080 }, webgl = true, pref = null, cores = 8, mem = 8 } = {}) {
  const store = new Map(pref ? [['jst_mono_render', pref]] : [])
  globalThis.window = {
    WebGLRenderingContext: webgl ? function () {} : undefined,
    matchMedia: (q) => ({ matches: q.includes('pointer: coarse') ? coarse : false }),
    screen,
  }
  globalThis.document = { createElement: () => ({ getContext: () => (webgl ? {} : null) }) }
  Object.defineProperty(globalThis, 'navigator', { value: { hardwareConcurrency: cores, deviceMemory: mem }, configurable: true })
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) }
  return import(`./capability.js?case=${n++}`)
}

test('a phone starts on the flat board', async () => {
  const c = await load({ coarse: true, screen: { width: 390, height: 844 } })
  assert.equal(c.isPhone(), true)
  assert.equal(c.shouldUse3D(), false)
})

test('a phone held sideways is still a phone', async () => {
  const c = await load({ coarse: true, screen: { width: 844, height: 390 } })
  assert.equal(c.shouldUse3D(), false)
})

test('a powerful phone still starts flat (cores and memory do not matter)', async () => {
  const c = await load({ coarse: true, screen: { width: 430, height: 932 }, cores: 8, mem: 8 })
  assert.equal(c.shouldUse3D(), false)
})

test('a phone owner who chose 3D keeps 3D', async () => {
  const c = await load({ coarse: true, screen: { width: 390, height: 844 }, pref: '3d' })
  assert.equal(c.shouldUse3D(), true)
})

test('choosing 3D on a phone is remembered', async () => {
  const c = await load({ coarse: true, screen: { width: 390, height: 844 } })
  assert.equal(c.shouldUse3D(), false)
  c.setRenderPref('3d')
  assert.equal(c.shouldUse3D(), true)
})

test('a computer starts in 3D', async () => {
  const c = await load({ coarse: false, screen: { width: 1920, height: 1080 } })
  assert.equal(c.isPhone(), false)
  assert.equal(c.shouldUse3D(), true)
})

test('a tablet starts in 3D', async () => {
  const c = await load({ coarse: true, screen: { width: 820, height: 1180 } })
  assert.equal(c.isPhone(), false)
  assert.equal(c.shouldUse3D(), true)
})

test('a touch-screen laptop starts in 3D', async () => {
  const c = await load({ coarse: true, screen: { width: 1366, height: 768 } })
  assert.equal(c.shouldUse3D(), true)
})

test('a narrow browser window on a computer is not a phone', async () => {
  const c = await load({ coarse: false, screen: { width: 1920, height: 1080 } })
  globalThis.window.innerWidth = 380
  assert.equal(c.shouldUse3D(), true)
})

test('a computer owner who chose Lite keeps Lite', async () => {
  const c = await load({ pref: '2d' })
  assert.equal(c.shouldUse3D(), false)
})

test('a clearly weak computer starts flat', async () => {
  const c = await load({ cores: 2 })
  assert.equal(c.shouldUse3D(), false)
})

test('no WebGL means flat, even if 3D was chosen', async () => {
  const c = await load({ webgl: false, pref: '3d' })
  assert.equal(c.shouldUse3D(), false)
})
