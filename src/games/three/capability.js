// ============================================================================
// Capability detection + render-mode preference for the Monopoly board.
//
// Decides 3D vs the retained 2D DOM renderer. A saved choice always wins; with
// none, PHONES start on the flat 2D board (the full 3D scene — shadows, bloom,
// post-processing — is the main cause of choppy play on phones) and everything
// else starts in 3D when WebGL is supported and the device isn't clearly weak.
// SSR-safe (no window → 2D). The choice persists in localStorage so the Lite/3D
// toggle sticks across sessions — a phone owner who wants 3D taps it once.
// ============================================================================

export const RENDER_PREF_KEY = 'jst_mono_render' // '3d' | '2d'

// Cached: each probe creates a throwaway <canvas> + real GL context, and callers
// may invoke this on a hot render path — capability is session-stable, so probe
// once. (SSR is never cached, so the first real client call still probes.)
let _webglProbe
export function supportsWebGL() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false
  if (_webglProbe !== undefined) return _webglProbe
  try {
    const c = document.createElement('canvas')
    _webglProbe = !!(window.WebGLRenderingContext &&
      (c.getContext('webgl2') || c.getContext('webgl') || c.getContext('experimental-webgl')))
  } catch {
    _webglProbe = false
  }
  return _webglProbe
}

// Coarse low-power heuristic: very few cores or very little memory → favour Lite.
// (Conservative — only trips on clearly weak devices so we don't punish phones.)
export function lowPower() {
  if (typeof navigator === 'undefined') return false
  const cores = navigator.hardwareConcurrency
  const mem = navigator.deviceMemory
  if (typeof cores === 'number' && cores > 0 && cores <= 2) return true
  if (typeof mem === 'number' && mem > 0 && mem <= 1) return true
  return false
}
// (reduced-motion is read live by MonopolyGame's useReducedMotion hook, so no
// prefers-reduced-motion helper is exported here.)

// A phone: touch is the main pointer AND the short side of the screen is phone-
// sized. Tablets (touch, but a short side over 600 CSS px) and touch laptops are
// not phones and keep the 3D default. Screen size, not window size, so rotating
// or resizing never flips the answer mid-game.
export const PHONE_SHORT_SIDE_PX = 600
export function isPhone() {
  if (typeof window === 'undefined') return false
  try {
    const coarse = !!window.matchMedia?.('(pointer: coarse)').matches
    if (!coarse) return false
    const w = window.screen?.width
    const h = window.screen?.height
    if (!(w > 0 && h > 0)) return false
    return Math.min(w, h) <= PHONE_SHORT_SIDE_PX
  } catch {
    return false
  }
}

export function getRenderPref() {
  if (typeof localStorage === 'undefined') return null
  try {
    const v = localStorage.getItem(RENDER_PREF_KEY)
    return v === '3d' || v === '2d' ? v : null
  } catch {
    return null
  }
}

export function setRenderPref(v) {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(RENDER_PREF_KEY, v)
  } catch {
    /* private mode / storage disabled — preference just won't persist */
  }
}

// The initial render choice: explicit user pref wins; else 2D on phones, and 3D
// elsewhere when WebGL is available and the device isn't clearly low-power.
// Reduced-motion still gets 3D (the scene honours it with a static camera +
// instant moves) unless WebGL is out.
export function shouldUse3D() {
  if (!supportsWebGL()) return false
  const pref = getRenderPref()
  if (pref) return pref === '3d'
  if (isPhone()) return false
  return !lowPower()
}
