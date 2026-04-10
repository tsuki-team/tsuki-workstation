import React, { useEffect, useRef, useState } from 'react'
import { BASE, getToken } from '../../lib/api'

// ── Types ─────────────────────────────────────────────────────────────────────

type BuildTarget = 'docker' | 'firecracker' | 'podman'
type BuildMode   = 'prod' | 'dev'
type Phase       = 'idle' | 'checking' | 'building' | 'done' | 'error'
type PanelTab    = 'images' | 'build'

interface ImageInfo {
  id:         string
  name:       string
  tag:        string
  target:     BuildTarget
  size_mb:    number
  created_at: string
}

interface LogLine {
  text: string
  kind: 'step' | 'error' | 'dim' | 'info' | 'plain'
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function classifyLine(text: string): LogLine['kind'] {
  if (/^Step \d+\/\d+/i.test(text))  return 'step'
  if (/error/i.test(text))            return 'error'
  if (/^#\d/.test(text))              return 'dim'
  if (/^---/i.test(text))             return 'info'
  return 'plain'
}

function logColor(kind: LogLine['kind']): string {
  switch (kind) {
    case 'step':  return 'var(--accent, #7c6af7)'
    case 'error': return 'var(--err, #ef4444)'
    case 'dim':   return 'var(--fg-faint, #484848)'
    case 'info':  return 'var(--fg-muted, #8c8c8c)'
    default:      return 'var(--fg, #ededed)'
  }
}

function fmtSize(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`
  return `${Math.round(mb)} MB`
}

function fmtDate(iso: string): string {
  try { return new Date(iso).toLocaleDateString('es-ES', { day: '2-digit', month: 'short', year: 'numeric' }) }
  catch { return iso }
}

// ── TargetBadge ───────────────────────────────────────────────────────────────

const TARGET_COLOR: Record<BuildTarget, string> = {
  docker:      '#2496ed',
  firecracker: '#f97316',
  podman:      '#892ca0',
}

function TargetBadge({ target }: { target: BuildTarget }) {
  return (
    <span style={{
      fontSize: 10, fontWeight: 600, padding: '2px 7px', borderRadius: 4,
      background: `color-mix(in srgb, ${TARGET_COLOR[target]} 15%, transparent)`,
      color: TARGET_COLOR[target], border: `1px solid color-mix(in srgb, ${TARGET_COLOR[target]} 30%, transparent)`,
      fontFamily: 'IBM Plex Mono, monospace', textTransform: 'uppercase',
    }}>
      {target}
    </span>
  )
}

// ── ImagesTab ─────────────────────────────────────────────────────────────────

function ImagesTab({ onBuild }: { onBuild: () => void }) {
  const [images,  setImages]  = useState<ImageInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [error,   setError]   = useState('')

  const load = () => {
    setLoading(true)
    fetch(`${BASE}/api/images`, {
      headers: { Authorization: `Bearer ${getToken() ?? ''}` },
    })
      .then(r => r.json())
      .then((d: ImageInfo[] | { images?: ImageInfo[] }) => {
        const list = Array.isArray(d) ? d : (d.images ?? [])
        setImages(list)
        setError('')
      })
      .catch(() => setError('No se pudo cargar la lista de imágenes.'))
      .finally(() => setLoading(false))
  }

  useEffect(() => { load() }, [])

  if (loading) return (
    <div style={s.center}>
      <span className="wiz-pulsing" style={{ fontSize: 13, color: 'var(--fg-muted)' }}>Cargando imágenes…</span>
    </div>
  )

  if (error) return (
    <div style={s.center}>
      <p style={{ color: 'var(--err)', fontSize: 13 }}>{error}</p>
      <button style={s.btnSec} onClick={load}>Reintentar</button>
    </div>
  )

  if (images.length === 0) return (
    <div style={s.center}>
      <div style={{ fontSize: 32, marginBottom: 12, opacity: .3 }}>⬡</div>
      <p style={{ color: 'var(--fg-muted)', fontSize: 13, marginBottom: 16 }}>
        No hay imágenes construidas todavía.
      </p>
      <button style={s.btnPrimary} onClick={onBuild}>Construir primera imagen</button>
    </div>
  )

  return (
    <div style={{ padding: '0 24px 24px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 0 12px' }}>
        <span style={{ fontSize: 12, color: 'var(--fg-muted)' }}>{images.length} imagen{images.length !== 1 ? 'es' : ''}</span>
        <div style={{ display: 'flex', gap: 8 }}>
          <button style={s.btnSec} onClick={load}>↺ Actualizar</button>
          <button style={s.btnPrimary} onClick={onBuild}>+ Nueva imagen</button>
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {images.map(img => (
          <div key={img.id} style={s.imageRow}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <span style={{ fontFamily: 'IBM Plex Mono, monospace', fontSize: 13, fontWeight: 500, color: 'var(--fg)' }}>
                  {img.name}:{img.tag}
                </span>
                <TargetBadge target={img.target} />
              </div>
              <div style={{ display: 'flex', gap: 12, fontSize: 11, color: 'var(--fg-muted)' }}>
                <span>{fmtSize(img.size_mb)}</span>
                <span>·</span>
                <span>{fmtDate(img.created_at)}</span>
                <span>·</span>
                <span style={{ fontFamily: 'IBM Plex Mono, monospace', fontSize: 10 }}>{img.id.slice(0, 12)}</span>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
              <button
                style={{ ...s.btnSec, fontSize: 11, padding: '4px 10px' }}
                onClick={() => {
                  if (!confirm(`¿Eliminar imagen ${img.name}:${img.tag}?`)) return
                  fetch(`${BASE}/api/images/${img.id}`, {
                    method: 'DELETE',
                    headers: { Authorization: `Bearer ${getToken() ?? ''}` },
                  }).then(load).catch(() => alert('Error al eliminar imagen'))
                }}
              >
                Eliminar
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

// ── BuildTab ──────────────────────────────────────────────────────────────────

const TARGET_OPTS: { id: BuildTarget; label: string; desc: string }[] = [
  { id: 'docker',      label: 'Docker',      desc: 'OCI image via Docker daemon' },
  { id: 'firecracker', label: 'Firecracker', desc: 'rootfs + kernel para microVM' },
  { id: 'podman',      label: 'Podman',      desc: 'OCI image sin daemon root' },
]

function BuildTab({ onDone }: { onDone: () => void }) {
  const [phase,     setPhase]     = useState<Phase>('idle')
  const [target,    setTarget]    = useState<BuildTarget>('docker')
  const [buildMode, setBuildMode] = useState<BuildMode>('prod')
  const [noCache,   setNoCache]   = useState(false)
  const [logs,      setLogs]      = useState<LogLine[]>([])
  const [progress,  setProgress]  = useState(0)
  const [errMsg,    setErrMsg]    = useState('')
  const logsEndRef  = useRef<HTMLDivElement>(null)
  const progressRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    logsEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [logs])

  const startBuild = async () => {
    setPhase('building')
    setLogs([])
    setProgress(0)
    setErrMsg('')

    progressRef.current = setInterval(() => {
      setProgress(p => p < 95 ? p + (95 - p) * 0.015 : p)
    }, 400)

    try {
      const endpoint = target === 'firecracker' ? '/ws/firecracker/build' : '/ws/docker/build'
      const res = await fetch(`${BASE}${endpoint}`, {
        method:  'POST',
        headers: {
          Authorization:  `Bearer ${getToken() ?? ''}`,
          Accept:         'text/event-stream',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ no_cache: noCache, build_mode: buildMode, target }),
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
              if (ev.code === 0) { setPhase('done'); onDone() }
              else { setErrMsg(`Build falló con código ${ev.code}`); setPhase('error') }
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
    } catch (e: unknown) {
      clearInterval(progressRef.current!)
      setErrMsg(e instanceof Error ? e.message : 'Error desconocido')
      setPhase('error')
    }
  }

  const isBuilding = phase === 'building'

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* Build options */}
      <div style={{ padding: '20px 24px 0', display: 'flex', flexDirection: 'column', gap: 20 }}>

        {/* Target */}
        <div>
          <div style={s.sectionLabel}>Destino</div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' as const }}>
            {TARGET_OPTS.map(opt => (
              <button
                key={opt.id}
                disabled={isBuilding}
                onClick={() => setTarget(opt.id)}
                style={{
                  ...s.targetCard,
                  borderColor: target === opt.id ? TARGET_COLOR[opt.id] : 'var(--border)',
                  background:  target === opt.id
                    ? `color-mix(in srgb, ${TARGET_COLOR[opt.id]} 10%, var(--surface-1))`
                    : 'var(--surface-1)',
                  cursor: isBuilding ? 'not-allowed' : 'pointer',
                  opacity: isBuilding ? .5 : 1,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                  <TargetBadge target={opt.id} />
                </div>
                <div style={{ fontSize: 11, color: 'var(--fg-muted)' }}>{opt.desc}</div>
              </button>
            ))}
          </div>
        </div>

        {/* Mode + options row */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <div>
            <div style={s.sectionLabel}>Modo</div>
            <div style={{ ...s.segmented, marginTop: 0 }}>
              {(['prod', 'dev'] as BuildMode[]).map(m => (
                <button
                  key={m}
                  disabled={isBuilding}
                  onClick={() => setBuildMode(m)}
                  style={{
                    ...s.segBtn,
                    ...(buildMode === m ? s.segActive : {}),
                    cursor: isBuilding ? 'not-allowed' : 'pointer',
                  }}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>

          <label style={s.checkLabel}>
            <input
              type="checkbox"
              checked={noCache}
              disabled={isBuilding}
              onChange={e => setNoCache(e.target.checked)}
              style={{ accentColor: 'var(--accent)' }}
            />
            <span>--no-cache</span>
          </label>

          <div style={{ flex: 1 }} />

          <button
            onClick={startBuild}
            disabled={isBuilding || phase === 'checking'}
            style={{
              ...s.btnPrimary,
              opacity: isBuilding ? .45 : 1,
              cursor:  isBuilding ? 'not-allowed' : 'pointer',
            }}
          >
            {isBuilding ? '⟳ Construyendo…'
              : phase === 'done' ? '↺ Reconstruir'
              : 'Construir imagen'}
          </button>
        </div>
      </div>

      {/* Progress */}
      {(isBuilding || phase === 'done' || phase === 'error') && (
        <div style={{ height: 3, background: 'var(--surface-3)', flexShrink: 0, margin: '16px 0 0' }}>
          <div style={{
            height: '100%', transition: 'width 400ms ease, background 300ms',
            width: `${progress}%`,
            background: phase === 'error' ? 'var(--err)' : phase === 'done' ? 'var(--ok)' : TARGET_COLOR[target],
          }} />
        </div>
      )}

      {/* Error */}
      {phase === 'error' && errMsg && (
        <div style={{ margin: '12px 24px 0', padding: '10px 14px', borderRadius: 6, fontSize: 12,
          color: 'var(--err)', fontFamily: 'IBM Plex Mono, monospace',
          background: 'color-mix(in srgb,var(--err) 10%,var(--surface))',
          border: '1px solid color-mix(in srgb,var(--err) 30%,transparent)' }}>
          {errMsg}
        </div>
      )}

      {/* Logs */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '12px 24px', fontFamily: 'IBM Plex Mono, monospace',
        fontSize: 11.5, lineHeight: 1.7, background: 'var(--surface-1)', margin: '12px 0 0', minHeight: 120 }}>
        {logs.length === 0 && phase === 'idle' && (
          <span style={{ color: 'var(--fg-faint)' }}>Esperando build…</span>
        )}
        {logs.map((l, i) => (
          <div key={i} style={{ color: logColor(l.kind), whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
            {l.text}
          </div>
        ))}
        <div ref={logsEndRef} />
      </div>
    </div>
  )
}

// ── ImagesPanel ───────────────────────────────────────────────────────────────

export function ImagesPanel() {
  const [tab, setTab] = useState<PanelTab>('images')
  const [buildKey, setBuildKey] = useState(0)

  const TABS: { id: PanelTab; label: string }[] = [
    { id: 'images', label: 'Imágenes' },
    { id: 'build',  label: 'Build'    },
  ]

  return (
    <div style={s.root}>
      {/* Header */}
      <div style={s.header}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <polygon points="10,2 18,7 18,13 10,18 2,13 2,7"/>
            <polyline points="2,7 10,12 18,7"/>
            <line x1="10" y1="12" x2="10" y2="18"/>
          </svg>
          <div>
            <div style={{ fontSize: 15, fontWeight: 600 }}>Imágenes</div>
            <div style={{ fontSize: 12, color: 'var(--fg-muted)' }}>Gestiona imágenes de contenedor y microVM</div>
          </div>
        </div>

        {/* Tab pills */}
        <div style={s.tabBar}>
          {TABS.map(t => (
            <button
              key={t.id}
              style={{ ...s.tabBtn, ...(tab === t.id ? s.tabBtnActive : {}) }}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* Body */}
      <div style={{ flex: 1, overflow: 'auto' }}>
        {tab === 'images' && (
          <ImagesTab onBuild={() => setTab('build')} />
        )}
        {tab === 'build' && (
          <BuildTab key={buildKey} onDone={() => { setBuildKey(k => k + 1); setTab('images') }} />
        )}
      </div>
    </div>
  )
}

// ── Styles ────────────────────────────────────────────────────────────────────

const s: Record<string, React.CSSProperties> = {
  root: {
    display: 'flex', flexDirection: 'column', height: '100%',
    background: 'var(--surface, #0a0a0a)', color: 'var(--fg, #ededed)',
    fontFamily: 'IBM Plex Sans, system-ui, sans-serif',
  },
  header: {
    padding: '18px 24px 0',
    borderBottom: '1px solid var(--border, #242424)',
    flexShrink: 0,
    display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end',
  },
  center: {
    flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center',
    justifyContent: 'center', padding: 40, gap: 12, textAlign: 'center' as const,
  },
  imageRow: {
    display: 'flex', alignItems: 'center', gap: 12,
    padding: '12px 16px', borderRadius: 8,
    background: 'var(--surface-1, #111111)',
    border: '1px solid var(--border, #242424)',
  },
  sectionLabel: {
    fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase' as const,
    letterSpacing: '0.08em', color: 'var(--fg-faint, #484848)', marginBottom: 8,
  },
  targetCard: {
    padding: '10px 14px', borderRadius: 8, border: '1px solid var(--border)',
    background: 'var(--surface-1)', textAlign: 'left' as const,
    transition: 'border-color .15s, background .15s',
    minWidth: 140, flex: 1,
  },
  tabBar: {
    display: 'flex', gap: 2, paddingBottom: 0, paddingTop: 8,
  },
  tabBtn: {
    padding: '6px 16px', borderRadius: '6px 6px 0 0', border: 'none',
    cursor: 'pointer', fontSize: 12.5, fontWeight: 400,
    background: 'transparent', color: 'var(--fg-muted)',
    transition: 'background .12s, color .12s',
  },
  tabBtnActive: {
    background: 'var(--surface, #0a0a0a)', color: 'var(--fg)',
    fontWeight: 500,
    boxShadow: 'inset 0 -2px 0 var(--accent, #7c6af7)',
  },
  segmented: {
    display: 'flex', border: '1px solid var(--border)', borderRadius: 5, overflow: 'hidden',
  },
  segBtn: {
    padding: '5px 12px', fontSize: 11, fontWeight: 500, border: 'none',
    background: 'transparent', color: 'var(--fg-muted)',
    transition: 'background .12s, color .12s', cursor: 'pointer', fontFamily: 'inherit',
  },
  segActive: {
    background: 'var(--fg, #ededed)', color: 'var(--surface, #0a0a0a)',
  },
  checkLabel: {
    display: 'flex', alignItems: 'center', gap: 6,
    fontSize: 12, color: 'var(--fg-muted)', cursor: 'pointer', userSelect: 'none' as const,
  },
  btnPrimary: {
    padding: '7px 18px', fontSize: 12.5, fontWeight: 500,
    background: 'var(--fg, #ededed)', color: 'var(--surface, #0a0a0a)',
    border: 'none', borderRadius: 6, cursor: 'pointer', transition: 'opacity .12s',
  },
  btnSec: {
    padding: '6px 14px', fontSize: 12, fontWeight: 400,
    background: 'var(--surface-2, #171717)', color: 'var(--fg-muted)',
    border: '1px solid var(--border)', borderRadius: 6, cursor: 'pointer',
    transition: 'background .12s, color .12s',
  },
}
