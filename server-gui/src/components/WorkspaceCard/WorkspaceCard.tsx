import React, { useEffect, useRef, useState } from 'react'
import type { WorkspaceWithMetrics, VMStatus } from '../../../../shared/types/workspace'
import { startWorkspace, stopWorkspace, suspendWorkspace, deleteWorkspace, screenshotUrl } from '../../lib/api'

interface Props {
  workspace: WorkspaceWithMetrics
  onSelect:  () => void
  onRefresh: () => Promise<void>
}

const STATUS_COLOR: Record<VMStatus, string> = {
  running:   'var(--ok, #22c55e)',
  suspended: 'var(--warn, #f59e0b)',
  stopped:   'var(--fg-faint, #484848)',
}
const MAX_CONCURRENT = 5

// ── ScreenshotPreview ─────────────────────────────────────────────────────────
// Muestra una captura real del IDE cuando el workspace está running.
// Si la captura falla o el workspace no está running, cae al preview animado.

function ScreenshotPreview({ ws }: { ws: WorkspaceWithMetrics }) {
  const running = ws.vm_state === 'running'
  const [imgOk, setImgOk] = useState(false)
  const [imgErr, setImgErr] = useState(false)
  const url = running ? screenshotUrl(ws.id) : null

  // Reset cuando cambia el workspace ID o el estado
  useEffect(() => { setImgOk(false); setImgErr(false) }, [ws.id, ws.vm_state])

  if (!running || imgErr) {
    return <ServerPreview ws={ws} />
  }

  return (
    <div style={{
      height: 90, borderRadius: 7, overflow: 'hidden',
      background: '#071410', border: '1px solid #0f2e22',
      position: 'relative', flexShrink: 0,
    }}>
      {/* Real screenshot */}
      {url && (
        <img
          src={url}
          alt="IDE preview"
          onLoad={() => setImgOk(true)}
          onError={() => setImgErr(true)}
          style={{
            width: '100%', height: '100%',
            objectFit: 'cover', objectPosition: 'top left',
            opacity: imgOk ? 1 : 0,
            transition: 'opacity 0.3s ease',
            display: 'block',
          }}
        />
      )}
      {/* Show animated preview while screenshot loads */}
      {!imgOk && (
        <div style={{ position: 'absolute', inset: 0 }}>
          <ServerPreview ws={ws} />
        </div>
      )}
      {/* "Live" badge on top of real screenshot */}
      {imgOk && (
        <div style={{
          position: 'absolute', top: 5, right: 5,
          background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(4px)',
          border: '1px solid rgba(34,197,94,0.3)',
          borderRadius: 4, padding: '1px 5px',
          fontSize: 8, color: '#22c55e', fontFamily: 'IBM Plex Mono, monospace',
          letterSpacing: '0.05em', display: 'flex', alignItems: 'center', gap: 3,
        }}>
          <span style={{ width: 4, height: 4, borderRadius: '50%', background: '#22c55e', flexShrink: 0 }} />
          LIVE
        </div>
      )}
    </div>
  )
}

// ── ServerPreview ─────────────────────────────────────────────────────────────
// Renderiza un "screenshot" visual del estado del servidor.
// Running → colores vivos con animaciones, Suspended → ámbar, Stopped → gris puro.

