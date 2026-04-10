import React, { useEffect, useRef, useState, useCallback } from 'react'
import { getWorkspaceLogs, type WorkspaceLogEntry } from '../../lib/api'
import { useStore } from '../../lib/store'

// ── Constantes ────────────────────────────────────────────────────────────────

const POLL_MS = 2_500
const MAX_ENTRIES = 500

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtTime(iso: string) {
  const d = new Date(iso)
  return d.toLocaleTimeString('es-ES', { hour12: false }) +
    '.' + String(d.getMilliseconds()).padStart(3, '0')
}

function fmtDate(iso: string) {
  const d = new Date(iso)
  return d.toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

const LEVEL_COLOR: Record<string, string> = {
  info:  'var(--ok,  #22c55e)',
  warn:  'var(--warn, #f59e0b)',
  error: 'var(--err,  #ef4444)',
}

const OP_LABELS: Record<string, string> = {
  create:  'crear',
  start:   'arrancar',
  stop:    'parar',
  suspend: 'suspender',
  delete:  'eliminar',
}

// ── Iconos ────────────────────────────────────────────────────────────────────
const Icon = {
  logs: () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="2" width="12" height="12" rx="2"/>
      <path d="M5 6h6M5 8.5h6M5 11h3"/>
    </svg>
  ),
  clear: () => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 3l10 10M13 3L3 13"/>
    </svg>
  ),
  pause: () => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="2" width="3.5" height="12" rx="1"/>
      <rect x="9.5" y="2" width="3.5" height="12" rx="1"/>
    </svg>
  ),
  play: () => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 2l10 6-10 6V2z"/>
    </svg>
  ),
  filter: () => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 4h12M5 8h6M7 12h2"/>
    </svg>
  ),
  download: () => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 2v9M5 8l3 3 3-3"/>
      <path d="M2 13h12"/>
    </svg>
  ),
}

// ── Badge de nivel ─────────────────────────────────────────────────────────────
function LevelBadge({ level }: { level: string }) {
  const color = LEVEL_COLOR[level] ?? 'var(--fg-muted)'
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center',
      padding: '1px 5px', borderRadius: 3,
      fontSize: 9, fontWeight: 700, letterSpacing: '0.06em',
      textTransform: 'uppercase', fontFamily: 'var(--font-mono, monospace)',
      color, border: `1px solid ${color}`, opacity: 0.9,
      minWidth: 38, justifyContent: 'center',
    }}>
      {level}
    </span>
  )
}

// ── Badge de operación ────────────────────────────────────────────────────────
function OpBadge({ op }: { op: string }) {
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center',
      padding: '1px 6px', borderRadius: 3,
      fontSize: 9, fontWeight: 600, letterSpacing: '0.05em',
      textTransform: 'uppercase', fontFamily: 'var(--font-mono, monospace)',
      color: 'var(--fg-muted)', background: 'var(--surface-3)',
      border: '1px solid var(--border)', minWidth: 52, justifyContent: 'center',
    }}>
      {OP_LABELS[op] ?? op}
    </span>
  )
}

// ── Fila de log ───────────────────────────────────────────────────────────────
const LogRow = React.memo(function LogRow({
  entry, odd,
}: { entry: WorkspaceLogEntry; odd: boolean }) {
  return (
    <div style={{
      display: 'grid',
      gridTemplateColumns: '64px 52px 54px 1fr',
      gap: 8,
      alignItems: 'flex-start',
      padding: '5px 14px',
      background: odd ? 'var(--surface-2)' : 'transparent',
      borderBottom: '1px solid var(--border-subtle)',
      fontFamily: 'var(--font-mono, monospace)',
      fontSize: 11,
    }}>
      {/* Hora */}
      <span style={{ color: 'var(--fg-muted)', userSelect: 'none', paddingTop: 1 }}>
        {fmtTime(entry.timestamp)}
      </span>

      {/* Nivel */}
      <span style={{ paddingTop: 1 }}>
        <LevelBadge level={entry.level} />
      </span>

      {/* Op */}
      <span style={{ paddingTop: 1 }}>
        <OpBadge op={entry.op} />
      </span>

      {/* Mensaje */}
      <span style={{
        color: entry.level === 'error'
          ? 'var(--err, #ef4444)'
          : entry.level === 'warn'
            ? 'var(--warn, #f59e0b)'
            : 'var(--fg)',
        wordBreak: 'break-all', lineHeight: 1.55,
        whiteSpace: 'pre-wrap',
      }}>
        {entry.workspace_id && (
          <span style={{
            color: 'var(--info, #93c5fd)',
            marginRight: 6,
            fontSize: 10,
          }}>
            [{entry.workspace_id.slice(0, 8)}]
          </span>
        )}
        {entry.message}
      </span>
    </div>
  )
})

