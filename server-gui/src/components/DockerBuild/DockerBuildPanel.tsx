import React, { useEffect, useRef, useState } from 'react'
import { BASE, getToken } from '../../lib/api'

// ─────────────────────────────────────────────────────────────────────────────
//  DockerBuildPanel  (server-gui version)
//
//  Construye la imagen Docker del workspace directamente contra el daemon
//  local (BASE = http://127.0.0.1:7780). No necesita props: usa el token
//  de sesión del store y la URL base del archivo api.ts.
// ─────────────────────────────────────────────────────────────────────────────

type Phase = 'idle' | 'checking' | 'building' | 'done' | 'error'

interface LogLine {
  text:  string
  kind:  'step' | 'error' | 'dim' | 'info' | 'plain'
}

function classifyLine(text: string): LogLine['kind'] {
  if (/^Step \d+\/\d+/i.test(text))        return 'step'
  if (/error/i.test(text))                  return 'error'
  if (/^#\d/.test(text))                    return 'dim'
  if (/^---/i.test(text))                   return 'info'
  return 'plain'
}

export function DockerBuildPanel() {
  const [phase,       setPhase]       = useState<Phase>('idle')
  const [imageExists, setImageExists] = useState<boolean | null>(null)
  const [logs,        setLogs]        = useState<LogLine[]>([])
  const [progress,    setProgress]    = useState(0)
  const [noCache,     setNoCache]     = useState(false)
  const [buildMode,   setBuildMode]   = useState<'prod' | 'dev'>('prod')
  const [errMsg,      setErrMsg]      = useState('')
  const logsEndRef = useRef<HTMLDivElement>(null)
  const progressRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // ── Check image on mount ──────────────────────────────────────────────────
  useEffect(() => {
    setPhase('checking')
    fetch(`${BASE}/api/docker/image-status`, {
      headers: { Authorization: `Bearer ${getToken() ?? ''}` },
    })
      .then(r => r.json())
      .then(d => { setImageExists(d.exists); setPhase('idle') })
      .catch(() => { setImageExists(false); setPhase('idle') })
  }, [])

  // ── Auto-scroll logs ──────────────────────────────────────────────────────
  useEffect(() => {
    logsEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [logs])

  // ── Build ─────────────────────────────────────────────────────────────────
  const startBuild = async () => {
    setPhase('building')
    setLogs([])
    setProgress(0)
    setErrMsg('')

    // Animated progress 0 → 95 during build
    progressRef.current = setInterval(() => {
      setProgress(p => p < 95 ? p + (95 - p) * 0.015 : p)
    }, 400)

    try {
      const res = await fetch(`${BASE}/ws/docker/build`, {
        method:  'POST',
        headers: {
          Authorization:  `Bearer ${getToken() ?? ''}`,
          Accept:         'text/event-stream',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ no_cache: noCache, build_mode: buildMode }),
      })

      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)

      const reader  = res.body.getReader()
      const decoder = new TextDecoder()
      let   buf     = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''

        for (const raw of lines) {
          const line = raw.trim()
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          try {
            const ev = JSON.parse(payload)
            if (ev.type === 'log') {
              setLogs(prev => [...prev, { text: ev.msg, kind: classifyLine(ev.msg) }])
            } else if (ev.type === 'done') {
              clearInterval(progressRef.current!)
              setProgress(100)
              if (ev.code === 0) {
                setPhase('done')
                setImageExists(true)
              } else {
                setErrMsg(`Build falló con código ${ev.code}`)
                setPhase('error')
                setImageExists(false)
              }
              return
            } else if (ev.type === 'error') {
              throw new Error(ev.msg)
            }
          } catch (parseErr) {
            if (parseErr instanceof SyntaxError) continue
            throw parseErr
          }
        }
      }
    } catch (e: any) {
      clearInterval(progressRef.current!)
      setErrMsg(e.message ?? 'Error desconocido')
      setPhase('error')
    }
  }

  // ── Render ────────────────────────────────────────────────────────────────
  const isBuilding = phase === 'building'

  return (
    <div style={s.root}>
      {/* Header */}
      <div style={s.header}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 18, lineHeight: 1 }}>🐳</span>
          <div>
            <div style={s.title}>Imagen Docker del workspace</div>
            <div style={s.subtitle}>
              {phase === 'checking' && 'Comprobando imagen…'}
              {phase === 'idle'     && imageExists === true  && '✔ tsuki/workspace:latest disponible'}
              {phase === 'idle'     && imageExists === false && '✖ Imagen no encontrada en el daemon'}
              {phase === 'building' && 'Construyendo imagen…'}
              {phase === 'done'     && '✔ Imagen construida correctamente'}
              {phase === 'error'    && '✖ Build fallido'}
            </div>
          </div>
        </div>
      </div>

      {/* Progress bar */}
      {(isBuilding || phase === 'done' || phase === 'error') && (
        <div style={s.progressTrack}>
          <div style={{
            ...s.progressBar,
            width:      `${progress}%`,
            background: phase === 'error' ? 'var(--err, #ef4444)'
                      : phase === 'done'  ? 'var(--ok, #22c55e)'
                      : 'var(--accent, #7c6af7)',
          }} />
        </div>
      )}

      {/* Log area */}
      {logs.length > 0 && (
        <div style={s.logArea}>
          {logs.map((l, i) => (
            <div key={i} style={{ ...s.logLine, color: logColor(l.kind) }}>
              {l.text}
            </div>
          ))}
          <div ref={logsEndRef} />
        </div>
      )}

      {/* Error message */}
      {phase === 'error' && errMsg && (
        <div style={s.errorBox}>{errMsg}</div>
      )}

      {/* Info box */}
      {phase === 'idle' && imageExists === false && (
        <div style={s.infoBox}>
          La imagen <code style={s.code}>tsuki/workspace:latest</code> no existe.
          El build se ejecuta en este servidor y puede tardar entre 5 y 15 minutos
          la primera vez (descarga de capas base, compilación de Rust, etc.).
        </div>
      )}

      {/* Footer */}
      <div style={s.footer}>
        {/* Modo de build */}
        <div style={s.modeToggle}>
          <button
            onClick={() => setBuildMode('prod')}
            disabled={isBuilding}
            style={{
              ...s.modeBtn,
              background:  buildMode === 'prod' ? 'var(--fg, #ededed)' : 'transparent',
              color:       buildMode === 'prod' ? 'var(--surface, #0a0a0a)' : 'var(--fg-muted, #8c8c8c)',
              borderRadius: '4px 0 0 4px',
              cursor: isBuilding ? 'not-allowed' : 'pointer',
            }}
            title="Usa binarios precompilados linux-amd64 (más rápido, requiere release)"
          >
            Prod
          </button>
          <button
            onClick={() => setBuildMode('dev')}
            disabled={isBuilding}
            style={{
              ...s.modeBtn,
              background:  buildMode === 'dev' ? 'var(--fg, #ededed)' : 'transparent',
              color:       buildMode === 'dev' ? 'var(--surface, #0a0a0a)' : 'var(--fg-muted, #8c8c8c)',
              borderRadius: '0 4px 4px 0',
              cursor: isBuilding ? 'not-allowed' : 'pointer',
            }}
            title="Compila desde fuentes dentro de Docker (multi-stage, más lento)"
          >
            Dev
          </button>
        </div>

        {/* No-cache checkbox */}
        <label style={s.checkLabel}>
          <input
            type="checkbox"
            checked={noCache}
            onChange={e => setNoCache(e.target.checked)}
            disabled={isBuilding}
            style={{ accentColor: 'var(--accent, #7c6af7)' }}
          />
          <span>--no-cache</span>
        </label>

        <div style={{ flex: 1 }} />

        <button
          onClick={startBuild}
          disabled={isBuilding || phase === 'checking'}
          style={{
            ...s.btnPrimary,
            opacity: (isBuilding || phase === 'checking') ? 0.45 : 1,
            cursor:  (isBuilding || phase === 'checking') ? 'not-allowed' : 'pointer',
          }}
        >
          {isBuilding ? '⟳ Construyendo…'
           : phase === 'done' ? '↺ Reconstruir'
           : 'Construir imagen'}
        </button>
      </div>
    </div>
  )
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function logColor(kind: LogLine['kind']): string {
  switch (kind) {
    case 'step':  return 'var(--accent, #7c6af7)'
    case 'error': return 'var(--err, #ef4444)'
    case 'dim':   return 'var(--fg-faint, #484848)'
    case 'info':  return 'var(--fg-muted, #8c8c8c)'
    default:      return 'var(--fg, #ededed)'
  }
}

