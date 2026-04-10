import React, { useEffect, useRef, useState } from 'react'
import { getWorkspaces, getUsers, getAuditLog } from '../../lib/api'
import type { AuditEntry } from '../../lib/api'
import type { WorkspaceWithMetrics } from '../../../../shared/types/workspace'
import type { User } from '../../../../shared/types/user'

// ── Inject animation keyframes once ──────────────────────────────────────────
const STYLE_ID = 'tsuki-stats-styles'
if (typeof document !== 'undefined' && !document.getElementById(STYLE_ID)) {
  const el = document.createElement('style')
  el.id = STYLE_ID
  el.textContent = `
    @keyframes statsBarGrow { from { width: 0% } }
    @keyframes statsFadeUp  { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: translateY(0); } }
    .stats-fade { animation: statsFadeUp 240ms ease both; }
    @keyframes statsPulse {
      0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--ok, #22c55e) 30%, transparent); }
      50%       { box-shadow: 0 0 0 6px color-mix(in srgb, var(--ok, #22c55e) 0%, transparent); }
    }
    .stats-running-dot { animation: statsPulse 2s ease infinite; }
  `
  document.head.appendChild(el)
}

// ── Types ─────────────────────────────────────────────────────────────────────
interface StatsSnapshot {
  workspaces: WorkspaceWithMetrics[]
  users:      User[]
  audit:      AuditEntry[]
  loadedAt:   Date
}