// ── Toolbar button ────────────────────────────────────────────────────────────
function ToolBtn({
  onClick, title, children, active,
}: { onClick: () => void; title: string; children: React.ReactNode; active?: boolean }) {
  const [hover, setHover] = useState(false)
  return (
    <button
      title={title}
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 5,
        padding: '4px 9px', borderRadius: 5, border: '1px solid var(--border)',
        background: active
          ? 'var(--surface-4)'
          : hover ? 'var(--hover)' : 'var(--surface-2)',
        color: active ? 'var(--fg)' : 'var(--fg-muted)',
        fontSize: 11, fontWeight: 500, cursor: 'pointer',
        transition: 'background .1s, color .1s',
      }}
    >
      {children}
    </button>
  )
}

// ── Panel principal ───────────────────────────────────────────────────────────
export function WorkspaceLogs() {
  const workspaces = useStore(s => s.workspaces)
  const [entries, setEntries] = useState<WorkspaceLogEntry[]>([])
  const [filterWs, setFilterWs] = useState('')
  const [filterLevel, setFilterLevel] = useState<'' | 'info' | 'warn' | 'error'>('')
  const [paused, setPaused] = useState(false)
  const [autoScroll, setAutoScroll] = useState(true)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const knownIds = useRef(new Set<string>())

  // Fetch & merge (solo entradas nuevas)
  const fetch = useCallback(async () => {
    try {
      const params: { workspace_id?: string; limit?: number } = { limit: MAX_ENTRIES }
      if (filterWs) params.workspace_id = filterWs
      const fresh = await getWorkspaceLogs(params)
      setEntries(prev => {
        const newOnes = fresh.filter(e => !knownIds.current.has(e.id))
        newOnes.forEach(e => knownIds.current.add(e.id))
        if (newOnes.length === 0) return prev
        const merged = [...prev, ...newOnes]
        // Mantener orden ascendente (más antiguo arriba)
        merged.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
        return merged.slice(-MAX_ENTRIES)
      })
      setError(null)
    } catch (e: any) {
      setError(e?.message ?? 'Error al cargar logs')
    } finally {
      setLoading(false)
    }
  }, [filterWs])

  // Reset al cambiar filtro de workspace
  useEffect(() => {
    knownIds.current.clear()
    setEntries([])
    setLoading(true)
    fetch()
  }, [filterWs]) // eslint-disable-line

  // Polling
  useEffect(() => {
    if (paused) return
    fetch()
    const id = setInterval(fetch, POLL_MS)
    return () => clearInterval(id)
  }, [paused, fetch])

  // Auto-scroll al fondo
  useEffect(() => {
    if (autoScroll && bottomRef.current) {
      bottomRef.current.scrollIntoView({ behavior: 'smooth' })
    }
  }, [entries, autoScroll])

  // Detectar scroll manual para desactivar auto-scroll
  const handleScroll = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40
    setAutoScroll(atBottom)
  }, [])

  // Filtro de nivel aplicado en cliente
  const visible = filterLevel
    ? entries.filter(e => e.level === filterLevel)
    : entries

  // Agrupar por fecha para separadores
  let lastDate = ''

  // Exportar como texto plano
  const handleExport = () => {
    const lines = visible.map(e =>
      `${e.timestamp}  [${e.level.toUpperCase()}]  ${e.op}  ${e.workspace_id || '-'}  ${e.message}`
    ).join('\n')
    const blob = new Blob([lines], { type: 'text/plain' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `tsuki-logs-${new Date().toISOString().slice(0, 10)}.txt`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', height: '100%',
      background: 'var(--surface-1)', overflow: 'hidden',
    }}>

      {/* ── Toolbar ── */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8,
        padding: '10px 14px',
        borderBottom: '1px solid var(--border)',
        background: 'var(--surface-2)',
        flexShrink: 0,
        flexWrap: 'wrap',
      }}>
        {/* Título */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 7,
          color: 'var(--fg)', fontSize: 13, fontWeight: 600, marginRight: 4,
        }}>
          <Icon.logs />
          Logs de workspace
        </div>

        <div style={{ flex: 1 }} />

        {/* Filtro workspace */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Icon.filter />
          <select
            value={filterWs}
            onChange={e => setFilterWs(e.target.value)}
            style={{
              background: 'var(--surface-3)', border: '1px solid var(--border)',
              color: 'var(--fg)', borderRadius: 5, padding: '4px 8px',
              fontSize: 11, cursor: 'pointer', outline: 'none',
            }}
          >
            <option value="">Todos los workspaces</option>
            {workspaces.map(ws => (
              <option key={ws.id} value={ws.id}>{ws.name}</option>
            ))}
          </select>
        </div>

        {/* Filtro nivel */}
        <select
          value={filterLevel}
          onChange={e => setFilterLevel(e.target.value as any)}
          style={{
            background: 'var(--surface-3)', border: '1px solid var(--border)',
            color: 'var(--fg)', borderRadius: 5, padding: '4px 8px',
            fontSize: 11, cursor: 'pointer', outline: 'none',
          }}
        >
          <option value="">Todos los niveles</option>
          <option value="info">INFO</option>
          <option value="warn">WARN</option>
          <option value="error">ERROR</option>
        </select>

        {/* Pausa / Play */}
        <ToolBtn
          onClick={() => setPaused(p => !p)}
          title={paused ? 'Reanudar actualización' : 'Pausar actualización'}
          active={paused}
        >
          {paused ? <><Icon.play /> Reanudar</> : <><Icon.pause /> Pausar</>}
        </ToolBtn>

        {/* Exportar */}
        <ToolBtn onClick={handleExport} title="Exportar logs como .txt">
          <Icon.download /> Exportar
        </ToolBtn>

        {/* Limpiar vista */}
        <ToolBtn
          onClick={() => { knownIds.current.clear(); setEntries([]) }}
          title="Limpiar vista (no borra logs del servidor)"
        >
          <Icon.clear /> Limpiar
        </ToolBtn>

        {/* Contador */}
        <span style={{
          fontSize: 10, color: 'var(--fg-muted)',
          fontFamily: 'var(--font-mono)', marginLeft: 2,
        }}>
          {visible.length} entrada{visible.length !== 1 ? 's' : ''}
        </span>

        {/* Indicador de polling */}
        <span style={{
          width: 7, height: 7, borderRadius: '50%',
          background: paused ? 'var(--warn)' : 'var(--ok)',
          flexShrink: 0,
          boxShadow: paused ? 'none' : '0 0 4px var(--ok)',
          transition: 'background .3s',
        }} title={paused ? 'Pausado' : 'En directo'} />
      </div>

      {/* ── Header de columnas ── */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: '64px 52px 54px 1fr',
        gap: 8,
        padding: '5px 14px',
        background: 'var(--surface-3)',
        borderBottom: '1px solid var(--border)',
        flexShrink: 0,
      }}>
        {['Hora', 'Nivel', 'Op', 'Mensaje'].map(h => (
          <span key={h} style={{
            fontSize: 10, fontWeight: 700, color: 'var(--fg-muted)',
            textTransform: 'uppercase', letterSpacing: '0.07em',
            fontFamily: 'var(--font-mono)',
          }}>{h}</span>
        ))}
      </div>

      {/* ── Área de logs ── */}
      <div
        ref={containerRef}
        onScroll={handleScroll}
        style={{
          flex: 1, overflowY: 'auto', overflowX: 'hidden',
          fontFamily: 'var(--font-mono, monospace)',
        }}
      >
        {loading && entries.length === 0 && (
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            height: 120, color: 'var(--fg-muted)', fontSize: 12,
          }}>
            Cargando logs…
          </div>
        )}

        {!loading && visible.length === 0 && (
          <div style={{
            display: 'flex', flexDirection: 'column', alignItems: 'center',
            justifyContent: 'center', gap: 8, height: 160,
            color: 'var(--fg-muted)', fontSize: 12,
          }}>
            <Icon.logs />
            <span>Sin entradas de log</span>
            <span style={{ fontSize: 10 }}>
              Los logs aparecerán aquí cuando se creen o gestionen workspaces.
            </span>
          </div>
        )}

        {error && (
          <div style={{
            margin: 10, padding: '8px 12px', borderRadius: 6,
            background: 'color-mix(in srgb, var(--err) 10%, transparent)',
            border: '1px solid var(--err)', color: 'var(--err)', fontSize: 11,
          }}>
            {error}
          </div>
        )}

        {visible.map((entry, i) => {
          const date = fmtDate(entry.timestamp)
          const showDateSep = date !== lastDate
          lastDate = date
          return (
            <React.Fragment key={entry.id}>
              {showDateSep && (
                <div style={{
                  padding: '6px 14px 4px',
                  fontSize: 10, fontWeight: 600,
                  color: 'var(--fg-faint)',
                  textTransform: 'uppercase', letterSpacing: '0.07em',
                  borderTop: i > 0 ? '1px solid var(--border)' : 'none',
                  background: 'var(--surface)',
                }}>
                  {date}
                </div>
              )}
              <LogRow entry={entry} odd={i % 2 === 0} />
            </React.Fragment>
          )
        })}

        <div ref={bottomRef} />
      </div>

      {/* ── Barra inferior: auto-scroll toggle ── */}
      {!autoScroll && visible.length > 0 && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          gap: 8, padding: '6px 14px',
          background: 'var(--surface-3)', borderTop: '1px solid var(--border)',
          flexShrink: 0,
        }}>
          <button
            onClick={() => {
              setAutoScroll(true)
              bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
            }}
            style={{
              display: 'flex', alignItems: 'center', gap: 6,
              padding: '4px 12px', borderRadius: 5,
              border: '1px solid var(--border)',
              background: 'var(--surface-4)', color: 'var(--fg-muted)',
              fontSize: 11, cursor: 'pointer',
            }}
          >
            ↓ Ir al final (auto-scroll activado)
          </button>
        </div>
      )}
    </div>
  )
}
