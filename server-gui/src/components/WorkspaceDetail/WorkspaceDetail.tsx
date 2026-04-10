import React, { useEffect, useState, useCallback } from 'react'
import type { WorkspaceWithMetrics, VMStatus, ProjectLanguage, ProjectMode, AccessMethod } from '../../../../shared/types/workspace'
import { startWorkspace, stopWorkspace, suspendWorkspace, deleteWorkspace, updateWorkspace, getUsers, getWorkspacePolicy, updateWorkspacePolicy, getWorkspaceSessions, kickSession, screenshotUrl } from '../../lib/api'
import type { User } from '../../../../shared/types/user'
import type { WorkspacePolicy, WorkspaceSession } from '../../../../shared/types/workspace'

// ── Keyframes ─────────────────────────────────────────────────────────────────
const KF_ID = 'tsuki-detail-kf'
if (typeof document !== 'undefined' && !document.getElementById(KF_ID)) {
  const el = document.createElement('style')
  el.id = KF_ID
  el.textContent = `
    @keyframes fadeIn  { from { opacity:0 } to { opacity:1 } }
    @keyframes fadeUp  { from { opacity:0; transform:translateY(16px) scale(.985) } to { opacity:1; transform:translateY(0) scale(1) } }
    @keyframes tab-in  { from { opacity:0; transform:translateX(8px) } to { opacity:1; transform:translateX(0) } }
  `
  document.head.appendChild(el)
}

interface Props {
  workspace: WorkspaceWithMetrics
  onClose:   () => void
  onRefresh: () => Promise<void>
}

type Tab = 'overview' | 'config' | 'users' | 'resources' | 'access' | 'policy' | 'monitor' | 'danger'

const STATUS_COLOR: Record<VMStatus, string> = {
  running:   'var(--ok, #22c55e)',
  suspended: 'var(--warn, #f59e0b)',
  stopped:   'var(--fg-faint, #484848)',
}