interface MetricPoint {
  t:       number
  cpu:     number
  ramMB:   number
  running: number
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function fmtBytes(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`
  return `${mb} MB`
}

function fmtRelTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const s = Math.floor(diff / 1000)
  if (s < 60)       return `hace ${s}s`
  if (s < 3600)     return `hace ${Math.floor(s / 60)}min`
  if (s < 86400)    return `hace ${Math.floor(s / 3600)}h`
  return `hace ${Math.floor(s / 86400)}d`
}

const STATE_COLOR: Record<string, string> = {
  running:   'var(--ok,   #22c55e)',
  suspended: 'var(--warn, #f59e0b)',
  stopped:   'var(--fg-faint, #484848)',
  creating:  'var(--info, #93c5fd)',
  deleting:  'var(--err,  #ef4444)',
}
const STATE_LABEL: Record<string, string> = {
  running:   'Activo',
  suspended: 'Suspendido',
  stopped:   'Detenido',
  creating:  'Creando',
  deleting:  'Eliminando',
}

const EVENT_ICON: Record<string, string> = {
  'workspace.create':  '＋',
  'workspace.start':   '▶',
  'workspace.stop':    '■',
  'workspace.suspend': '⏸',
  'workspace.delete':  '✕',
  'auth.login':        '→',
  'auth.logout':       '←',
  'auth.totp':         '🔐',
  'user.create':       '👤',
}

const EVENT_COLOR: Record<string, string> = {
  'workspace.create':  'var(--ok,   #22c55e)',
  'workspace.start':   'var(--ok,   #22c55e)',
  'workspace.stop':    'var(--warn, #f59e0b)',
  'workspace.suspend': 'var(--warn, #f59e0b)',
  'workspace.delete':  'var(--err,  #ef4444)',
  'auth.login':        'var(--info, #93c5fd)',
  'auth.logout':       'var(--fg-faint, #484848)',
  'auth.totp':         'var(--info, #93c5fd)',
  'user.create':       'var(--info, #93c5fd)',
}

// ── Sub-components ────────────────────────────────────────────────────────────

function StatCard({ label, value, sub, color, icon }: {
  label: string; value: string | number; sub?: string; color?: string; icon?: React.ReactNode
}) {
  return (
    <div style={s.statCard} className="stats-fade">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
        {icon && (
          <div style={{ width: 32, height: 32, borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: color ? `color-mix(in srgb, ${color} 12%, transparent)` : 'var(--surface-3)',
            border: color ? `1px solid color-mix(in srgb, ${color} 20%, transparent)` : '1px solid var(--border)',
            flexShrink: 0 }}>
            <span style={{ color: color ?? 'var(--fg-muted)' }}>{icon}</span>
          </div>
        )}
        <span style={{ fontSize: 12, color: 'var(--fg-faint)', fontWeight: 500, letterSpacing: '0.01em' }}>{label}</span>
      </div>
      <div style={{ fontSize: 28, fontWeight: 700, color: color ?? 'var(--fg)', lineHeight: 1, letterSpacing: '-0.03em', fontFamily: 'IBM Plex Mono, monospace' }}>
        {value}
      </div>
      {sub && <div style={{ fontSize: 11, color: 'var(--fg-faint)', marginTop: 5 }}>{sub}</div>}
    </div>
  )
}

function UsageBar({ label, used, total, color }: {
  label: string; used: number; total: number; color: string
}) {
  const pct = total > 0 ? Math.min((used / total) * 100, 100) : 0
  return (
    <div style={{ marginBottom: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
        <span style={{ fontSize: 12, color: 'var(--fg-muted)' }}>{label}</span>
        <span style={{ fontSize: 11, color: 'var(--fg-faint)', fontFamily: 'IBM Plex Mono, monospace' }}>
          {used.toFixed(1)} / {total.toFixed(1)} {label.includes('RAM') ? 'MB' : '%'}
        </span>
      </div>
      <div style={{ height: 6, borderRadius: 3, background: 'var(--surface-3)', overflow: 'hidden' }}>
        <div style={{
          height: '100%', borderRadius: 3,
          background: color, width: `${pct}%`,
          transition: 'width 0.6s ease',
          animation: 'statsBarGrow 0.6s ease both',
        }} />
      </div>
    </div>
  )
}

function WorkspaceRow({ ws }: { ws: WorkspaceWithMetrics }) {
  const state   = ws.vm_state ?? 'stopped'
  const color   = STATE_COLOR[state] ?? STATE_COLOR.stopped
  const running = state === 'running'

  return (
    <div style={s.wsRow}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}>
        <div style={{
          width: 8, height: 8, borderRadius: '50%', flexShrink: 0,
          background: color,
          ...(running ? { boxShadow: `0 0 0 2px color-mix(in srgb, ${color} 25%, transparent)` } : {}),
        }} className={running ? 'stats-running-dot' : ''} />
        <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--fg)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {ws.name}
        </span>
        {ws.description && (
          <span style={{ fontSize: 11, color: 'var(--fg-faint)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
            {ws.description}
          </span>
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexShrink: 0 }}>
        {running && ws.cpu_percent != null && (
          <span style={{ fontSize: 11, color: 'var(--fg-faint)', fontFamily: 'IBM Plex Mono, monospace' }}>
            CPU {ws.cpu_percent.toFixed(1)}%
          </span>
        )}
        {running && ws.ram_used_mb != null && ws.ram_total_mb != null && (
          <span style={{ fontSize: 11, color: 'var(--fg-faint)', fontFamily: 'IBM Plex Mono, monospace' }}>
            RAM {fmtBytes(ws.ram_used_mb)}
          </span>
        )}
        <span style={{
          fontSize: 11, fontWeight: 500, padding: '2px 7px', borderRadius: 4,
          background: `color-mix(in srgb, ${color} 10%, transparent)`,
          border: `1px solid color-mix(in srgb, ${color} 20%, transparent)`,
          color: color,
        }}>
          {STATE_LABEL[state] ?? state}
        </span>
      </div>
    </div>
  )
}

function AuditRow({ entry }: { entry: AuditEntry }) {
  const icon  = EVENT_ICON[entry.event]  ?? '·'
  const color = EVENT_COLOR[entry.event] ?? 'var(--fg-faint)'

  return (
    <div style={s.auditRow}>
      <div style={{
        width: 24, height: 24, borderRadius: 6, flexShrink: 0,
        background: `color-mix(in srgb, ${color} 10%, transparent)`,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontSize: 11, color, fontWeight: 700,
      }}>
        {icon}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--fg)', fontFamily: 'IBM Plex Mono, monospace' }}>
            {entry.event}
          </span>
          {entry.workspace && (
            <span style={{ fontSize: 11, color: 'var(--fg-faint)' }}>{entry.workspace}</span>
          )}
        </div>
        <div style={{ fontSize: 11, color: 'var(--fg-faint)', marginTop: 1 }}>
          <span style={{ color: 'var(--fg-muted)' }}>{entry.username}</span>
          {entry.ip && <span style={{ marginLeft: 6 }}>· {entry.ip}</span>}
        </div>
      </div>
      <span style={{ fontSize: 10, color: 'var(--fg-faint)', flexShrink: 0, fontFamily: 'IBM Plex Mono, monospace' }}>
        {fmtRelTime(entry.timestamp)}
      </span>
    </div>
  )
}

// ── Sparkline ─────────────────────────────────────────────────────────────────

function Sparkline({ data, color = 'var(--ok, #22c55e)' }: { data: number[]; color?: string }) {
  const W = 120
  const H = 32
  const PAD = 2

  if (data.length < 2) {
    return (
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ display: 'block' }}>
        <line x1={PAD} y1={H / 2} x2={W - PAD} y2={H / 2}
          stroke="var(--border)" strokeWidth="1" strokeDasharray="3 3" />
      </svg>
    )
  }

  const gradId = `sparkGrad-${color.replace(/[^a-z0-9]/gi, '')}-${Math.random().toString(36).slice(2, 6)}`

  const min = Math.min(...data)
  const max = Math.max(...data)
  const range = max - min || 1

  const xs = data.map((_, i) => PAD + (i / (data.length - 1)) * (W - PAD * 2))
  const ys = data.map(v => PAD + (1 - (v - min) / range) * (H - PAD * 2))

  const polyPoints = xs.map((x, i) => `${x},${ys[i]}`).join(' ')

  // Area path: line points + close down to baseline
  const areaPath =
    `M ${xs[0]},${ys[0]} ` +
    xs.slice(1).map((x, i) => `L ${x},${ys[i + 1]}`).join(' ') +
    ` L ${xs[xs.length - 1]},${H - PAD} L ${xs[0]},${H - PAD} Z`

  const lastX = xs[xs.length - 1]
  const lastY = ys[ys.length - 1]

  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ display: 'block', overflow: 'visible' }}>
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.30" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* Fill area */}
      <path d={areaPath} fill={`url(#${gradId})`} />
      {/* Line */}
      <polyline
        points={polyPoints}
        fill="none"
        stroke={color}
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {/* Dot at last point */}
      <circle cx={lastX} cy={lastY} r="2.5" fill={color} />
    </svg>
  )
}

// ── DonutChart ────────────────────────────────────────────────────────────────

interface DonutSegment {
  value: number
  color: string
  label: string
}

function DonutChart({ segments }: { segments: DonutSegment[] }) {
  const SIZE        = 80
  const R           = 30
  const STROKE      = 12
  const CENTER      = SIZE / 2
  const CIRCUMF     = 2 * Math.PI * R

  const total = segments.reduce((a, seg) => a + seg.value, 0)
  const allZero = total === 0

  if (allZero) {
    return (
      <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} style={{ display: 'block' }}>
        <circle
          cx={CENTER} cy={CENTER} r={R}
          fill="none"
          stroke="var(--border)"
          strokeWidth={STROKE}
        />
        <text
          x={CENTER} y={CENTER + 1}
          textAnchor="middle" dominantBaseline="middle"
          fill="var(--fg-faint)" fontSize="13" fontWeight="700"
          fontFamily="IBM Plex Mono, monospace"
        >
          0
        </text>
      </svg>
    )
  }