function ServerPreview({ ws }: { ws: WorkspaceWithMetrics }) {
  const running   = ws.vm_state === 'running'
  const suspended = ws.vm_state === 'suspended'

  const cpu    = ws.cpu_percent ?? (running ? 28 : 0)
  const ramPct = ws.ram_total_mb
    ? Math.round(((ws.ram_used_mb ?? 0) / ws.ram_total_mb) * 100)
    : running ? 34 : 0

  // Cursor blink state
  const [cursor,    setCursor]    = useState(true)
  const [barPhase,  setBarPhase]  = useState(0)
  const [loadPct,   setLoadPct]   = useState(cpu)

  useEffect(() => {
    if (!running) return
    const c = setInterval(() => setCursor(v => !v), 560)
    const b = setInterval(() => setBarPhase(v => v + 1), 900)
    const l = setInterval(() => {
      setLoadPct(Math.max(5, Math.min(95, cpu + (Math.random() - 0.5) * 18)))
    }, 1200)
    return () => { clearInterval(c); clearInterval(b); clearInterval(l) }
  }, [running, cpu])

  // Paletas de color según estado
  const pal = running ? {
    bg:       '#071410', wbg: '#040f0c', border: '#0f2e22',
    header:   '#040e0b', dot1: '#ff5f56', dot2: '#ffbd2e', dot3: '#27c93f',
    accent:   '#22c55e', accent2: '#4ade80', dim: '#1a3a26',
    text:     '#4ade80', muted: '#166534', promptC: '#22c55e',
    bar:      '#22c55e', barBg: 'rgba(34,197,94,.12)',
    filter:   'none',
  } : suspended ? {
    bg:       '#120e05', wbg: '#0c0a04', border: '#2e2210',
    header:   '#0c0903', dot1: '#4a3820', dot2: '#806020', dot3: '#4a3820',
    accent:   '#f59e0b', accent2: '#fbbf24', dim: '#2a1e08',
    text:     '#d97706', muted: '#7c5a10', promptC: '#f59e0b',
    bar:      '#f59e0b', barBg: 'rgba(245,158,11,.12)',
    filter:   'none',
  } : {
    bg:       '#0d0d0d', wbg: '#0a0a0a', border: '#1a1a1a',
    header:   '#0a0a0a', dot1: '#252525', dot2: '#252525', dot3: '#252525',
    accent:   '#2e2e2e', accent2: '#3a3a3a', dim: '#141414',
    text:     '#2e2e2e', muted: '#1e1e1e', promptC: '#2e2e2e',
    bar:      '#282828', barBg: 'rgba(60,60,60,.15)',
    filter:   'grayscale(1) opacity(0.5)',
  }

  // Barras de proceso animadas
  const procs = ['tsuki-flash', 'node server', 'redis-server', 'watchdog']
  const procWidths = [72, 55, 88, 41]

  // Spectrum bars (actividad de CPU)
  const specHeights = [0.3, 0.6, 0.45, 0.8, 0.55, 0.7, 0.4, 0.9, 0.6, 0.35, 0.75, 0.5]
  const animOffset = barPhase % 12

  return (
    <div style={{
      height: 90,
      borderRadius: 7,
      overflow: 'hidden',
      background: pal.bg,
      border: `1px solid ${pal.border}`,
      display: 'flex',
      flexDirection: 'column',
      flexShrink: 0,
      filter: pal.filter,
      transition: 'filter 0.5s ease',
    }}>
      {/* Window title bar */}
      <div style={{
        height: 18, background: pal.header,
        borderBottom: `1px solid ${pal.border}`,
        display: 'flex', alignItems: 'center', gap: 4.5, padding: '0 8px', flexShrink: 0,
      }}>
        <span style={{ width: 6, height: 6, borderRadius: '50%', background: pal.dot1, flexShrink: 0 }} />
        <span style={{ width: 6, height: 6, borderRadius: '50%', background: pal.dot2, flexShrink: 0 }} />
        <span style={{ width: 6, height: 6, borderRadius: '50%', background: pal.dot3, flexShrink: 0 }} />
        <span style={{ flex: 1 }} />
        <span style={{
          fontSize: 7, color: pal.text, fontFamily: 'IBM Plex Mono, monospace',
          opacity: 0.8, letterSpacing: '0.02em',
        }}>
          {ws.name} — tsuki server
        </span>
      </div>

      {/* Body */}
      <div style={{ flex: 1, display: 'flex', overflow: 'hidden' }}>

        {/* Terminal / process list */}
        <div style={{ flex: 1, padding: '5px 7px', display: 'flex', flexDirection: 'column', gap: 2.5, overflow: 'hidden' }}>
          {/* Prompt line */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
            <span style={{ fontSize: 7.5, color: pal.promptC, fontFamily: 'IBM Plex Mono, monospace', flexShrink: 0 }}>
              {running ? '●' : suspended ? '◐' : '○'}
            </span>
            <div style={{ height: 2.5, borderRadius: 1.5, background: running ? pal.accent : pal.dim, width: `${50 + (running ? loadPct * 0.3 : 0)}%`, opacity: 0.8, transition: 'width 1.2s ease' }} />
            {running && cursor && (
              <span style={{ width: 3, height: 8, background: pal.accent, borderRadius: 0.5, opacity: 0.9 }} />
            )}
          </div>

          {/* Process lines */}
          {procs.map((_, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
              <div style={{ height: 2, borderRadius: 1, background: pal.muted, width: procWidths[i] + '%', opacity: running ? 0.6 : 0.3 }} />
              {running && (
                <div style={{ height: 2, borderRadius: 1, background: pal.dim, width: `${15 + (i * 7) % 25}%`, opacity: 0.4 }} />
              )}
            </div>
          ))}
        </div>

        {/* Right: metrics */}
        <div style={{
          width: 58, flexShrink: 0, padding: '5px 6px',
          borderLeft: `1px solid ${pal.border}`,
          display: 'flex', flexDirection: 'column', gap: 5,
        }}>
          {/* CPU */}
          <MiniBar label="CPU" value={running ? loadPct : 0} color={pal.bar} barBg={pal.barBg} />
          {/* RAM */}
          <MiniBar label="RAM" value={running ? ramPct : 0} color={pal.bar} barBg={pal.barBg} />

          {/* Spectrum */}
          {running && (
            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 1, paddingTop: 2, height: 14 }}>
              {specHeights.map((h, i) => {
                const animated = ((i + animOffset) % specHeights.length)
                const finalH = Math.max(2, specHeights[animated] * (loadPct / 100 + 0.25) * 13)
                return (
                  <div key={i} style={{
                    width: 2.5, height: `${finalH}px`,
                    background: pal.bar, borderRadius: 1,
                    opacity: 0.5 + h * 0.4,
                    transition: 'height 0.9s ease',
                  }} />
                )
              })}
            </div>
          )}

          {suspended && (
            <div style={{
              marginTop: 'auto', textAlign: 'center',
              fontSize: 6.5, fontFamily: 'IBM Plex Mono, monospace',
              color: pal.text, opacity: 0.7, letterSpacing: '0.08em',
              padding: '2px 0',
            }}>
              SUSPENDED
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function MiniBar({ label, value, color, barBg }: { label: string; value: number; color: string; barBg: string }) {
  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
        <span style={{ fontSize: 6.5, color, fontFamily: 'IBM Plex Mono, monospace', opacity: 0.7, fontWeight: 600 }}>{label}</span>
        <span style={{ fontSize: 6.5, color, fontFamily: 'IBM Plex Mono, monospace', opacity: 0.6 }}>{Math.round(value)}%</span>
      </div>
      <div style={{ height: 3, borderRadius: 1.5, background: barBg, overflow: 'hidden' }}>
        <div style={{ width: `${Math.min(value, 100)}%`, height: '100%', background: color, borderRadius: 1.5, transition: 'width 1.2s ease', opacity: 0.85 }} />
      </div>
    </div>
  )
}

// ── WorkspaceCard ─────────────────────────────────────────────────────────────

export function WorkspaceCard({ workspace: ws, onSelect, onRefresh }: Props) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [busy,     setBusy]     = useState(false)
  const [hover,    setHover]    = useState(false)
  const [errMsg,   setErrMsg]   = useState<string | null>(null)
  const menuRef                 = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!menuOpen) return
    function onOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    const t = setTimeout(() => window.addEventListener('mousedown', onOutside), 50)
    return () => { clearTimeout(t); window.removeEventListener('mousedown', onOutside) }
  }, [menuOpen])

  // Auto-dismiss error after 4 s
  useEffect(() => {
    if (!errMsg) return
    const t = setTimeout(() => setErrMsg(null), 4000)
    return () => clearTimeout(t)
  }, [errMsg])

  const action = async (fn: () => Promise<void>) => {
    setBusy(true); setMenuOpen(false); setErrMsg(null)
    try { await fn(); await onRefresh() }
    catch (e: unknown) { setErrMsg(e instanceof Error ? e.message : 'Error desconocido') }
    finally { setBusy(false) }
  }

  const vmState  = ws.vm_state
  const sessions = ws.active_sessions
  const board    = ws.project?.board
  const lang     = ws.project?.language

  return (
    <div
      style={{
        ...styles.card,
        opacity:     busy ? 0.65 : 1,
        borderColor: hover ? 'rgba(255,255,255,0.1)' : 'var(--border, #242424)',
        boxShadow:   hover
          ? '0 0 0 1px rgba(255,255,255,0.05), 0 8px 24px rgba(0,0,0,0.5)'
          : '0 2px 8px rgba(0,0,0,0.2)',
        transform:   hover ? 'translateY(-1px)' : 'none',
      }}
      onClick={onSelect}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {/* Preview del servidor — screenshot real si disponible, animado como fallback */}
      <ScreenshotPreview ws={ws} />

      {/* Status row */}
      <div style={styles.topRow}>
        <span style={{
          ...styles.statusDot,
          background: STATUS_COLOR[vmState],
          boxShadow: vmState === 'running'
            ? `0 0 6px color-mix(in srgb, ${STATUS_COLOR[vmState]} 60%, transparent)`
            : 'none',
        }} />
        <span style={styles.statusLabel}>{vmState}</span>
        {sessions > 0 && (
          <span style={styles.sessionBadge}>
            {sessions} sesión{sessions !== 1 ? 'es' : ''}
          </span>
        )}
        <button
          style={styles.menuBtn}
          onClick={e => { e.stopPropagation(); setMenuOpen(v => !v) }}
          disabled={busy}
        >
          {busy ? '…' : '⋯'}
        </button>
      </div>

      {/* Context menu */}
      {menuOpen && (
        <div ref={menuRef} style={styles.menu} onClick={e => e.stopPropagation()}>
          {vmState !== 'running' && <MenuItem label="▶  Iniciar"   onClick={() => action(() => startWorkspace(ws.id))} />}
          {vmState === 'running' && <MenuItem label="⏸  Suspender" onClick={() => action(() => suspendWorkspace(ws.id))} />}
          {vmState !== 'stopped' && <MenuItem label="⏹  Parar"     onClick={() => action(() => stopWorkspace(ws.id))} />}
          <div style={styles.menuDivider} />
          <MenuItem label="Detalle" onClick={() => { setMenuOpen(false); onSelect() }} />
          <div style={styles.menuDivider} />
          <MenuItem label="Eliminar" onClick={() => action(() => deleteWorkspace(ws.id))} danger />
        </div>
      )}

      {/* Name */}
      <p style={styles.name} title={ws.name}>{ws.name}</p>

      {/* Inline error */}
      {errMsg && (
        <div style={styles.errBanner} title={errMsg}>
          <span style={{ flexShrink: 0 }}>⚠</span>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{errMsg}</span>
        </div>
      )}

      {/* Bottom info */}
      <div style={styles.infoRow}>
        <span style={{ ...styles.infoChip, color: sessions > 0 ? 'var(--ok, #22c55e)' : 'var(--fg-faint, #484848)' }}>
          <span style={{ fontSize: 8, marginRight: 4 }}>●</span>
          {sessions}/{MAX_CONCURRENT}
        </span>
        <div style={{ display: 'flex', gap: 5 }}>
          {lang  && <span style={styles.techChip}>{lang}</span>}
          {board && <span style={styles.techChip}>{board}</span>}
        </div>
      </div>
    </div>
  )
}

