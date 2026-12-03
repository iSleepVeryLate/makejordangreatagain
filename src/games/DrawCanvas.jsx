import { useEffect, useRef, useState } from 'react'
import { Eraser, Undo2, Trash2 } from 'lucide-react'

// Shared whiteboard. The drawer's pointer movements are broadcast as normalised
// (0..1) line segments over the room's ephemeral channel; everyone else replays
// them. Nothing is persisted — strokes live only in memory for the round.
//
// Catching up. Anyone who missed part of the drawing (joined late, refreshed,
// came back from another app) asks for the whole board with { t:'req' } and gets
// { t:'sync', strokes, rk } back. Three things make that dependable:
//   * whoever HAS the drawing answers — the drawer at once, anyone else after a
//     short random wait unless an answer has already gone out. (It used to be
//     the drawer only; and because the handler below is created once, it kept
//     the `canDraw` of the very first turn, so from the second drawer onward
//     nobody answered at all and a reconnecting player saw a blank board.)
//   * the request is repeated when the tab comes back to the front or the
//     connection returns — not just once when the board first appears;
//   * `rk` (the round) is carried on both, so a late answer from the previous
//     round can never paint itself onto the new one.

const PALETTE = ['#15171b', '#e4002b', '#188a3d', '#2563eb', '#f0b428', '#a25bff', '#ffffff']
const SIZES = [3, 7, 14]
const BG = '#fbfbf7'