  // Build arcs
  let offset = 0
  const arcs = segments
    .filter(seg => seg.value > 0)
    .map(seg => {
      const dash    = (seg.value / total) * CIRCUMF
      const gap     = CIRCUMF - dash
      const arc     = { seg, dash, gap, offset }
      offset += dash
      return arc
    })

  // Rotate start so first segment begins at top (-90deg = -CIRCUMF/4 offset)
  const startOffset = CIRCUMF / 4

  return (
    <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} style={{ display: 'block' }}>
      {arcs.map(({ seg, dash, gap, offset: arcOffset }, i) => (
        <circle
          key={i}
          cx={CENTER} cy={CENTER} r={R}
          fill="none"
          stroke={seg.color}
          strokeWidth={STROKE}
          strokeDasharray={`${dash} ${gap}`}
          strokeDashoffset={startOffset - arcOffset}
          strokeLinecap="butt"
          style={{ transition: 'stroke-dasharray 0.5s ease, stroke-dashoffset 0.5s ease' }}
        />
      ))}
      <text
        x={CENTER} y={CENTER + 1}
        textAnchor="middle" dominantBaseline="middle"
        fill="var(--fg)" fontSize="13" fontWeight="700"
        fontFamily="IBM Plex Mono, monospace"
      >
        {total}
      </text>
    </svg>
  )
}

