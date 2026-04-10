'use client'
import { useState, useRef, useEffect, useCallback, useId } from 'react'
import {
  Pen, Square, Circle, ArrowRight, StickyNote, Eraser, MousePointer2,
  Undo2, Redo2, Trash2,
} from 'lucide-react'
import { clsx } from 'clsx'
import { getCollabSocket } from '@/lib/collabSocket'
import { IS_WEB } from '@/lib/web-adapter'

// ── Types ─────────────────────────────────────────────────────────────────────

type DrawTool = 'select' | 'pen' | 'rect' | 'ellipse' | 'arrow' | 'sticky' | 'eraser'

interface StrokePoint { x: number; y: number }

interface Stroke {
  id:      string
  tool:    DrawTool
  color:   string
  width:   number
  points:  StrokePoint[]
  text?:   string
  rect?:   { x: number; y: number; w: number; h: number }
}

// ── Constants ─────────────────────────────────────────────────────────────────

const PRESET_COLORS = [
  '#e2e8f0',  // off-white (main drawing)
  '#60a5fa',  // blue
  '#34d399',  // green
  '#f87171',  // red
  '#fbbf24',  // amber
  '#a78bfa',  // violet
]

const STROKE_WIDTHS = [1.5, 3, 6, 12]

const TOOLS: { id: DrawTool; Icon: React.ElementType; tip: string }[] = [
  { id: 'select',  Icon: MousePointer2, tip: 'Select (V)' },
  { id: 'pen',     Icon: Pen,           tip: 'Pen (P)' },
  { id: 'rect',    Icon: Square,        tip: 'Rectangle (R)' },
  { id: 'ellipse', Icon: Circle,        tip: 'Ellipse (E)' },
  { id: 'arrow',   Icon: ArrowRight,    tip: 'Arrow (A)' },
  { id: 'sticky',  Icon: StickyNote,    tip: 'Sticky Note (S)' },
  { id: 'eraser',  Icon: Eraser,        tip: 'Eraser (X)' },
]

function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
}

// ── SVG helpers ───────────────────────────────────────────────────────────────

function polylinePoints(pts: StrokePoint[]): string {
  return pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
}

function arrowPath(pts: StrokePoint[]): string {
  if (pts.length < 2) return ''
  const s = pts[0]
  const e = pts[pts.length - 1]
  const dx = e.x - s.x
  const dy = e.y - s.y
  const len = Math.hypot(dx, dy)
  if (len < 2) return `M${s.x},${s.y}L${e.x},${e.y}`
  const ux = dx / len
  const uy = dy / len
  const headLen = Math.min(18, len * 0.35)
  const ax = e.x - ux * headLen
  const ay = e.y - uy * headLen
  const px = -uy * headLen * 0.45
  const py =  ux * headLen * 0.45
  return `M${s.x},${s.y}L${e.x},${e.y} M${ax + px},${ay + py}L${e.x},${e.y}L${ax - px},${ay - py}`
}

// ── Stroke renderer ───────────────────────────────────────────────────────────