export default function DrawCanvas({ canDraw, roundKey, sendBroadcast, onMessage }) {
  const wrapRef = useRef(null)
  const canvasRef = useRef(null)
  const ctxRef = useRef(null)
  const strokesRef = useRef([]) // full history: [{ color, size, pts:[{x,y}] }]
  const curRef = useRef(null) // stroke in progress
  const drawingRef = useRef(false)

  const [color, setColor] = useState(PALETTE[0])
  const [size, setSize] = useState(SIZES[1])
  const colorRef = useRef(color)
  const sizeRef = useRef(size)
  useEffect(() => { colorRef.current = color }, [color])
  useEffect(() => { sizeRef.current = size }, [size])
  // the message handler is created once, so it reads these through refs
  const canDrawRef = useRef(canDraw)
  const roundKeyRef = useRef(roundKey)
  canDrawRef.current = canDraw
  roundKeyRef.current = roundKey
  const answerTimerRef = useRef(null)

  // Sharper than 2x buys nothing on a line drawing and costs a lot of memory and
  // redraw time on high-density phone screens.
  const pixelRatio = () => Math.min(2, window.devicePixelRatio || 1)

  // ---- rendering ----
  const sizeCanvas = () => {
    const cv = canvasRef.current
    const wrap = wrapRef.current
    if (!cv || !wrap) return
    const rect = wrap.getBoundingClientRect()
    const dpr = pixelRatio()
    cv.width = Math.round(rect.width * dpr)
    cv.height = Math.round(rect.height * dpr)
    cv.style.height = `${rect.width * 0.62}px` // 1:0.62 board
    const ctx = cv.getContext('2d')
    ctx.scale(dpr, dpr)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctxRef.current = ctx
    redraw()
  }

  const px = () => {
    const cv = canvasRef.current
    const dpr = pixelRatio()
    return { w: cv.width / dpr, h: cv.height / dpr }
  }

  const redraw = () => {
    const ctx = ctxRef.current
    if (!ctx) return
    const { w, h } = px()
    ctx.fillStyle = BG
    ctx.fillRect(0, 0, w, h)
    for (const s of strokesRef.current) drawStroke(s)
  }

  const drawStroke = (s) => {
    const ctx = ctxRef.current
    if (!ctx || !s.pts.length) return
    const { w, h } = px()
    ctx.strokeStyle = s.color
    ctx.lineWidth = s.size
    ctx.beginPath()
    ctx.moveTo(s.pts[0].x * w, s.pts[0].y * h)
    for (let i = 1; i < s.pts.length; i++) ctx.lineTo(s.pts[i].x * w, s.pts[i].y * h)
    if (s.pts.length === 1) ctx.lineTo(s.pts[0].x * w + 0.01, s.pts[0].y * h + 0.01)
    ctx.stroke()
  }

  const drawSegment = (color, sz, a, b) => {
    const ctx = ctxRef.current
    if (!ctx) return
    const { w, h } = px()
    ctx.strokeStyle = color
    ctx.lineWidth = sz
    ctx.beginPath()
    ctx.moveTo(a.x * w, a.y * h)
    ctx.lineTo(b.x * w, b.y * h)
    ctx.stroke()
  }

  // ---- mount: size + inbound message handling ----
  useEffect(() => {
    sizeCanvas()
    const ro = new ResizeObserver(sizeCanvas)
    if (wrapRef.current) ro.observe(wrapRef.current)

    const off = onMessage((p) => {
      if (!p) return
      if (p.t === 'seg') {
        const last = strokesRef.current[strokesRef.current.length - 1]
        // attach to the matching in-flight stroke, or start one
        let s = last && last.id === p.id ? last : null
        if (!s) {
          s = { id: p.id, color: p.color, size: p.size, pts: [p.a] }
          strokesRef.current.push(s)
        }
        s.pts.push(p.b)
        drawSegment(p.color, p.size, p.a, p.b)
      } else if (p.t === 'clear') {
        strokesRef.current = []
        redraw()
      } else if (p.t === 'sync' && Array.isArray(p.strokes)) {
        if (p.rk && p.rk !== roundKeyRef.current) return // an answer for another round
        clearTimeout(answerTimerRef.current) // someone has answered: no need for mine
        // Never swap a fuller board for an emptier one unless it comes from an
        // undo (which the drawer sends with no request behind it).
        if (!p.reply || p.strokes.length >= strokesRef.current.length) {
          strokesRef.current = p.strokes
          redraw()
        }
      } else if (p.t === 'req') {
        if (p.rk && p.rk !== roundKeyRef.current) return
        if (!strokesRef.current.length) return // nothing to share
        const answer = () => sendBroadcast({ t: 'sync', reply: true, rk: roundKeyRef.current, strokes: strokesRef.current })
        clearTimeout(answerTimerRef.current)
        // the drawer answers at once; anyone else who has the drawing answers
        // after a short random wait, unless an answer went out in the meantime
        if (canDrawRef.current) answer()
        else answerTimerRef.current = setTimeout(answer, 250 + Math.random() * 450)
      }
    })

    // Ask for the current board: shortly after appearing (the channel needs a
    // moment to connect), and again whenever the tab or the connection comes back.
    const ask = () => sendBroadcast({ t: 'req', rk: roundKeyRef.current })
    const firstAsk = setTimeout(ask, 500)
    const secondAsk = setTimeout(() => { if (!strokesRef.current.length) ask() }, 2200)
    const onVisible = () => { if (!document.hidden) ask() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', ask)

    return () => {
      ro.disconnect()
      off()
      clearTimeout(firstAsk)
      clearTimeout(secondAsk)
      clearTimeout(answerTimerRef.current)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', ask)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // new round / new drawer -> wipe the board locally
  useEffect(() => {
    strokesRef.current = []
    curRef.current = null
    redraw()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roundKey])

  // ---- drawing (drawer only) ----
  const pointFromEvent = (e) => {
    const rect = canvasRef.current.getBoundingClientRect()
    return {
      x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    }
  }

  const start = (e) => {
    if (!canDraw) return
    e.preventDefault()
    canvasRef.current.setPointerCapture?.(e.pointerId)
    drawingRef.current = true
    const id = `${Date.now()}-${Math.round(performance.now() % 100000)}`
    const pt = pointFromEvent(e)
    const s = { id, color: colorRef.current, size: sizeRef.current, pts: [pt] }
    strokesRef.current.push(s)
    curRef.current = s
    drawStroke(s) // a dot for a tap
  }

  const move = (e) => {
    if (!canDraw || !drawingRef.current) return
    const s = curRef.current
    if (!s) return
    const a = s.pts[s.pts.length - 1]
    const b = pointFromEvent(e)
    s.pts.push(b)
    drawSegment(s.color, s.size, a, b)
    sendBroadcast({ t: 'seg', id: s.id, color: s.color, size: s.size, a, b })
  }

  const end = () => {
    drawingRef.current = false
    curRef.current = null
  }

  const clearBoard = () => {
    strokesRef.current = []
    redraw()
    sendBroadcast({ t: 'clear' })
  }
  const undo = () => {
    strokesRef.current.pop()
    redraw()
    sendBroadcast({ t: 'sync', rk: roundKeyRef.current, strokes: strokesRef.current })
  }

  return (
    <div className="draw-canvas-wrap">
      <div className="draw-canvas-board" ref={wrapRef}>
        <canvas
          ref={canvasRef}
          className="draw-canvas"
          style={{ touchAction: 'none', cursor: canDraw ? 'crosshair' : 'default' }}
          onPointerDown={start}
          onPointerMove={move}
          onPointerUp={end}
          onPointerLeave={end}
          onPointerCancel={end}
        />
      </div>

      {canDraw && (
        <div className="draw-tools">
          <div className="draw-swatches">
            {PALETTE.map((c) => (
              <button
                key={c}
                className={`draw-swatch${color === c ? ' on' : ''}`}
                style={{ background: c }}
                onClick={() => setColor(c)}
                aria-label={`color ${c}`}
              />
            ))}
            <button
              className={`draw-swatch eraser${color === BG ? ' on' : ''}`}
              onClick={() => setColor(BG)}
              aria-label="eraser"
            >
              <Eraser size={14} />
            </button>
          </div>
          <div className="draw-sizes">
            {SIZES.map((s) => (
              <button
                key={s}
                className={`draw-size${size === s ? ' on' : ''}`}
                onClick={() => setSize(s)}
                aria-label={`brush ${s}`}
              >
                <span style={{ width: s + 4, height: s + 4 }} />
              </button>
            ))}
          </div>
          <div className="draw-tool-actions">
            <button className="btn btn-line btn-sm" onClick={undo}><Undo2 size={15} /></button>
            <button className="btn btn-line btn-sm" onClick={clearBoard}><Trash2 size={15} /></button>
          </div>
        </div>
      )}
    </div>
  )
}