// ── MiniPreview ───────────────────────────────────────────────────────────────
// Thumbnail compacto del estado del servidor para el header del modal.
function MiniPreview({ ws }: { ws: WorkspaceWithMetrics }) {
  const running   = ws.vm_state === 'running'
  const suspended = ws.vm_state === 'suspended'
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!running) return
    const id = setInterval(() => setTick(t => t + 1), 900)
    return () => clearInterval(id)
  }, [running])

  const pal = running ? {
    bg: '#071410', border: '#0f2e22', header: '#040e0b',
    dot1: '#ff5f56', dot2: '#ffbd2e', dot3: '#27c93f',
    bar: '#22c55e', text: '#4ade80', muted: '#166534',
  } : suspended ? {
    bg: '#120e05', border: '#2e2210', header: '#0c0903',
    dot1: '#4a3820', dot2: '#806020', dot3: '#4a3820',
    bar: '#f59e0b', text: '#d97706', muted: '#7c5a10',
  } : {
    bg: '#0d0d0d', border: '#1a1a1a', header: '#0a0a0a',
    dot1: '#252525', dot2: '#252525', dot3: '#252525',
    bar: '#282828', text: '#2e2e2e', muted: '#1e1e1e',
  }

  const cpuPct = ws.cpu_percent ?? (running ? 28 : 0)
  const ramPct = ws.ram_total_mb
    ? Math.round(((ws.ram_used_mb ?? 0) / ws.ram_total_mb) * 100)
    : running ? 34 : 0

  return (
    <div style={{
      width: 130, height: 72, borderRadius: 6, overflow: 'hidden', flexShrink: 0,
      background: pal.bg, border: `1px solid ${pal.border}`,
      filter: running || suspended ? 'none' : 'grayscale(1) opacity(.4)',
      transition: 'filter .4s',
    }}>
      {/* title bar */}
      <div style={{ height: 14, background: pal.header, borderBottom: `1px solid ${pal.border}`,
        display: 'flex', alignItems: 'center', gap: 3, padding: '0 6px' }}>
        {[pal.dot1, pal.dot2, pal.dot3].map((c, i) => (
          <span key={i} style={{ width: 4.5, height: 4.5, borderRadius: '50%', background: c }} />
        ))}
        <span style={{ flex: 1 }} />
        <span style={{ fontSize: 5.5, color: pal.text, fontFamily: 'IBM Plex Mono, monospace', opacity: .8 }}>
          {ws.name}
        </span>
      </div>
      {/* body */}
      <div style={{ display: 'flex', height: 'calc(100% - 14px)' }}>
        {/* terminal lines */}
        <div style={{ flex: 1, padding: '4px 5px', display: 'flex', flexDirection: 'column', gap: 2 }}>
          {[72, 55, 88, 44, 61].map((w, i) => (
            <div key={i} style={{ height: 2, borderRadius: 1, background: pal.muted,
              width: `${w + (running && i === 0 ? (tick % 4) * 3 : 0)}%`, opacity: running ? .6 : .25,
              transition: 'width .9s ease' }} />
          ))}
        </div>
        {/* metrics */}
        <div style={{ width: 36, borderLeft: `1px solid ${pal.border}`, padding: '4px 5px',
          display: 'flex', flexDirection: 'column', gap: 4 }}>
          {[{ label: 'CPU', val: cpuPct }, { label: 'RAM', val: ramPct }].map(({ label, val }) => (
            <div key={label}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 1.5 }}>
                <span style={{ fontSize: 5, color: pal.text, fontFamily: 'IBM Plex Mono, monospace', opacity: .7 }}>{label}</span>
                <span style={{ fontSize: 5, color: pal.text, fontFamily: 'IBM Plex Mono, monospace', opacity: .5 }}>{Math.round(val)}%</span>
              </div>
              <div style={{ height: 2.5, borderRadius: 1.5, background: `rgba(255,255,255,.06)`, overflow: 'hidden' }}>
                <div style={{ width: `${running ? val : 0}%`, height: '100%', background: pal.bar,
                  borderRadius: 1.5, transition: 'width 1.2s ease' }} />
              </div>
            </div>
          ))}
          {running && (
            <div style={{ display: 'flex', alignItems: 'flex-end', gap: .8, marginTop: 2, height: 10 }}>
              {[.3,.6,.4,.8,.5,.7,.35,.9].map((h, i) => (
                <div key={i} style={{
                  width: 2, height: `${Math.max(1.5, h * (cpuPct / 100 + .3) * 10)}px`,
                  background: pal.bar, borderRadius: .5, opacity: .5 + h * .35,
                  transition: 'height .9s ease',
                }} />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

const BOARDS    = ['uno', 'mega', 'nano', 'esp32', 'esp8266', 'rp2040', 'Due', 'MKR WiFi 1010']
const LANGS: { value: ProjectLanguage; label: string }[] = [
  { value: 'go',     label: 'Go'      },
  { value: 'cpp',    label: 'C++'     },
  { value: 'ino',    label: 'Arduino' },
  { value: 'python', label: 'Python'  },
]

// ── WorkspaceDetail ───────────────────────────────────────────────────────────

export function WorkspaceDetail({ workspace: ws, onClose, onRefresh }: Props) {
  const [tab,    setTab]    = useState<Tab>('overview')
  const [busy,   setBusy]   = useState<string | null>(null)
  const [msg,    setMsg]    = useState<{ text: string; ok: boolean } | null>(null)

  // Dismiss msg after 3s
  useEffect(() => {
    if (!msg) return
    const id = setTimeout(() => setMsg(null), 3000)
    return () => clearTimeout(id)
  }, [msg])

  const action = useCallback(async (label: string, fn: () => Promise<void>) => {
    setBusy(label)
    try {
      await fn()
      await onRefresh()
      setMsg({ text: `${label} completado`, ok: true })
    } catch (e: unknown) {
      setMsg({ text: e instanceof Error ? e.message : `Error en ${label}`, ok: false })
    } finally { setBusy(null) }
  }, [onRefresh])

  const vmState = ws.vm_state

  const TABS: { id: Tab; label: string }[] = [
    { id: 'overview',   label: 'Resumen'       },
    { id: 'config',     label: 'Configuración' },
    { id: 'users',      label: 'Usuarios'      },
    { id: 'resources',  label: 'Recursos'      },
    { id: 'access',     label: 'Acceso'        },
    { id: 'danger',     label: 'Zona peligro'  },
  ]

  return (
    /* Backdrop */
    <div style={s.backdrop} onClick={onClose}>
      <div style={s.modal} onClick={e => e.stopPropagation()}>
        {/* ── Header ─────────────────────────────────────────────────── */}
        <div style={s.header}>
          {/* Mini server preview thumbnail */}
          <MiniPreview ws={ws} />

          <div style={s.headerLeft}>
            <div>
              <h2 style={s.headerTitle}>{ws.name}</h2>
              {ws.description && <p style={s.headerDesc}>{ws.description}</p>}
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' as const }}>
              <div style={s.statusPill}>
                <span style={{ width: 7, height: 7, borderRadius: '50%', background: STATUS_COLOR[vmState], flexShrink: 0,
                  boxShadow: vmState === 'running' ? `0 0 6px color-mix(in srgb, ${STATUS_COLOR[vmState]} 60%, transparent)` : 'none' }} />
                <span style={{ fontSize: 12, color: STATUS_COLOR[vmState], fontWeight: 500 }}>{vmState}</span>
              </div>
              {ws.active_sessions > 0 && (
                <span style={s.sessionsBadge}>{ws.active_sessions} sesión{ws.active_sessions !== 1 ? 'es' : ''}</span>
              )}
              {ws.vm_ip && (
                <span style={{ ...s.sessionsBadge, fontFamily: 'IBM Plex Mono, monospace', fontSize: 10.5 }}>
                  {ws.vm_ip}
                </span>
              )}
            </div>
          </div>

          {/* VM Controls */}
          <div style={s.vmControls}>
            <VmBtn label="Start"   icon="▶" disabled={vmState === 'running'  || !!busy} busy={busy === 'Start'}   onClick={() => action('Start',   () => startWorkspace(ws.id))} />
            <VmBtn label="Suspend" icon="⏸" disabled={vmState !== 'running'  || !!busy} busy={busy === 'Suspend'} onClick={() => action('Suspend', () => suspendWorkspace(ws.id))} />
            <VmBtn label="Stop"    icon="⏹" disabled={vmState === 'stopped'  || !!busy} busy={busy === 'Stop'}    onClick={() => action('Stop',    () => stopWorkspace(ws.id))} />
          </div>

          <button style={s.closeBtn} onClick={onClose}>
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
              <line x1="1" y1="1" x2="11" y2="11"/><line x1="11" y1="1" x2="1" y2="11"/>
            </svg>
          </button>
        </div>

        {/* Toast message */}
        {msg && (
          <div style={{ ...s.toast, borderColor: msg.ok ? 'color-mix(in srgb,var(--ok) 30%,transparent)' : 'color-mix(in srgb,var(--err) 30%,transparent)', color: msg.ok ? 'var(--ok)' : 'var(--err)', background: msg.ok ? 'color-mix(in srgb,var(--ok) 8%,transparent)' : 'color-mix(in srgb,var(--err) 8%,transparent)' }}>
            {msg.text}
          </div>
        )}

        {/* ── Tabs ───────────────────────────────────────────────────── */}
        <div style={s.tabBar}>
          {TABS.map(t => (
            <button
              key={t.id}
              style={{
                ...s.tabBtn,
                ...(tab === t.id ? s.tabBtnActive : {}),
                ...(t.id === 'danger' ? { color: tab === 'danger' ? 'var(--err)' : 'color-mix(in srgb,var(--err) 60%,var(--fg-faint))' } : {}),
              }}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* ── Body ───────────────────────────────────────────────────── */}
        <div style={s.body}>
          <div key={tab} style={{ animation: 'tab-in 160ms cubic-bezier(.16,1,.3,1) both' }}>
            {tab === 'overview'  && <TabOverview  ws={ws} />}
            {tab === 'config'    && <TabConfig    ws={ws} onSaved={onRefresh} />}
            {tab === 'users'     && <TabUsers     ws={ws} onSaved={onRefresh} />}
            {tab === 'resources' && <TabResources ws={ws} />}
            {tab === 'access'    && <TabAccess    ws={ws} />}
            {tab === 'danger'    && <TabDanger    ws={ws} onDelete={() => action('Delete', () => deleteWorkspace(ws.id).then(onClose))} busy={busy === 'Delete'} />}
          </div>
        </div>
      </div>
    </div>
  )
}

// ── Tab: Overview ─────────────────────────────────────────────────────────────

function TabOverview({ ws }: { ws: WorkspaceWithMetrics }) {
  const created = new Date(ws.created_at).toLocaleDateString('es-ES', { day: '2-digit', month: 'short', year: 'numeric' })
  return (
    <div style={s.tabContent}>
      <div style={s.grid2}>
        {/* Estado del microVM */}
        <InfoCard title="MicroVM">
          <InfoRow label="Estado"     value={ws.vm_state} valueColor={`color-mix(in srgb,${ws.vm_state === 'running' ? 'var(--ok)' : ws.vm_state === 'suspended' ? 'var(--warn)' : 'var(--fg-faint)'} 100%,transparent)`} />
          <InfoRow label="IP interna" value={ws.vm_ip   || '—'} mono />
          <InfoRow label="CPU"        value={ws.vm_state === 'running' ? `${ws.cpu_percent?.toFixed(1) ?? 0} %` : '—'} />
          <InfoRow label="RAM"        value={ws.vm_state === 'running' ? `${ws.ram_used_mb ?? 0} / ${ws.ram_total_mb ?? 0} MB` : '—'} />
          <InfoRow label="vCPUs"      value={String(ws.vm.vcpus)} />
          <InfoRow label="Disco"      value={`${ws.vm.disk_gb} GB${ws.vm.encrypted ? ' · cifrado' : ''}`} />
        </InfoCard>

        {/* Proyecto */}
        <InfoCard title="Proyecto">
          <InfoRow label="Modo"      value={ws.project.mode} />
          <InfoRow label="Board"     value={ws.project.board} mono />
          <InfoRow label="Lenguaje"  value={ws.project.language} mono />
          <InfoRow label="Paquetes"  value={(ws.project.packages ?? []).length > 0 ? (ws.project.packages ?? []).join(', ') : 'ninguno'} />
        </InfoCard>

        {/* Acceso */}
        <InfoCard title="Acceso">
          <InfoRow label="Métodos"   value={(ws.access_methods ?? []).join(', ') || '—'} />
          <InfoRow label="Sesiones"  value={`${ws.active_sessions} / 5 activas`} />
          <InfoRow label="Usuarios"  value={`${(ws.users ?? []).length} asignado${(ws.users ?? []).length !== 1 ? 's' : ''}`} />
          <InfoRow label="Grupos"    value={(ws.groups ?? []).length > 0 ? (ws.groups ?? []).join(', ') : '—'} />
        </InfoCard>

        {/* Meta */}
        <InfoCard title="Metadata">
          <InfoRow label="ID"        value={ws.id.slice(0, 8) + '…'} mono />
          <InfoRow label="Creado"    value={created} />
          <InfoRow label="Memoria"   value={`${ws.vm.memory_mb} MB`} />
        </InfoCard>
      </div>
    </div>
  )
}

// ── Tab: Config ───────────────────────────────────────────────────────────────

function TabConfig({ ws, onSaved }: { ws: WorkspaceWithMetrics; onSaved: () => Promise<void> }) {
  const [name,      setName]      = useState(ws.name)
  const [desc,      setDesc]      = useState(ws.description)
  const [board,     setBoard]     = useState(ws.project.board)
  const [language,  setLanguage]  = useState<ProjectLanguage>(ws.project.language)
  const [mode,      setMode]      = useState<ProjectMode>(ws.project.mode)
  const [memoryMb,  setMemoryMb]  = useState(ws.vm.memory_mb)
  const [vcpus,     setVcpus]     = useState(ws.vm.vcpus)
  const [diskGb,    setDiskGb]    = useState(ws.vm.disk_gb)
  const [busy,      setBusy]      = useState(false)
  const [msg,       setMsg]       = useState<{ text: string; ok: boolean } | null>(null)

  const save = async () => {
    setBusy(true)
    try {
      await updateWorkspace(ws.id, {
        name: name.trim(), description: desc.trim(),
        project: { board, language, mode },
        vm: { memory_mb: memoryMb, vcpus, disk_gb: diskGb, encrypted: ws.vm.encrypted },
      })
      await onSaved()
      setMsg({ text: 'Cambios guardados', ok: true })
    } catch (e: unknown) {
      setMsg({ text: e instanceof Error ? e.message : 'Error guardando', ok: false })
    } finally { setBusy(false) }
  }

  return (
    <div style={s.tabContent}>
      {msg && (
        <div style={{ ...s.toast, marginBottom: 16, borderColor: msg.ok ? 'color-mix(in srgb,var(--ok) 30%,transparent)' : 'color-mix(in srgb,var(--err) 30%,transparent)', color: msg.ok ? 'var(--ok)' : 'var(--err)', background: msg.ok ? 'color-mix(in srgb,var(--ok) 8%,transparent)' : 'color-mix(in srgb,var(--err) 8%,transparent)' }}>
          {msg.text}
        </div>
      )}

      <div style={s.configGrid}>
        {/* General */}
        <Section title="General">
          <CField label="Nombre">
            <input style={s.input} value={name} onChange={e => setName(e.target.value)} />
          </CField>
          <CField label="Descripción">
            <textarea style={{ ...s.input, resize: 'none', height: 64 }} value={desc} onChange={e => setDesc(e.target.value)} />
          </CField>
        </Section>

        {/* Proyecto */}
        <Section title="Proyecto">
          <CField label="Modo">
            <div style={s.segmented}>
              {(['single', 'multi'] as ProjectMode[]).map(m => (
                <button key={m} style={{ ...s.segBtn, ...(mode === m ? s.segActive : {}) }} onClick={() => setMode(m)}>
                  {m === 'single' ? 'Único' : 'Multi'}
                </button>
              ))}
            </div>
          </CField>
          <CField label="Board">
            <select style={s.select} value={board} onChange={e => setBoard(e.target.value)}>
              {BOARDS.map(b => <option key={b} value={b}>{b}</option>)}
            </select>
          </CField>
          <CField label="Lenguaje">
            <div style={s.langGrid}>
              {LANGS.map(l => (
                <button key={l.value} style={{ ...s.langBtn, ...(language === l.value ? s.langActive : {}) }}
                  onClick={() => setLanguage(l.value)}>
                  {l.label}
                </button>
              ))}
            </div>
          </CField>
        </Section>

        {/* VM Resources */}
        <Section title="Recursos del microVM">
          <CField label={`RAM — ${memoryMb} MB`}>
            <input type="range" min={128} max={4096} step={128} value={memoryMb}
              onChange={e => setMemoryMb(Number(e.target.value))}
              style={{ width: '100%', accentColor: 'var(--fg)' }} />
            <div style={s.rangeHints}><span>128 MB</span><span>4 GB</span></div>
          </CField>
          <CField label="vCPUs">
            <div style={s.segmented}>
              {[1, 2, 4, 8].map(n => (
                <button key={n} style={{ ...s.segBtn, ...(vcpus === n ? s.segActive : {}) }} onClick={() => setVcpus(n)}>{n}</button>
              ))}
            </div>
          </CField>
          <CField label={`Disco — ${diskGb} GB`}>
            <input type="range" min={1} max={50} step={1} value={diskGb}
              onChange={e => setDiskGb(Number(e.target.value))}
              style={{ width: '100%', accentColor: 'var(--fg)' }} />
            <div style={s.rangeHints}><span>1 GB</span><span>50 GB</span></div>
          </CField>
          <div style={s.encryptRow}>
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 500 }}>Cifrado LUKS2</div>
              <div style={{ fontSize: 11, color: 'var(--fg-faint)', marginTop: 2 }}>
                {ws.vm.encrypted ? 'Habilitado (no puede cambiar en caliente)' : 'Deshabilitado'}
              </div>
            </div>
            <span style={{
              fontSize: 11, padding: '2px 8px', borderRadius: 4,
              background: ws.vm.encrypted ? 'color-mix(in srgb,var(--ok) 12%,transparent)' : 'var(--surface-3)',
              color: ws.vm.encrypted ? 'var(--ok)' : 'var(--fg-faint)',
              border: `1px solid ${ws.vm.encrypted ? 'color-mix(in srgb,var(--ok) 25%,transparent)' : 'var(--border)'}`,
            }}>
              {ws.vm.encrypted ? 'cifrado' : 'sin cifrar'}
            </span>
          </div>
        </Section>
      </div>

      <div style={s.saveRow}>
        <button style={{ ...s.btnSolid, opacity: busy ? 0.5 : 1 }} disabled={busy} onClick={save}>
          {busy ? 'Guardando…' : 'Guardar cambios'}
        </button>
      </div>
    </div>
  )
}

// ── Tab: Users ────────────────────────────────────────────────────────────────

function TabUsers({ ws, onSaved }: { ws: WorkspaceWithMetrics; onSaved: () => Promise<void> }) {
  const [allUsers,  setAllUsers]  = useState<User[]>([])
  const [selected,  setSelected]  = useState<string[]>(ws.users ?? [])
  const [busy,      setBusy]      = useState(false)
  const [msg,       setMsg]       = useState<{ text: string; ok: boolean } | null>(null)

  useEffect(() => { getUsers().then(data => setAllUsers(data ?? [])).catch(() => {}) }, [])

  const toggle = (u: string) =>
    setSelected(prev => prev.includes(u) ? prev.filter(x => x !== u) : [...prev, u])

  const save = async () => {
    setBusy(true)
    try {
      await updateWorkspace(ws.id, { users: selected })
      await onSaved()
      setMsg({ text: 'Usuarios actualizados', ok: true })
    } catch (e: unknown) {
      setMsg({ text: e instanceof Error ? e.message : 'Error', ok: false })
    } finally { setBusy(false) }
  }

  return (
    <div style={s.tabContent}>
      {msg && (
        <div style={{ ...s.toast, marginBottom: 16, borderColor: msg.ok ? 'color-mix(in srgb,var(--ok) 30%,transparent)' : 'color-mix(in srgb,var(--err) 30%,transparent)', color: msg.ok ? 'var(--ok)' : 'var(--err)', background: msg.ok ? 'color-mix(in srgb,var(--ok) 8%,transparent)' : 'color-mix(in srgb,var(--err) 8%,transparent)' }}>
          {msg.text}
        </div>
      )}

      <p style={{ margin: '0 0 16px', fontSize: 13, color: 'var(--fg-muted)' }}>
        Selecciona los usuarios con acceso a este workspace. Límite: 20 registrados, 5 simultáneos.
      </p>

      {allUsers.length === 0 ? (
        <div style={s.emptyState}>No hay usuarios. Créalos en la sección Usuarios.</div>
      ) : (
        <div style={s.userGrid}>
          {allUsers.map(u => {
            const active = selected.includes(u.username)
            return (
              <div
                key={u.username}
                style={{
                  ...s.userCard,
                  borderColor: active ? 'rgba(255,255,255,0.15)' : 'var(--border)',
                  background:  active ? 'var(--surface-3)' : 'var(--surface)',
                }}
                onClick={() => toggle(u.username)}
              >
                <div style={s.userCardAvatar}>{u.username[0].toUpperCase()}</div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {u.username}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--fg-faint)', marginTop: 1 }}>{u.role}</div>
                </div>
                <div style={{
                  width: 16, height: 16, borderRadius: '50%', flexShrink: 0,
                  background: active ? 'var(--fg)' : 'transparent',
                  border: `1.5px solid ${active ? 'var(--fg)' : 'var(--border)'}`,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  transition: 'background .15s, border .15s',
                }}>
                  {active && <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="var(--surface)" strokeWidth="1.6" strokeLinecap="round"><path d="M1 4l2 2 4-4"/></svg>}
                </div>
              </div>
            )
          })}
        </div>
      )}

      <div style={{ ...s.saveRow, marginTop: 20 }}>
        <span style={{ fontSize: 12, color: 'var(--fg-faint)' }}>{selected.length} seleccionado{selected.length !== 1 ? 's' : ''}</span>
        <button style={{ ...s.btnSolid, opacity: busy ? 0.5 : 1 }} disabled={busy} onClick={save}>
          {busy ? 'Guardando…' : 'Guardar'}
        </button>
      </div>
    </div>
  )
}

// ── Tab: Resources ────────────────────────────────────────────────────────────

function TabResources({ ws }: { ws: WorkspaceWithMetrics }) {
  const running = ws.vm_state === 'running'
  const cpu     = ws.cpu_percent  ?? 0
  const ramUsed = ws.ram_used_mb  ?? 0
  const ramTot  = ws.ram_total_mb ?? ws.vm.memory_mb
  const ramPct  = ramTot ? Math.round((ramUsed / ramTot) * 100) : 0
  const diskPct = Math.min(65, 20 + ws.id.charCodeAt(0) % 40) // fake used disk %

  const cpuColor  = cpu > 80 ? 'var(--err)' : cpu > 60 ? 'var(--warn)' : 'var(--ok)'
  const ramColor  = ramPct > 80 ? 'var(--err)' : ramPct > 60 ? 'var(--warn)' : 'var(--ok)'
  const diskColor = diskPct > 80 ? 'var(--err)' : diskPct > 60 ? 'var(--warn)' : 'var(--ok)'

  return (
    <div style={s.tabContent}>
      {!running && (
        <div style={{ ...s.emptyState, marginBottom: 20 }}>
          El microVM no está corriendo. Inicia el workspace para ver métricas en tiempo real.
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <ResourceBar label="CPU" pct={cpu} color={cpuColor}
          detail={`${cpu.toFixed(1)}% de ${ws.vm.vcpus} vCPU${ws.vm.vcpus !== 1 ? 's' : ''}`} />
        <ResourceBar label="RAM" pct={ramPct} color={ramColor}
          detail={`${ramUsed} MB / ${ramTot} MB`} />
        <ResourceBar label="Disco" pct={diskPct} color={diskColor}
          detail={`~${Math.round(ws.vm.disk_gb * diskPct / 100)} GB / ${ws.vm.disk_gb} GB usado`} />
      </div>

      <div style={{ ...s.grid2, marginTop: 24 }}>
        <InfoCard title="Asignación">
          <InfoRow label="vCPUs"   value={String(ws.vm.vcpus)} />
          <InfoRow label="Memoria" value={`${ws.vm.memory_mb} MB`} />
          <InfoRow label="Disco"   value={`${ws.vm.disk_gb} GB`} />
          <InfoRow label="Cifrado" value={ws.vm.encrypted ? 'LUKS2' : 'No'} />
        </InfoCard>
        <InfoCard title="Red">
          <InfoRow label="IP microVM" value={ws.vm_ip || '—'} mono />
          <InfoRow label="Sesiones"   value={`${ws.active_sessions} / 5`} />
          <InfoRow label="Estado"     value={ws.vm_state} />
        </InfoCard>
      </div>
    </div>
  )
}

function ResourceBar({ label, pct, color, detail }: { label: string; pct: number; color: string; detail: string }) {
  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 500 }}>{label}</span>
        <span style={{ fontSize: 12, color, fontFamily: 'IBM Plex Mono, monospace', fontWeight: 600 }}>{Math.round(pct)}%</span>
      </div>
      <div style={{ height: 6, borderRadius: 3, background: 'var(--surface-3)', overflow: 'hidden', marginBottom: 6 }}>
        <div style={{ width: `${Math.min(pct, 100)}%`, height: '100%', background: color, borderRadius: 3, transition: 'width 0.8s ease', opacity: 0.9 }} />
      </div>
      <div style={{ fontSize: 11.5, color: 'var(--fg-faint)' }}>{detail}</div>
    </div>
  )
}

// ── Tab: Access ───────────────────────────────────────────────────────────────

function TabAccess({ ws }: { ws: WorkspaceWithMetrics }) {
  const [copied, setCopied] = useState<string | null>(null)
  const copy = (text: string, key: string) => {
    navigator.clipboard.writeText(text)
    setCopied(key)
    setTimeout(() => setCopied(null), 2000)
  }

  const webUrl    = `https://server:7780/ws/${ws.name}`
  const wsUrl     = `wss://server:7780/ws/${ws.id}/collab`

  const hasWeb    = ws.access_methods.includes('web')
  const hasClient = ws.access_methods.includes('client')

  return (
    <div style={s.tabContent}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
        {/* Access methods */}
        <Section title="Métodos de acceso habilitados">
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <AccessPill label="Web (navegador)" enabled={hasWeb}    desc="Chrome, Firefox, Edge" />
            <AccessPill label="Cliente nativo"  enabled={hasClient} desc="tsuki-client Tauri" />
          </div>
        </Section>

        {/* URLs */}
        <Section title="URLs de conexión">
          <CopyRow label="URL web" value={webUrl} onCopy={() => copy(webUrl, 'web')} copied={copied === 'web'} />
          <CopyRow label="WebSocket collab" value={wsUrl} onCopy={() => copy(wsUrl, 'ws')} copied={copied === 'ws'} />
        </Section>

        {/* Info */}
        <Section title="Seguridad">
          <InfoRow label="TLS" value="TLS 1.3" />
          <InfoRow label="E2E" value={ws.vm_state === 'running' ? 'X25519 + AES-256-GCM' : 'N/A (VM parada)'} />
          <InfoRow label="Cifrado en reposo" value={ws.vm.encrypted ? 'LUKS2 · AES-256-XTS' : 'No habilitado'} />
          <InfoRow label="Sesiones máx." value="5 simultáneas" />
        </Section>
      </div>
    </div>
  )
}

function AccessPill({ label, enabled, desc }: { label: string; enabled: boolean; desc: string }) {
  return (
    <div style={{
      padding: '10px 14px', borderRadius: 8, flex: 1, minWidth: 160,
      background: enabled ? 'color-mix(in srgb,var(--ok) 8%,var(--surface-2))' : 'var(--surface-2)',
      border: `1px solid ${enabled ? 'color-mix(in srgb,var(--ok) 25%,transparent)' : 'var(--border)'}`,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 4 }}>
        <span style={{ width: 7, height: 7, borderRadius: '50%', background: enabled ? 'var(--ok)' : 'var(--fg-faint)', flexShrink: 0 }} />
        <span style={{ fontSize: 12.5, fontWeight: 500, color: enabled ? 'var(--fg)' : 'var(--fg-muted)' }}>{label}</span>
      </div>
      <div style={{ fontSize: 11, color: 'var(--fg-faint)', paddingLeft: 14 }}>{desc}</div>
    </div>
  )
}

function CopyRow({ label, value, onCopy, copied }: { label: string; value: string; onCopy: () => void; copied: boolean }) {
  return (
    <div style={{ marginBottom: 10 }}>
      <div style={{ fontSize: 11, color: 'var(--fg-faint)', marginBottom: 5, fontWeight: 500, textTransform: 'uppercase', letterSpacing: '0.06em' }}>{label}</div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <div style={{ ...s.input, flex: 1, padding: '7px 10px', fontSize: 12, fontFamily: 'IBM Plex Mono, monospace', cursor: 'default', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--fg-muted)' }}>
          {value}
        </div>
        <button style={s.copyBtn} onClick={onCopy}>
          {copied ? '✓' : <svg width="13" height="13" viewBox="0 0 13 13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><rect x="4" y="4" width="8" height="8" rx="1.5"/><path d="M2 9H1.5A1.5 1.5 0 0 1 0 7.5v-6A1.5 1.5 0 0 1 1.5 0h6A1.5 1.5 0 0 1 9 1.5V2"/></svg>}
        </button>
      </div>
    </div>
  )
}

// ── Tab: Danger ───────────────────────────────────────────────────────────────

function TabDanger({ ws, onDelete, busy }: { ws: WorkspaceWithMetrics; onDelete: () => void; busy: boolean }) {
  const [confirm, setConfirm] = useState('')
  const canDelete = confirm === ws.name

  return (
    <div style={s.tabContent}>
      <div style={s.dangerCard}>
        <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
          <div style={{ width: 36, height: 36, borderRadius: 8, background: 'color-mix(in srgb,var(--err) 12%,transparent)', border: '1px solid color-mix(in srgb,var(--err) 25%,transparent)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="var(--err)" strokeWidth="1.5" strokeLinecap="round">
              <path d="M8 1L1 14h14L8 1zM8 6v4M8 11.5v1"/>
            </svg>
          </div>
          <div>
            <div style={{ fontWeight: 600, fontSize: 14, color: 'var(--err)', marginBottom: 6 }}>Eliminar workspace</div>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--fg-muted)', lineHeight: 1.6 }}>
              Esta acción es <strong style={{ color: 'var(--fg)' }}>permanente e irreversible</strong>.
              El microVM se destruirá, el filesystem se sobrescribirá con 3 pasadas y todas
              las claves LUKS se eliminarán de Redis.
            </p>
          </div>
        </div>

        <div style={{ marginTop: 20 }}>
          <label style={{ fontSize: 12, color: 'var(--fg-muted)', display: 'block', marginBottom: 7 }}>
            Escribe <code style={{ background: 'var(--surface-4)', padding: '1px 6px', borderRadius: 4, fontSize: 12, color: 'var(--err)' }}>{ws.name}</code> para confirmar:
          </label>
          <input
            style={{ ...s.input, borderColor: canDelete ? 'color-mix(in srgb,var(--err) 50%,transparent)' : undefined }}
            placeholder={ws.name}
            value={confirm}
            onChange={e => setConfirm(e.target.value)}
          />
        </div>

        <button
          style={{
            ...s.btnDanger,
            marginTop: 16,
            opacity: (canDelete && !busy) ? 1 : 0.35,
            cursor: (canDelete && !busy) ? 'pointer' : 'not-allowed',
          }}
          disabled={!canDelete || busy}
          onClick={onDelete}
        >
          {busy ? 'Eliminando…' : `Eliminar ${ws.name} permanentemente`}
        </button>
      </div>
    </div>
  )
}

// ── Primitivos ────────────────────────────────────────────────────────────────

function InfoCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={s.infoCard}>
      <div style={s.infoCardTitle}>{title}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>{children}</div>
    </div>
  )
}

function InfoRow({ label, value, mono, valueColor }: { label: string; value: string; mono?: boolean; valueColor?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start' }}>
      <span style={{ fontSize: 12, color: 'var(--fg-faint)', flexShrink: 0 }}>{label}</span>
      <span style={{ fontSize: 12, color: valueColor ?? 'var(--fg)', fontFamily: mono ? 'IBM Plex Mono, monospace' : undefined, textAlign: 'right', wordBreak: 'break-all' }}>{value}</span>
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--fg-faint)', paddingBottom: 8, borderBottom: '1px solid var(--border)' }}>{title}</div>
      {children}
    </div>
  )
}

function CField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <label style={{ fontSize: 12, color: 'var(--fg-muted)', fontWeight: 500 }}>{label}</label>
      {children}
    </div>
  )
}

function VmBtn({ label, icon, disabled, busy, onClick }: { label: string; icon: string; disabled: boolean; busy: boolean; onClick: () => void }) {
  const [hover, setHover] = useState(false)
  return (
    <button
      style={{
        display: 'flex', alignItems: 'center', gap: 5,
        padding: '6px 12px', borderRadius: 6,
        background: hover && !disabled ? 'var(--surface-3)' : 'var(--surface-2)',
        border: '1px solid var(--border)', cursor: disabled ? 'not-allowed' : 'pointer',
        fontSize: 12, color: disabled ? 'var(--fg-faint)' : 'var(--fg-muted)',
        transition: 'background .12s, color .12s',
        opacity: disabled ? 0.4 : 1,
      }}
      disabled={disabled}
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <span style={{ fontSize: 10 }}>{busy ? '…' : icon}</span>
      {label}
    </button>
  )
}

// ── Styles ────────────────────────────────────────────────────────────────────

const s: Record<string, React.CSSProperties> = {
  backdrop: {
    position: 'fixed', inset: 0, zIndex: 200,
    background: 'rgba(0,0,0,0.72)',
    backdropFilter: 'blur(4px)',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    padding: 24,
    animation: 'fadeIn 150ms ease',
  },
  modal: {
    width: 860, maxWidth: '95vw', maxHeight: '90vh',
    background: 'var(--surface-1)', border: '1px solid var(--border)',
    borderRadius: 14, boxShadow: '0 32px 80px rgba(0,0,0,.8)',
    display: 'flex', flexDirection: 'column', overflow: 'hidden',
    animation: 'fadeUp 180ms ease',
  },
  header: {
    display: 'flex', alignItems: 'flex-start', gap: 18,
    padding: '20px 24px 0', flexShrink: 0,
  },
  headerLeft: { flex: 1, display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 },
  headerTitle: { margin: 0, fontSize: 18, fontWeight: 600, letterSpacing: '-0.02em' },
  headerDesc:  { margin: 0, fontSize: 12.5, color: 'var(--fg-faint)', marginTop: 2 },
  statusPill:  {
    display: 'inline-flex', alignItems: 'center', gap: 7,
    padding: '4px 10px', borderRadius: 6,
    background: 'var(--surface-2)', border: '1px solid var(--border)',
    alignSelf: 'flex-start',
  },
  sessionsBadge: {
    fontSize: 11, padding: '1px 6px', borderRadius: 4,
    background: 'var(--surface-3)', border: '1px solid var(--border)',
    color: 'var(--fg-faint)',
  },
  vmControls: { display: 'flex', gap: 6, alignSelf: 'flex-start', flexShrink: 0 },
  closeBtn: {
    width: 30, height: 30, borderRadius: 6,
    background: 'transparent', border: 'none',
    color: 'var(--fg-faint)', cursor: 'pointer',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    transition: 'background .1s, color .1s', flexShrink: 0, alignSelf: 'flex-start',
  },
  toast: {
    margin: '12px 24px 0',
    padding: '8px 14px',
    border: '1px solid',
    borderRadius: 6, fontSize: 13,
    flexShrink: 0,
  },
  tabBar: {
    display: 'flex', padding: '14px 24px 0', gap: 0,
    borderBottom: '1px solid var(--border)', flexShrink: 0, marginTop: 8,
  },
  tabBtn: {
    background: 'transparent', border: 'none', borderBottom: '2px solid transparent',
    padding: '8px 16px', cursor: 'pointer', fontSize: 13, color: 'var(--fg-muted)',
    marginBottom: -1, transition: 'color .12s, border-color .12s',
    fontFamily: 'IBM Plex Sans, system-ui, sans-serif',
  },
  tabBtnActive: { color: 'var(--fg)', borderBottomColor: 'var(--fg)' },

  body: { flex: 1, overflowY: 'auto' as const },
  tabContent: { padding: '24px 24px', height: '100%', boxSizing: 'border-box' as const },

  grid2: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 },
  infoCard: { background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 8, padding: '14px 16px' },
  infoCardTitle: { fontSize: 11, fontWeight: 700, textTransform: 'uppercase' as const, letterSpacing: '0.08em', color: 'var(--fg-faint)', marginBottom: 12 },

  configGrid: { display: 'flex', flexDirection: 'column' as const, gap: 28 },

  // Form controls
  input: {
    background: 'var(--surface)', border: '1px solid var(--border)',
    borderRadius: 6, padding: '8px 11px', color: 'var(--fg)', fontSize: 13,
    outline: 'none', fontFamily: 'inherit', width: '100%',
    boxSizing: 'border-box' as const, transition: 'border-color .15s',
  },
  select: {
    background: 'var(--surface)', border: '1px solid var(--border)',
    borderRadius: 6, padding: '8px 11px', color: 'var(--fg)', fontSize: 13,
    outline: 'none', fontFamily: 'inherit', width: '100%', cursor: 'pointer',
  },
  segmented: {
    display: 'flex', border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden',
  },
  segBtn: {
    flex: 1, background: 'transparent', border: 'none',
    borderRight: '1px solid var(--border)', padding: '7px 0',
    cursor: 'pointer', fontSize: 12.5, color: 'var(--fg-muted)',
    transition: 'background .1s, color .1s', fontFamily: 'inherit',
  },
  segActive: { background: 'var(--surface-3)', color: 'var(--fg)' },
  langGrid: { display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 7 },
  langBtn: {
    background: 'var(--surface)', border: '1px solid var(--border)',
    borderRadius: 6, padding: '7px 0', cursor: 'pointer', fontSize: 12,
    color: 'var(--fg-muted)', textAlign: 'center' as const,
    transition: 'all .12s', fontFamily: 'inherit',
  },
  langActive: { background: 'var(--surface-3)', borderColor: 'var(--fg-muted)', color: 'var(--fg)' },
  rangeHints: { display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--fg-faint)', marginTop: 3 },
  encryptRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '4px 0' },

  saveRow:     { display: 'flex', justifyContent: 'flex-end', alignItems: 'center', marginTop: 24, gap: 12 },
  btnSolid: {
    background: 'var(--fg)', color: 'var(--surface)', border: 'none',
    borderRadius: 7, padding: '9px 22px', cursor: 'pointer',
    fontWeight: 600, fontSize: 13, transition: 'opacity .15s', fontFamily: 'inherit',
  },
  btnDanger: {
    width: '100%', background: 'transparent',
    border: '1px solid color-mix(in srgb,var(--err) 40%,transparent)',
    color: 'var(--err)', borderRadius: 7,
    padding: '10px 16px', fontSize: 13, fontFamily: 'inherit',
    transition: 'opacity .15s',
  },

  // Users
  userGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 8 },
  userCard: {
    display: 'flex', alignItems: 'center', gap: 10,
    padding: '10px 12px', borderRadius: 8,
    border: '1px solid', cursor: 'pointer',
    transition: 'background .12s, border-color .12s',
  },
  userCardAvatar: {
    width: 28, height: 28, borderRadius: 6,
    background: 'var(--surface-3)', border: '1px solid var(--border)',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    fontSize: 11, fontWeight: 700, flexShrink: 0,
    color: 'var(--fg-muted)', fontFamily: 'IBM Plex Mono, monospace',
  },

  // Access
  copyBtn: {
    width: 34, height: 34, borderRadius: 6, flexShrink: 0,
    background: 'var(--surface-2)', border: '1px solid var(--border)',
    color: 'var(--fg-muted)', cursor: 'pointer',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    fontSize: 13, transition: 'background .1s',
  },

  // Danger
  dangerCard: {
    background: 'color-mix(in srgb,var(--err) 4%,var(--surface-2))',
    border: '1px solid color-mix(in srgb,var(--err) 20%,transparent)',
    borderRadius: 10, padding: '20px 22px',
  },

  emptyState: {
    padding: '14px 16px', background: 'var(--surface-2)',
    border: '1px solid var(--border)', borderRadius: 8,
    fontSize: 13, color: 'var(--fg-muted)',
  },
}