// ── Main Stats component ──────────────────────────────────────────────────────

export function Stats() {
  const [data,    setData   ] = useState<StatsSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error,   setError  ] = useState<string | null>(null)
  const [history, setHistory] = useState<MetricPoint[]>([])

  // Use a ref to always have the latest history inside the load callback
  // without adding it to the dependency array.
  const historyRef = useRef<MetricPoint[]>([])
  historyRef.current = history

  const load = async () => {
    try {
      const [wsList, userList, auditList] = await Promise.all([
        getWorkspaces().catch(() => [] as WorkspaceWithMetrics[]),
        getUsers().catch(() => [] as User[]),
        getAuditLog({ page: 1, page_size: 20 }).catch(() => [] as AuditEntry[]),
      ])
      const workspaces = (wsList ?? []) as WorkspaceWithMetrics[]

      const runningWs = workspaces.filter(w => w.vm_state === 'running')
      const cpu    = runningWs.reduce((a, w) => a + (w.cpu_percent  ?? 0), 0)
      const ramMB  = runningWs.reduce((a, w) => a + (w.ram_used_mb  ?? 0), 0)

      const point: MetricPoint = {
        t:       Date.now(),
        cpu,
        ramMB,
        running: runningWs.length,
      }

      setHistory(prev => {
        const next = [...prev, point]
        return next.length > 30 ? next.slice(next.length - 30) : next
      })

      setData({
        workspaces,
        users:    userList ?? [],
        audit:    auditList ?? [],
        loadedAt: new Date(),
      })
      setError(null)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Error cargando estadísticas')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
    const id = setInterval(load, 10_000)
    return () => clearInterval(id)
  }, []) // eslint-disable-line

  if (loading) {
    return (
      <div style={s.root}>
        <div style={s.loadingMsg}>Cargando estadísticas…</div>
      </div>
    )
  }

  if (error) {
    return (
      <div style={s.root}>
        <div style={{ ...s.loadingMsg, color: 'var(--err)' }}>{error}</div>
      </div>
    )
  }

  const ws        = data!.workspaces
  const running   = ws.filter(w => w.vm_state === 'running')
  const suspended = ws.filter(w => w.vm_state === 'suspended')
  const stopped   = ws.filter(w => w.vm_state === 'stopped')

  const totalCpuPct   = running.reduce((a, w) => a + (w.cpu_percent  ?? 0), 0)
  const totalRamUsed  = running.reduce((a, w) => a + (w.ram_used_mb  ?? 0), 0)
  const totalRamAvail = running.reduce((a, w) => a + (w.ram_total_mb ?? 0), 0)
  const activeSessions = ws.reduce((a, w) => a + (w.active_sessions ?? 0), 0)

  // Derived sparkline data arrays
  const cpuHistory = history.map(p => p.cpu)
  const ramHistory = history.map(p => p.ramMB)

  // Donut segments
  const donutSegments: DonutSegment[] = [
    { value: running.length,   color: 'var(--ok,   #22c55e)', label: 'Activos'     },
    { value: suspended.length, color: 'var(--warn, #f59e0b)', label: 'Suspendidos' },
    { value: stopped.length,   color: 'var(--fg-faint, #484848)', label: 'Detenidos' },
  ]

  return (
    <div style={s.root}>
      {/* ── Header ─────────────────────────────────────────────────────── */}
      <div style={s.header}>
        <div>
          <h2 style={s.title}>Estadísticas</h2>
          <p style={s.sub}>
            {data!.loadedAt.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
            {' · '}actualizado cada 10 s
          </p>
        </div>
        <button style={s.refreshBtn} onClick={load} title="Actualizar ahora">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M1 8a7 7 0 1 0 7-7 7 7 0 0 0-4.95 2.05L1 5"/>
            <path d="M1 1v4h4"/>
          </svg>
          Actualizar
        </button>
      </div>

      {/* ── Overview cards ──────────────────────────────────────────────── */}
      <div style={s.cardGrid}>
        <StatCard
          label="Workspaces"
          value={ws.length}
          sub={`${running.length} activos · ${suspended.length} suspendidos`}
          color="var(--fg)"
          icon={
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <rect x="1.5" y="1.5" width="5.5" height="5.5" rx="1.5"/>
              <rect x="9" y="1.5" width="5.5" height="5.5" rx="1.5"/>
              <rect x="1.5" y="9" width="5.5" height="5.5" rx="1.5"/>
              <rect x="9" y="9" width="5.5" height="5.5" rx="1.5"/>
            </svg>
          }
        />
        <StatCard
          label="Activos ahora"
          value={running.length}
          sub={running.length > 0 ? `${activeSessions} sesiones abiertas` : 'Ninguno ejecutándose'}
          color="var(--ok, #22c55e)"
          icon={
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="8" cy="8" r="6.5"/>
              <path d="M6 5.5l5 2.5-5 2.5V5.5z" fill="currentColor" stroke="none"/>
            </svg>
          }
        />
        <StatCard
          label="Usuarios"
          value={data!.users.length}
          sub={`${data!.users.filter(u => u.role === 'admin').length} admins`}
          color="var(--info, #93c5fd)"
          icon={
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="6" cy="5.5" r="2.8"/>
              <path d="M1 14c0-2.8 2.2-5 5-5s5 2.2 5 5"/>
              <path d="M12 4a2.5 2.5 0 0 1 0 5M15 14c0-2.2-1.5-4-3.5-4.5"/>
            </svg>
          }
        />
        <StatCard
          label="Sesiones activas"
          value={activeSessions}
          sub="Conexiones abiertas al panel"
          color="var(--warn, #f59e0b)"
          icon={
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="4" width="12" height="9" rx="1.5"/>
              <path d="M5.5 4V3a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1M8 8.5v1M6.5 8.5h3"/>
            </svg>
          }
        />
      </div>

      {/* ── Charts row ──────────────────────────────────────────────────── */}
      <div style={s.chartsGrid}>

        {/* CPU sparkline card */}
        <div style={s.chartCard} className="stats-fade">
          <div style={s.chartCardLabel}>CPU</div>
          <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ fontSize: 26, fontWeight: 700, color: 'var(--ok, #22c55e)', lineHeight: 1, fontFamily: 'IBM Plex Mono, monospace', letterSpacing: '-0.03em' }}>
              {totalCpuPct.toFixed(1)}%
            </div>
            <Sparkline data={cpuHistory} color="var(--ok, #22c55e)" />
          </div>
          <div style={{ fontSize: 11, color: 'var(--fg-faint)', marginTop: 6 }}>
            Suma de workspaces activos · últimos {history.length} puntos
          </div>
        </div>

        {/* RAM sparkline card */}
        <div style={s.chartCard} className="stats-fade">
          <div style={s.chartCardLabel}>RAM</div>
          <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ fontSize: 26, fontWeight: 700, color: 'var(--info, #93c5fd)', lineHeight: 1, fontFamily: 'IBM Plex Mono, monospace', letterSpacing: '-0.03em' }}>
              {fmtBytes(totalRamUsed)}
            </div>
            <Sparkline data={ramHistory} color="var(--info, #93c5fd)" />
          </div>
          <div style={{ fontSize: 11, color: 'var(--fg-faint)', marginTop: 6 }}>
            Memoria utilizada · últimos {history.length} puntos
          </div>
        </div>

        {/* Workspaces donut card */}
        <div style={s.chartCard} className="stats-fade">
          <div style={s.chartCardLabel}>Workspaces activos</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
            <DonutChart segments={donutSegments} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {donutSegments.map(seg => (
                <div key={seg.label} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{
                    display: 'inline-flex', alignItems: 'center', gap: 5,
                    padding: '2px 8px', borderRadius: 20,
                    background: `color-mix(in srgb, ${seg.color} 12%, transparent)`,
                    border: `1px solid color-mix(in srgb, ${seg.color} 22%, transparent)`,
                  }}>
                    <span style={{ fontSize: 12, fontWeight: 700, color: seg.color, fontFamily: 'IBM Plex Mono, monospace' }}>
                      {seg.value}
                    </span>
                    <span style={{ fontSize: 11, color: 'var(--fg-faint)' }}>
                      {seg.label}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>

      </div>

      {/* ── Two-column body ─────────────────────────────────────────────── */}
      <div style={s.body}>

        {/* ─ Left column ─────────────────────────────────────────────── */}
        <div style={s.col}>

          {/* Resource usage */}
          {running.length > 0 && (
            <div style={s.section}>
              <div style={s.sectionTitle}>Recursos en uso</div>
              <UsageBar
                label="CPU total"
                used={totalCpuPct}
                total={running.length * 100}
                color="var(--ok, #22c55e)"
              />
              {totalRamAvail > 0 && (
                <UsageBar
                  label="RAM total"
                  used={totalRamUsed}
                  total={totalRamAvail}
                  color="var(--info, #93c5fd)"
                />
              )}
              <p style={{ fontSize: 11, color: 'var(--fg-faint)', margin: 0 }}>
                Suma de los workspaces activos en este momento.
              </p>
            </div>
          )}

          {/* Estado por workspace */}
          <div style={s.section}>
            <div style={s.sectionTitle}>Workspaces</div>
            {ws.length === 0 ? (
              <div style={s.empty}>No hay workspaces creados.</div>
            ) : (
              <div>
                {ws.map(w => <WorkspaceRow key={w.id} ws={w} />)}
              </div>
            )}
          </div>

          {/* Distribution chart */}
          {ws.length > 0 && (
            <div style={s.section}>
              <div style={s.sectionTitle}>Distribución de estado</div>
              <div style={{ display: 'flex', gap: 6, marginBottom: 10, height: 8, borderRadius: 4, overflow: 'hidden' }}>
                {running.length > 0 && (
                  <div style={{ flex: running.length, background: 'var(--ok, #22c55e)', borderRadius: 4 }} title={`Activos: ${running.length}`} />
                )}
                {suspended.length > 0 && (
                  <div style={{ flex: suspended.length, background: 'var(--warn, #f59e0b)', borderRadius: 4 }} title={`Suspendidos: ${suspended.length}`} />
                )}
                {stopped.length > 0 && (
                  <div style={{ flex: stopped.length, background: 'var(--surface-4, #282828)', borderRadius: 4 }} title={`Detenidos: ${stopped.length}`} />
                )}
              </div>
              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                {[
                  { label: 'Activos',     count: running.length,   color: 'var(--ok, #22c55e)'          },
                  { label: 'Suspendidos', count: suspended.length, color: 'var(--warn, #f59e0b)'         },
                  { label: 'Detenidos',   count: stopped.length,   color: 'var(--fg-faint, #484848)'     },
                ].filter(r => r.count > 0).map(r => (
                  <div key={r.label} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <div style={{ width: 8, height: 8, borderRadius: 2, background: r.color }} />
                    <span style={{ fontSize: 11, color: r.color, fontWeight: 600, fontFamily: 'IBM Plex Mono, monospace' }}>{r.count}</span>
                    <span style={{ fontSize: 11, color: 'var(--fg-faint)' }}>{r.label}</span>
                    <span style={{ fontSize: 10, color: 'var(--fg-faint)', opacity: 0.6 }}>
                      ({Math.round(r.count / ws.length * 100)}%)
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* ─ Right column ─────────────────────────────────────────────── */}
        <div style={s.col}>

          {/* Actividad reciente */}
          <div style={s.section}>
            <div style={s.sectionTitle}>Actividad reciente</div>
            {data!.audit.length === 0 ? (
              <div style={s.empty}>Sin eventos recientes.</div>
            ) : (
              <div>
                {data!.audit.slice(0, 15).map((e, i) => (
                  <AuditRow key={`${e.timestamp}-${i}`} entry={e} />
                ))}
              </div>
            )}
          </div>

          {/* Usuarios */}
          {data!.users.length > 0 && (
            <div style={s.section}>
              <div style={s.sectionTitle}>Usuarios ({data!.users.length})</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {data!.users.map(u => (
                  <div key={u.username} style={s.userChip}>
                    <div style={{
                      width: 22, height: 22, borderRadius: 6, background: 'var(--surface-3)',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      fontSize: 11, fontWeight: 700, color: 'var(--fg-muted)', flexShrink: 0,
                    }}>
                      {u.username[0].toUpperCase()}
                    </div>
                    <span style={{ fontSize: 12, color: 'var(--fg)' }}>{u.username}</span>
                    {u.role === 'admin' && (
                      <span style={{ fontSize: 10, color: 'var(--info)', fontFamily: 'IBM Plex Mono, monospace', fontWeight: 600 }}>
                        admin
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ── Styles ────────────────────────────────────────────────────────────────────

const s: Record<string, React.CSSProperties> = {
  root: {
    height: '100%', overflowY: 'auto',
    padding: 'clamp(16px, 3vw, 32px) clamp(16px, 4vw, 40px)',
    background: 'var(--surface)',
  },

  header: {
    display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start',
    marginBottom: 24,
  },
  title: { margin: 0, fontSize: 18, fontWeight: 600 },
  sub:   { margin: '4px 0 0', fontSize: 11, color: 'var(--fg-faint)', fontFamily: 'IBM Plex Mono, monospace' },

  refreshBtn: {
    display: 'inline-flex', alignItems: 'center', gap: 6,
    background: 'transparent', border: '1px solid var(--border)',
    borderRadius: 6, padding: '6px 12px', cursor: 'pointer',
    fontSize: 12, color: 'var(--fg-muted)', fontFamily: 'inherit',
    transition: 'background .12s, color .12s',
  },

  cardGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
    gap: 12, marginBottom: 16,
  },

  statCard: {
    background: 'var(--surface-1)', border: '1px solid var(--border)',
    borderRadius: 10, padding: '16px 18px',
    transition: 'border-color .15s',
  },

  // ── Charts row ──────────────────────────────────────────────────────────────
  chartsGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
    gap: 12, marginBottom: 24,
  },

  chartCard: {
    background: 'var(--surface-1)', border: '1px solid var(--border)',
    borderRadius: 10, padding: '16px 18px',
    transition: 'border-color .15s',
  },

  chartCardLabel: {
    fontSize: 11, fontWeight: 700, color: 'var(--fg-faint)',
    textTransform: 'uppercase' as const, letterSpacing: '0.07em',
    marginBottom: 10,
  },

  body: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))',
    gap: 16, alignItems: 'start',
  },

  col: { display: 'flex', flexDirection: 'column', gap: 16 },

  section: {
    background: 'var(--surface-1)', border: '1px solid var(--border)',
    borderRadius: 10, padding: '16px 18px',
  },

  sectionTitle: {
    fontSize: 11, fontWeight: 700, color: 'var(--fg-faint)',
    textTransform: 'uppercase' as const, letterSpacing: '0.07em',
    marginBottom: 14,
  },

  wsRow: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    gap: 12, padding: '8px 0',
    borderBottom: '1px solid var(--border-subtle, #1c1c1c)',
  },

  auditRow: {
    display: 'flex', alignItems: 'flex-start', gap: 10,
    padding: '7px 0', borderBottom: '1px solid var(--border-subtle, #1c1c1c)',
  },

  userChip: {
    display: 'flex', alignItems: 'center', gap: 7,
    padding: '5px 9px', borderRadius: 6,
    background: 'var(--surface)', border: '1px solid var(--border)',
    fontSize: 12,
  },

  loadingMsg: {
    padding: '32px', color: 'var(--fg-muted)', fontSize: 13,
  },

  empty: { fontSize: 12, color: 'var(--fg-faint)', fontStyle: 'italic', padding: '4px 0' },
}