function StrokeShape({ stroke }: { stroke: Stroke }) {
  const { tool, color, width, points, rect, text } = stroke
  const r = rect

  switch (tool) {
    case 'pen':
      if (points.length < 2) return null
      return (
        <polyline
          points={polylinePoints(points)}
          fill="none"
          stroke={color}
          strokeWidth={width}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )
    case 'rect':
      if (!r) return null
      return (
        <rect
          x={Math.min(r.x, r.x + r.w)}
          y={Math.min(r.y, r.y + r.h)}
          width={Math.abs(r.w)}
          height={Math.abs(r.h)}
          fill="none"
          stroke={color}
          strokeWidth={width}
          strokeLinejoin="round"
        />
      )
    case 'ellipse':
      if (!r) return null
      return (
        <ellipse
          cx={r.x + r.w / 2}
          cy={r.y + r.h / 2}
          rx={Math.abs(r.w) / 2}
          ry={Math.abs(r.h) / 2}
          fill="none"
          stroke={color}
          strokeWidth={width}
        />
      )
    case 'arrow':
      if (points.length < 2) return null
      return (
        <path
          d={arrowPath(points)}
          fill="none"
          stroke={color}
          strokeWidth={width}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )
    case 'sticky':
      if (!r) return null
      return (
        <g>
          <rect
            x={Math.min(r.x, r.x + r.w)}
            y={Math.min(r.y, r.y + r.h)}
            width={Math.max(Math.abs(r.w), 120)}
            height={Math.max(Math.abs(r.h), 80)}
            rx={6}
            fill={color}
            fillOpacity={0.18}
            stroke={color}
            strokeWidth={1.5}
          />
          {text && (
            <foreignObject
              x={Math.min(r.x, r.x + r.w) + 8}
              y={Math.min(r.y, r.y + r.h) + 8}
              width={Math.max(Math.abs(r.w), 120) - 16}
              height={Math.max(Math.abs(r.h), 80) - 16}
            >
              <div
                // @ts-expect-error xmlns needed for foreignObject
                xmlns="http://www.w3.org/1999/xhtml"
                style={{
                  fontSize: 12,
                  color,
                  wordBreak: 'break-word',
                  whiteSpace: 'pre-wrap',
                  fontFamily: 'inherit',
                  lineHeight: 1.4,
                }}
              >
                {text}
              </div>
            </foreignObject>
          )}
        </g>
      )
    default:
      return null
  }
}

// ── Main component ────────────────────────────────────────────────────────────

