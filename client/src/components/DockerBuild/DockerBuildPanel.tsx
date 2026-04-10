import React, { useCallback, useEffect, useRef, useState } from 'react'

// ─────────────────────────────────────────────────────────────────────────────
//  DockerBuildPanel
//
//  Muestra el output de `docker build` en tiempo real usando SSE.
//  Se usa tanto en el primer setup (setupMode=true) como en el modal de
//  ajustes para reconstruir la imagen.
// ─────────────────────────────────────────────────────────────────────────────

type BuildPhase = 'idle' | 'checking' | 'building' | 'done' | 'error'

interface Props {
  /** URL base del daemon: "http://localhost:7070" */
  serverUrl: string
  /** Token JWT para Authorization header */
  token: string
  /** Modo setup: no se puede cerrar hasta que termine */
  setupMode?: boolean
  onClose?: () => void
  onBuildSuccess?: () => void
}

interface LogLine {
  id:   number
  text: string
  kind: 'info' | 'step' | 'error' | 'dim'
}

let _lineId = 0

export function DockerBuildPanel({
  serverUrl, token, setupMode = false, onClose, onBuildSuccess,
}: Props) {
  const [phase,    setPhase]    = useState<BuildPhase>('idle')
  const [lines,    setLines]    = useState<LogLine[]>([])
  const [progress, setProgress] = useState(0)    // 0–100 estimado
  const [imageExists, setImageExists] = useState<boolean | null>(null)
  const [noCache,  setNoCache]  = useState(false)

  const logEndRef   = useRef<HTMLDivElement>(null)
  const esRef       = useRef<EventSource | null>(null)
  const startTimeRef = useRef<number>(0)

  // ── Autoescroll ────────────────────────────────────────────────────────────
  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [lines])

  // ── Comprobar si la imagen ya existe ──────────────────────────────────────
  useEffect(() => {
    setPhase('checking')
    fetch(`${serverUrl}/api/docker/image-status`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((r) => r.json())
      .then((data) => {
        setImageExists(data.exists)
        setPhase('idle')
      })
      .catch(() => {
        setImageExists(null)
        setPhase('idle')
      })
  }, [serverUrl, token])

  // ── Iniciar el build ───────────────────────────────────────────────────────
  const startBuild = useCallback(() => {
    if (phase === 'building') return

    setLines([])
    setProgress(0)
    setPhase('building')
    startTimeRef.current = Date.now()

    // Cerrar conexión anterior si existe.
    esRef.current?.close()

    const url = new URL(`${serverUrl}/ws/docker/build`)

    // SSE con EventSource solo soporta GET. Usar fetch+ReadableStream para POST.
    const body = JSON.stringify({ no_cache: noCache })

    fetch(url.toString(), {
      method:  'POST',
      headers: {
        Authorization:  `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept:         'text/event-stream',
      },
      body,
    })
      .then(async (res) => {
        if (!res.ok || !res.body) {
          throw new Error(`HTTP ${res.status}`)
        }

        const reader  = res.body.getReader()
        const decoder = new TextDecoder()
        let   buffer  = ''

        // Progreso artificial: avanza lento hasta 95% y salta a 100 al terminar.
        const progressTimer = setInterval(() => {
          setProgress((p) => Math.min(p + 0.4, 95))
        }, 400)

        while (true) {
          const { done, value } = await reader.read()
          if (done) break

          buffer += decoder.decode(value, { stream: true })

          // Parsear eventos SSE: "data: <payload>\n\n"
          const events = buffer.split('\n\n')
          buffer = events.pop() ?? ''

          for (const ev of events) {
            const dataLine = ev.split('\n').find((l) => l.startsWith('data: '))
            if (!dataLine) continue
            const raw = dataLine.slice(6).trim()

            // Intentar parsear como JSON (evento de control).
            try {
              const obj = JSON.parse(raw)
              if (obj.type === 'done') {
                clearInterval(progressTimer)
                setProgress(100)
                const success = obj.code === 0
                setPhase(success ? 'done' : 'error')
                setImageExists(success)
                if (success) onBuildSuccess?.()
                addLine(
                  success
                    ? `✔ Build completado (${elapsedSince(startTimeRef.current)})`
                    : `✖ Build fallido con código ${obj.code}`,
                  success ? 'step' : 'error',
                )
                return
              }
              if (obj.type === 'error') {
                clearInterval(progressTimer)
                setPhase('error')
                addLine(`✖ ${obj.msg}`, 'error')
                return
              }
            } catch {
              // No es JSON — es una línea de texto del build.
            }

            if (raw) addLine(raw, classifyLine(raw))
          }
        }

        clearInterval(progressTimer)
      })
      .catch((err) => {
        setPhase('error')
        addLine(`✖ Error de conexión: ${err.message}`, 'error')
      })
  }, [phase, serverUrl, token, noCache, onBuildSuccess])

  function addLine(text: string, kind: LogLine['kind'] = 'info') {
    setLines((prev) => [...prev, { id: ++_lineId, text, kind }])
  }

  // ── Cleanup ────────────────────────────────────────────────────────────────
  useEffect(() => () => esRef.current?.close(), [])

  // ── Render ─────────────────────────────────────────────────────────────────
  const canClose = !setupMode || phase === 'done'

  return (
    <div style={overlayStyle} onClick={canClose ? onClose : undefined}>
      <div style={panelStyle} onClick={(e) => e.stopPropagation()}>

        {/* Header */}
        <div style={headerStyle}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span style={{ width: '8px', height: '8px', borderRadius: '50%',
              background: phaseColor(phase), boxShadow: `0 0 6px ${phaseColor(phase)}` }} />
            <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--fg)' }}>
              {phase === 'checking'  ? 'Verificando imagen…'  :
               phase === 'building'  ? 'Construyendo imagen…' :
               phase === 'done'      ? 'Imagen lista'         :
               phase === 'error'     ? 'Build fallido'        :
               setupMode             ? 'Setup — imagen Docker' : 'Docker workspace'}
            </span>
          </div>
          {canClose && (
            <button onClick={onClose} style={closeBtnStyle}>✕</button>
          )}
        </div>

        {/* Estado inicial: imagen existe / no existe */}
        {phase === 'idle' && (
          <div style={{ padding: '20px 16px', textAlign: 'center' }}>
            {imageExists === true ? (
              <StatusBadge ok msg="La imagen tsuki/workspace ya existe localmente." />
            ) : imageExists === false ? (
              <StatusBadge ok={false} msg="La imagen no existe. Debe construirse antes de crear workspaces." />
            ) : (
              <StatusBadge ok={null} msg="No se pudo verificar el estado de la imagen." />
            )}
          </div>
        )}

        {/* Barra de progreso */}
        {(phase === 'building' || phase === 'done' || phase === 'error') && (
          <ProgressBar value={progress} failed={phase === 'error'} />
        )}

        {/* Log */}
        {lines.length > 0 && (
          <div style={logStyle}>
            {lines.map((l) => (
              <div key={l.id} style={{ ...logLineStyle, color: logLineColor(l.kind) }}>
                {l.text}
              </div>
            ))}
            <div ref={logEndRef} />
          </div>
        )}

        {/* Footer */}
        <div style={footerStyle}>
          {/* No-cache toggle */}
          {phase !== 'building' && (
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px',
              fontSize: '11px', color: 'var(--fg-muted)', cursor: 'pointer' }}>
              <input type="checkbox" checked={noCache}
                onChange={(e) => setNoCache(e.target.checked)}
                style={{ accentColor: 'var(--accent)' }} />
              --no-cache
            </label>
          )}

          <div style={{ flex: 1 }} />

          {phase === 'building' ? (
            <span style={{ fontSize: '11px', color: 'var(--fg-faint)' }}>
              Esto puede tardar varios minutos…
            </span>
          ) : (
            <button
              onClick={startBuild}
              disabled={phase === 'checking'}
              style={btnBuildStyle}
            >
              {imageExists && phase !== 'error' ? 'Reconstruir imagen' : 'Construir imagen'}
            </button>
          )}

          {canClose && phase !== 'building' && (
            <button onClick={onClose} style={btnGhostStyle}>
              {phase === 'done' ? 'Listo' : 'Cerrar'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

// ── Sub-components ────────────────────────────────────────────────────────────

function ProgressBar({ value, failed }: { value: number; failed: boolean }) {
  const color = failed ? 'var(--c-error, #f87171)' : 'var(--accent)'
  return (
    <div style={{ padding: '0 16px 4px', position: 'relative' }}>
      <div style={{
        height: '3px', borderRadius: '2px', background: 'var(--surface-4)',
        overflow: 'hidden',
      }}>
        <div style={{
          height: '100%', width: `${value}%`,
          background: color,
          transition: 'width 400ms ease, background 300ms',
          boxShadow: failed ? 'none' : `0 0 8px ${color}`,
        }} />
      </div>
      <span style={{
        position: 'absolute', right: '16px', top: '-1px',
        fontSize: '9px', color: 'var(--fg-faint)',
      }}>{Math.round(value)}%</span>
    </div>
  )
}

function StatusBadge({ ok, msg }: { ok: boolean | null; msg: string }) {
  const color = ok === true  ? 'var(--c-success, #4ade80)'
              : ok === false ? 'var(--c-error,   #f87171)'
              :                'var(--fg-faint)'
  const sym   = ok === true ? '✔' : ok === false ? '✖' : '?'
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px',
      padding: '10px 12px', borderRadius: '6px',
      background: 'var(--surface)', border: '1px solid var(--border-subtle)',
      textAlign: 'left',
    }}>
      <span style={{ color, fontSize: '13px', marginTop: '1px', flexShrink: 0 }}>{sym}</span>
      <span style={{ fontSize: '11px', color: 'var(--fg-muted)', lineHeight: 1.5 }}>{msg}</span>
    </div>
  )
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function classifyLine(line: string): LogLine['kind'] {
  const l = line.toLowerCase()
  if (l.startsWith('#') || l.startsWith('step ') || l.includes('---')) return 'step'
  if (l.includes('error') || l.includes('failed') || l.includes('err:')) return 'error'
  if (l.startsWith('sha256:') || l.startsWith('digest:') || l.startsWith('status:')) return 'dim'
  return 'info'
}

function logLineColor(kind: LogLine['kind']): string {
  switch (kind) {
    case 'step':  return 'var(--accent)'
    case 'error': return 'var(--c-error, #f87171)'
    case 'dim':   return 'var(--fg-faint)'
    default:      return 'var(--fg-muted)'
  }
}

function phaseColor(phase: BuildPhase): string {
  switch (phase) {
    case 'building': return 'var(--accent)'
    case 'done':     return 'var(--c-success, #4ade80)'
    case 'error':    return 'var(--c-error, #f87171)'
    default:         return 'var(--fg-faint)'
  }
}

function elapsedSince(start: number): string {
  const s = (Date.now() - start) / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
}

// ── Styles ────────────────────────────────────────────────────────────────────

const overlayStyle: React.CSSProperties = {
  position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)',
  display: 'flex', alignItems: 'center', justifyContent: 'center',
  zIndex: 600, animation: 'fadeIn 120ms ease',
}

const panelStyle: React.CSSProperties = {
  background:   'var(--surface-2)',
  border:       '1px solid var(--border)',
  borderRadius: '10px',
  width:        '580px',
  maxWidth:     'calc(100vw - 32px)',
  maxHeight:    '80vh',
  boxShadow:    '0 32px 80px rgba(0,0,0,0.6)',
  animation:    'fadeUp 180ms ease',
  display:      'flex',
  flexDirection:'column',
  overflow:     'hidden',
}

const headerStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
  padding: '12px 16px',
  borderBottom: '1px solid var(--border-subtle)',
  flexShrink: 0,
}

const logStyle: React.CSSProperties = {
  flex:       1,
  overflowY:  'auto',
  padding:    '10px 14px',
  fontFamily: 'var(--font-mono, "JetBrains Mono", "Fira Code", monospace)',
  fontSize:   '10.5px',
  lineHeight: 1.6,
  background: 'var(--surface)',
  margin:     '0 8px 8px',
  borderRadius: '6px',
  border:     '1px solid var(--border-subtle)',
  minHeight:  '180px',
  maxHeight:  '360px',
}

const logLineStyle: React.CSSProperties = {
  whiteSpace:   'pre-wrap',
  wordBreak:    'break-all',
  marginBottom: '1px',
}

const footerStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: '8px',
  padding: '10px 16px',
  borderTop: '1px solid var(--border-subtle)',
  flexShrink: 0,
}

const btnBuildStyle: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: '6px',
  padding: '7px 16px', fontSize: '12px', fontWeight: 500,
  background: 'var(--fg)', color: 'var(--accent-inv)',
  border: 'none', borderRadius: '5px', cursor: 'pointer',
}

const btnGhostStyle: React.CSSProperties = {
  padding: '7px 12px', fontSize: '12px',
  background: 'transparent', color: 'var(--fg-muted)',
  border: '1px solid var(--border)', borderRadius: '5px', cursor: 'pointer',
}

const closeBtnStyle: React.CSSProperties = {
  background: 'transparent', border: 'none', color: 'var(--fg-faint)',
  cursor: 'pointer', fontSize: '12px', padding: '2px 4px',
}