// ── MenuItem ──────────────────────────────────────────────────────────────────
function MenuItem({ label, onClick, danger }: { label: string; onClick: () => void; danger?: boolean }) {
  const [hover, setHover] = useState(false)
  return (
    <button
      style={{
        ...styles.menuItem,
        ...(danger ? styles.menuItemDanger : {}),
        background: hover
          ? danger
            ? 'color-mix(in srgb, var(--err, #ef4444) 10%, transparent)'
            : 'var(--hover, rgba(255,255,255,0.04))'
          : 'transparent',
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
    >
      {label}
    </button>
  )
}

// ── Styles ────────────────────────────────────────────────────────────────────
const styles: Record<string, React.CSSProperties> = {
  card: {
    position: 'relative',
    background: 'var(--surface-1, #111111)',
    border: '1px solid var(--border, #242424)',
    borderRadius: 10, padding: 12,
    cursor: 'pointer', height: 220,
    display: 'flex', flexDirection: 'column', gap: 8,
    transition: 'border-color .15s, opacity .15s, box-shadow .2s, transform .15s',
    userSelect: 'none',
  },
  topRow:      { display: 'flex', alignItems: 'center', gap: 6 },
  statusDot:   { width: 7, height: 7, borderRadius: '50%', flexShrink: 0, transition: 'box-shadow .3s' },
  statusLabel: { fontSize: 11, color: 'var(--fg-muted, #8c8c8c)', flex: 1 },
  sessionBadge:{
    fontSize: 10, color: 'var(--fg-faint, #484848)',
    background: 'var(--surface-3, #1f1f1f)', border: '1px solid var(--border, #242424)',
    borderRadius: 4, padding: '1px 5px',
  },
  menuBtn: {
    background: 'transparent', border: 'none',
    color: 'var(--fg-faint, #484848)', cursor: 'pointer',
    fontSize: 16, lineHeight: 1, padding: '0 2px', borderRadius: 4,
  },
  menu: {
    position: 'absolute', top: 38, right: 10,
    background: 'var(--surface-2, #171717)',
    border: '1px solid var(--border, #242424)',
    borderRadius: 8, zIndex: 20, minWidth: 150, padding: '4px 0',
    boxShadow: '0 8px 28px rgba(0,0,0,.7)',
  },
  menuItem: {
    display: 'block', width: '100%', background: 'transparent', border: 'none',
    color: 'var(--fg-muted, #8c8c8c)', padding: '7px 14px',
    cursor: 'pointer', textAlign: 'left', fontSize: 12,
    transition: 'background .1s, color .1s',
  },
  menuItemDanger: { color: 'var(--err, #ef4444)' },
  menuDivider:    { height: 1, background: 'var(--border, #242424)', margin: '3px 0' },
  name: {
    margin: 0, fontWeight: 600, fontSize: 13.5,
    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
    letterSpacing: '-0.01em',
  },
  infoRow: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    marginTop: 'auto',
  },
  infoChip: {
    display: 'flex', alignItems: 'center',
    fontSize: 11.5, color: 'var(--fg-muted, #8c8c8c)',
  },
  techChip: {
    fontSize: 10, color: 'var(--fg-faint, #484848)',
    background: 'var(--surface-3, #1f1f1f)',
    border: '1px solid var(--border, #242424)',
    borderRadius: 4, padding: '1.5px 6px',
    fontFamily: 'IBM Plex Mono, monospace',
  },
  errBanner: {
    display: 'flex', alignItems: 'center', gap: 5,
    fontSize: 10.5, color: 'var(--err, #ef4444)',
    background: 'color-mix(in srgb, var(--err, #ef4444) 10%, transparent)',
    border: '1px solid color-mix(in srgb, var(--err, #ef4444) 25%, transparent)',
    borderRadius: 5, padding: '3px 7px',
  },
}