// ── Styles ────────────────────────────────────────────────────────────────────

const s: Record<string, React.CSSProperties> = {
  root: {
    display:       'flex',
    flexDirection: 'column',
    height:        '100%',
    background:    'var(--surface, #0a0a0a)',
    color:         'var(--fg, #ededed)',
    fontFamily:    'IBM Plex Sans, system-ui, sans-serif',
  },
  header: {
    padding:      '20px 24px 16px',
    borderBottom: '1px solid var(--border, #242424)',
    flexShrink:   0,
  },
  title: {
    fontSize:   15,
    fontWeight: 600,
    marginBottom: 3,
  },
  subtitle: {
    fontSize: 12,
    color:    'var(--fg-muted, #8c8c8c)',
  },
  progressTrack: {
    height:     3,
    background: 'var(--surface-3, #1f1f1f)',
    flexShrink: 0,
  },
  progressBar: {
    height:     '100%',
    transition: 'width 400ms ease, background 300ms',
  },
  logArea: {
    flex:       1,
    overflowY:  'auto',
    padding:    '12px 24px',
    fontFamily: 'IBM Plex Mono, monospace',
    fontSize:   11.5,
    lineHeight: 1.7,
    background: 'var(--surface-1, #111111)',
  },
  logLine: {
    whiteSpace: 'pre-wrap',
    wordBreak:  'break-all',
  },
  errorBox: {
    margin:       '0 24px 12px',
    padding:      '10px 14px',
    background:   'color-mix(in srgb, var(--err, #ef4444) 10%, var(--surface))',
    border:       '1px solid color-mix(in srgb, var(--err, #ef4444) 30%, transparent)',
    borderRadius: 6,
    fontSize:     12,
    color:        'var(--err, #ef4444)',
    fontFamily:   'IBM Plex Mono, monospace',
  },
  infoBox: {
    margin:       '12px 24px',
    padding:      '12px 14px',
    background:   'var(--surface-2, #171717)',
    border:       '1px solid var(--border, #242424)',
    borderRadius: 6,
    fontSize:     12,
    color:        'var(--fg-muted, #8c8c8c)',
    lineHeight:   1.65,
  },
  code: {
    fontSize:     11,
    background:   'var(--surface-3, #1f1f1f)',
    padding:      '1px 5px',
    borderRadius: 3,
    fontFamily:   'IBM Plex Mono, monospace',
  },
  footer: {
    display:        'flex',
    alignItems:     'center',
    gap:            12,
    padding:        '12px 24px',
    borderTop:      '1px solid var(--border, #242424)',
    flexShrink:     0,
  },
  modeToggle: {
    display:      'flex',
    border:       '1px solid var(--border, #242424)',
    borderRadius: 5,
    overflow:     'hidden',
    flexShrink:   0,
  },
  modeBtn: {
    padding:    '5px 12px',
    fontSize:   11,
    fontWeight: 500,
    border:     'none',
    transition: 'background 120ms, color 120ms',
    fontFamily: 'inherit',
  },
  checkLabel: {
    display:    'flex',
    alignItems: 'center',
    gap:        6,
    fontSize:   12,
    color:      'var(--fg-muted, #8c8c8c)',
    cursor:     'pointer',
    userSelect: 'none',
  },
  btnPrimary: {
    padding:      '8px 20px',
    fontSize:     13,
    fontWeight:   500,
    background:   'var(--fg, #ededed)',
    color:        'var(--surface, #0a0a0a)',
    border:       'none',
    borderRadius: 6,
    transition:   'opacity 120ms',
  },
}