export default function Whiteboard({ socket: socketProp }: { socket?: import('@/lib/collabSocket').CollabSocket | null }) {
  const svgRef = useRef<SVGSVGElement>(null)

  // Usar el socket prop si se pasa, si no fallback al singleton global.
  // El socket se usa en los effects como dependencia para re-suscribir si cambia.
  const socket = socketProp ?? getCollabSocket()

  const [strokes,       setStrokes]       = useState<Stroke[]>([])
  const [undoStack,     setUndoStack]     = useState<Stroke[][]>([])
  const [redoStack,     setRedoStack]     = useState<Stroke[][]>([])
  const [tool,          setTool]          = useState<DrawTool>('pen')
  const [color,         setColor]         = useState(PRESET_COLORS[0])
  const [strokeWidth,   setStrokeWidth]   = useState(STROKE_WIDTHS[0])
  const [drawing,       setDrawing]       = useState(false)
  const [wipId,         setWipId]         = useState<string | null>(null)
  const [stickyText,    setStickyText]    = useState('')
  const [pendingStickyRect, setPendingStickyRect] = useState<Stroke['rect'] | null>(null)

  const isRemoteUpdate = useRef(false)
  const strokesRef     = useRef(strokes)
  strokesRef.current   = strokes

  // ── Sync receive ────────────────────────────────────────────────────────────

  useEffect(() => {
    if (!IS_WEB || !socket) return
    const unsub = socket.onE2E<{ strokes: Stroke[] }>('collab:whiteboard:stroke', (payload) => {
      if (!payload?.strokes) return
      isRemoteUpdate.current = true
      setStrokes(payload.strokes)
    })
    // Pedir estado actual al unirse — broadcast vacío para que el que tiene
    // el estado lo reenvíe (cualquier cambio lo relanzará el send effect)
    socket.sendE2E('collab:whiteboard:request', {}).catch(() => {})
    return unsub
  }, [socket]) // re-suscribir si el socket cambia (reconexión, cambio de proyecto)

  // ── Sync send ────────────────────────────────────────────────────────────────

  useEffect(() => {
    if (!IS_WEB || !socket) return
    if (isRemoteUpdate.current) { isRemoteUpdate.current = false; return }
    const t = setTimeout(() => {
      socket.sendE2E('collab:whiteboard:stroke', { strokes: strokesRef.current }).catch(() => {})
    }, 100)
    return () => clearTimeout(t)
  }, [strokes, socket]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Responder a peticiones de estado inicial ─────────────────────────────────

  useEffect(() => {
    if (!IS_WEB || !socket) return
    const unsub = socket.onE2E('collab:whiteboard:request', () => {
      // Alguien se unió y pide el estado — responder con el estado actual
      socket.sendE2E('collab:whiteboard:stroke', { strokes: strokesRef.current }).catch(() => {})
    })
    return unsub
  }, [socket])

  // ── Keyboard shortcuts ───────────────────────────────────────────────────────

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      switch (e.key.toLowerCase()) {
        case 'v': setTool('select');  break
        case 'p': setTool('pen');     break
        case 'r': setTool('rect');    break
        case 'e': setTool('ellipse'); break
        case 'a': setTool('arrow');   break
        case 's': setTool('sticky');  break
        case 'x': setTool('eraser');  break
        case 'z':
          if (e.ctrlKey || e.metaKey) {
            if (e.shiftKey) handleRedo(); else handleUndo()
          }
          break
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undoStack, redoStack]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Undo / Redo ──────────────────────────────────────────────────────────────

  function pushUndo(prev: Stroke[]) {
    setUndoStack(s => [...s.slice(-49), prev])
    setRedoStack([])
  }

  function handleUndo() {
    setUndoStack(stack => {
      if (stack.length === 0) return stack
      const prev = stack[stack.length - 1]
      setRedoStack(r => [...r, strokesRef.current])
      setStrokes(prev)
      return stack.slice(0, -1)
    })
  }

  function handleRedo() {
    setRedoStack(stack => {
      if (stack.length === 0) return stack
      const next = stack[stack.length - 1]
      setUndoStack(u => [...u, strokesRef.current])
      setStrokes(next)
      return stack.slice(0, -1)
    })
  }

  function handleClear() {
    pushUndo(strokesRef.current)
    setStrokes([])
  }

  // ── SVG coordinate helper ────────────────────────────────────────────────────

  function svgCoords(e: React.MouseEvent): StrokePoint {
    const svg = svgRef.current
    if (!svg) return { x: e.clientX, y: e.clientY }
    const rect = svg.getBoundingClientRect()
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    }
  }

  // ── Mouse handlers ───────────────────────────────────────────────────────────

  function onMouseDown(e: React.MouseEvent<SVGSVGElement>) {
    if (e.button !== 0) return
    const pt = svgCoords(e)

    if (tool === 'eraser') {
      setDrawing(true)
      return
    }

    if (tool === 'select') return

    const id = uid()
    setWipId(id)
    setDrawing(true)
    pushUndo(strokesRef.current)

    const base: Stroke = { id, tool, color, width: strokeWidth, points: [pt] }

    if (tool === 'pen' || tool === 'arrow') {
      setStrokes(s => [...s, base])
    } else {
      // rect / ellipse / sticky: store origin as first point, rect will be computed on move
      setStrokes(s => [...s, { ...base, rect: { x: pt.x, y: pt.y, w: 0, h: 0 } }])
    }
  }

  function onMouseMove(e: React.MouseEvent<SVGSVGElement>) {
    if (!drawing || !wipId) return
    const pt = svgCoords(e)

    if (tool === 'eraser') {
      const eraseRadius = strokeWidth * 4 + 8
      setStrokes(s => s.filter(stroke => {
        if (stroke.tool === 'pen' || stroke.tool === 'arrow') {
          return !stroke.points.some(p =>
            Math.hypot(p.x - pt.x, p.y - pt.y) < eraseRadius,
          )
        }
        if (stroke.rect) {
          const cx = stroke.rect.x + stroke.rect.w / 2
          const cy = stroke.rect.y + stroke.rect.h / 2
          return Math.hypot(cx - pt.x, cy - pt.y) > eraseRadius
        }
        return true
      }))
      return
    }

    setStrokes(s => s.map(stroke => {
      if (stroke.id !== wipId) return stroke
      if (tool === 'pen' || tool === 'arrow') {
        return { ...stroke, points: [...stroke.points, pt] }
      }
      // shape tools: update rect from origin
      const origin = stroke.points[0]
      return { ...stroke, rect: { x: origin.x, y: origin.y, w: pt.x - origin.x, h: pt.y - origin.y } }
    }))
  }

  function onMouseUp(e: React.MouseEvent<SVGSVGElement>) {
    if (!drawing) return
    setDrawing(false)

    if (tool === 'sticky' && wipId) {
      // Capture the completed sticky rect and ask for text
      const wip = strokesRef.current.find(s => s.id === wipId)
      if (wip?.rect) {
        const r = wip.rect
        // Only prompt if the rect is large enough to be intentional
        if (Math.abs(r.w) > 20 || Math.abs(r.h) > 20) {
          setPendingStickyRect(r)
          setStickyText('')
        }
      }
    }

    setWipId(null)
  }

  function commitStickyText() {
    if (!pendingStickyRect) return
    const r = pendingStickyRect
    setPendingStickyRect(null)
    // Update the last sticky stroke with the entered text
    setStrokes(s => {
      const idx = [...s].reverse().findIndex(st => st.tool === 'sticky' && !st.text && st.rect)
      if (idx === -1) return s
      const realIdx = s.length - 1 - idx
      const updated = [...s]
      updated[realIdx] = { ...updated[realIdx], text: stickyText }
      return updated
    })
    setStickyText('')
  }

  // ── Render ───────────────────────────────────────────────────────────────────

  return (
    <div className="flex flex-col h-full bg-[var(--bg)] overflow-hidden select-none">

      {/* Toolbar */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-[var(--border)] bg-[var(--surface-1)] flex-shrink-0 flex-wrap">

        {/* Tools */}
        <div className="flex items-center gap-0.5">
          {TOOLS.map(({ id, Icon, tip }) => (
            <button
              key={id}
              title={tip}
              onClick={() => setTool(id)}
              className={clsx(
                'w-7 h-7 flex items-center justify-center rounded transition-colors cursor-pointer border-0',
                tool === id
                  ? 'bg-[var(--active)] text-[var(--fg)]'
                  : 'text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--hover)]',
              )}
            >
              <Icon size={14} />
            </button>
          ))}
        </div>

        <div className="w-px h-4 bg-[var(--border)] flex-shrink-0" />

        {/* Colors */}
        <div className="flex items-center gap-1">
          {PRESET_COLORS.map(c => (
            <button
              key={c}
              title={c}
              onClick={() => setColor(c)}
              style={{ background: c }}
              className={clsx(
                'w-4 h-4 rounded-full cursor-pointer border transition-transform',
                color === c
                  ? 'border-[var(--fg)] scale-125'
                  : 'border-transparent hover:scale-110',
              )}
            />
          ))}
        </div>

        <div className="w-px h-4 bg-[var(--border)] flex-shrink-0" />

        {/* Stroke widths */}
        <div className="flex items-center gap-1">
          {STROKE_WIDTHS.map(w => (
            <button
              key={w}
              title={`Width ${w}px`}
              onClick={() => setStrokeWidth(w)}
              className={clsx(
                'w-6 h-6 flex items-center justify-center rounded cursor-pointer border-0 transition-colors',
                strokeWidth === w
                  ? 'bg-[var(--active)]'
                  : 'hover:bg-[var(--hover)]',
              )}
            >
              <div
                style={{
                  width:        Math.min(w * 3, 18),
                  height:       Math.max(1, Math.min(w, 6)),
                  borderRadius: 99,
                  background:   color,
                }}
              />
            </button>
          ))}
        </div>

        <div className="flex-1" />

        {/* Undo / Redo / Clear */}
        <button
          title="Undo (Ctrl+Z)"
          onClick={handleUndo}
          disabled={undoStack.length === 0}
          className="w-7 h-7 flex items-center justify-center rounded transition-colors cursor-pointer border-0 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--hover)] disabled:opacity-30 disabled:cursor-not-allowed"
        >
          <Undo2 size={14} />
        </button>
        <button
          title="Redo (Ctrl+Shift+Z)"
          onClick={handleRedo}
          disabled={redoStack.length === 0}
          className="w-7 h-7 flex items-center justify-center rounded transition-colors cursor-pointer border-0 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--hover)] disabled:opacity-30 disabled:cursor-not-allowed"
        >
          <Redo2 size={14} />
        </button>
        <button
          title="Clear board"
          onClick={handleClear}
          disabled={strokes.length === 0}
          className="w-7 h-7 flex items-center justify-center rounded transition-colors cursor-pointer border-0 text-[var(--fg-muted)] hover:text-red-400 hover:bg-[var(--hover)] disabled:opacity-30 disabled:cursor-not-allowed"
        >
          <Trash2 size={14} />
        </button>
      </div>

      {/* Canvas */}
      <div className="flex-1 relative overflow-hidden">
        <svg
          ref={svgRef}
          className="absolute inset-0 w-full h-full"
          style={{ cursor: tool === 'eraser' ? 'cell' : tool === 'select' ? 'default' : 'crosshair' }}
          onMouseDown={onMouseDown}
          onMouseMove={onMouseMove}
          onMouseUp={onMouseUp}
          onMouseLeave={onMouseUp}
        >
          {/* Grid dots */}
          <defs>
            <pattern id="wb-grid" width="24" height="24" patternUnits="userSpaceOnUse">
              <circle cx="0" cy="0" r="0.8" fill="var(--fg-faint)" fillOpacity="0.3" />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill="url(#wb-grid)" />

          {/* Strokes */}
          {strokes.map(stroke => (
            <StrokeShape key={stroke.id} stroke={stroke} />
          ))}
        </svg>

        {/* Empty state hint */}
        {strokes.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <p className="text-xs text-[var(--fg-faint)] select-none">
              Pick a tool and start drawing
            </p>
          </div>
        )}
      </div>

      {/* Sticky note text modal */}
      {pendingStickyRect && (
        <div
          className="absolute inset-0 flex items-center justify-center"
          style={{ background: 'rgba(0,0,0,0.45)', zIndex: 50 }}
          onClick={() => { setPendingStickyRect(null) }}
        >
          <div
            className="flex flex-col gap-3 rounded-xl p-4"
            style={{ background: 'var(--surface-1)', border: '1px solid var(--border)', width: 300 }}
            onClick={e => e.stopPropagation()}
          >
            <p className="text-xs font-semibold text-[var(--fg)]">Sticky note text</p>
            <textarea
              autoFocus
              rows={3}
              value={stickyText}
              onChange={e => setStickyText(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitStickyText() }
                if (e.key === 'Escape') setPendingStickyRect(null)
              }}
              placeholder="Type note text… (Enter to confirm)"
              className="w-full rounded-md px-2.5 py-2 text-xs resize-none outline-none border"
              style={{
                background:  'var(--bg)',
                border:      '1px solid var(--border)',
                color:       'var(--fg)',
              }}
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setPendingStickyRect(null)}
                className="text-xs px-3 py-1.5 rounded-md border border-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--hover)] cursor-pointer transition-colors bg-transparent"
              >
                Cancel
              </button>
              <button
                onClick={commitStickyText}
                className="text-xs px-3 py-1.5 rounded-md text-[var(--fg)] cursor-pointer transition-colors"
                style={{ background: 'var(--active)' }}
              >
                Add
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}