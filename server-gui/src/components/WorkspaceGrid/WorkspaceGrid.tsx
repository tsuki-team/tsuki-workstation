import React, { useEffect, useState } from 'react'
import { WorkspaceCard }   from '../WorkspaceCard/WorkspaceCard'
import { WorkspaceDetail } from '../WorkspaceDetail/WorkspaceDetail'
import { useStore }        from '../../lib/store'
import { getWorkspaces, createWorkspace, getUsers } from '../../lib/api'
import type { WorkspaceWithMetrics }    from '../../../../shared/types/workspace'
import type { ProjectLanguage, ProjectMode, AccessMethod } from '../../../../shared/types/workspace'
import type { User } from '../../../../shared/types/user'

// ── WorkspaceGrid ─────────────────────────────────────────────────────────────

export function WorkspaceGrid() {
  const { workspaces, setWorkspaces } = useStore()
  const [selected, setSelected] = useState<WorkspaceWithMetrics | null>(null)
  const [showNew,  setShowNew]  = useState(false)
  const [loading,  setLoading]  = useState(true)
  const [error,    setError]    = useState<string | null>(null)

  const refresh = async () => {
    const list = await getWorkspaces()
    setWorkspaces(list ?? [])
    if (selected) {
      const updated = list.find(w => w.id === selected.id) ?? null
      setSelected(updated as WorkspaceWithMetrics | null)
    }
  }

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      if (cancelled) return
      try {
        const list = await getWorkspaces()
        if (!cancelled) { setWorkspaces(list ?? []); setLoading(false) }
      } catch (e: unknown) {
        if (!cancelled) {
          setError((e instanceof Error ? e.message : null) ?? 'Error cargando workspaces')
          setLoading(false)
        }
      }
    }
    load()
    const id = setInterval(load, 5000)
    return () => { cancelled = true; clearInterval(id) }
  }, []) // eslint-disable-line

  return (
    <div style={s.root}>
      <div style={s.main}>
        <div style={s.header}>
          <div>
            <h2 style={s.title}>Workspaces</h2>
            {!loading && !error && (
              <p style={s.sub}>{workspaces.length} workspace{workspaces.length !== 1 ? 's' : ''}</p>
            )}
          </div>
          <button style={s.btnNew} onClick={() => setShowNew(true)}>+ Nuevo</button>
        </div>

        {loading && <p style={s.hint}>Cargando…</p>}
        {error   && <p style={{ ...s.hint, color: 'var(--err)' }}>{error}</p>}

        {!loading && (
          <div style={s.grid}>
            {(workspaces as WorkspaceWithMetrics[]).map(ws => (
              <WorkspaceCard
                key={ws.id}
                workspace={ws}
                onSelect={() => setSelected(ws)}
                onRefresh={refresh}
              />
            ))}
            <button style={s.cardAdd} onClick={() => setShowNew(true)}>
              <span style={s.addPlus}>+</span>
              <span style={s.addLabel}>Nuevo workspace</span>
            </button>
          </div>
        )}
      </div>

      {selected && (
        <WorkspaceDetail
          workspace={selected}
          onClose={() => setSelected(null)}
          onRefresh={refresh}
        />
      )}

      {showNew && (
        <NewWorkspaceModal
          onClose={() => setShowNew(false)}
          onCreate={async (payload) => {
            await createWorkspace(payload)
            const list = await getWorkspaces()
            setWorkspaces(list)
            setShowNew(false)
          }}
        />
      )}
    </div>
  )
}


// ── NewWorkspaceModal — wizard de 4 pasos ─────────────────────────────────────

interface CreatePayload {
  name:           string
  description:    string
  users:          string[]
  groups:         string[]
  access_methods: AccessMethod[]
  project: {
    mode:     ProjectMode
    board:    string
    language: ProjectLanguage
    packages: string[]
  }
  vm: {
    memory_mb: number
    vcpus:     number
    disk_gb:   number
    encrypted: boolean
  }
}

const BOARDS = ['uno', 'mega', 'nano', 'esp32', 'esp8266', 'rp2040', 'Due', 'MKR WiFi 1010']

const LANGS: { value: ProjectLanguage; label: string; icon: string; color: string; desc: string }[] = [
  { value: 'go',     label: 'Go',      icon: 'G',  color: '#00ACD7', desc: 'Concurrencia nativa' },
  { value: 'cpp',    label: 'C++',     icon: '++', color: '#00599C', desc: 'Máximo rendimiento'  },
  { value: 'ino',    label: 'Arduino', icon: '⬡',  color: '#00979D', desc: 'Ecosistema Arduino'  },
  { value: 'python', label: 'Python',  icon: 'Py', color: '#3776AB', desc: 'Scripting flexible'  },
]

const STEPS = ['Identidad', 'Proyecto', 'Recursos', 'Acceso'] as const
type Step = 0 | 1 | 2 | 3

function fmtMem(mb: number) {
  return mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GB` : `${mb} MB`
}

// Etapas visibles durante la creación del contenedor Docker
const CREATE_STAGES = [
  { label: 'Verificando imagen Docker',   pct: 0,  maxMs: 5_000  },
  { label: 'Preparando directorio',       pct: 20, maxMs: 3_000  },
  { label: 'Levantando contenedor',       pct: 35, maxMs: 50_000 },
  { label: 'Asignando puerto IDE',        pct: 85, maxMs: 4_000  },
  { label: 'Registrando workspace',       pct: 92, maxMs: 2_000  },
]

function isDockerTimeoutMsg(msg: string) {
  const l = msg.toLowerCase()
  return l.includes('tardó demasiado') || l.includes('file sharing') || l.includes('45') || l.includes('timeout')
}

function NewWorkspaceModal({
  onClose,
  onCreate,
}: {
  onClose:  () => void
  onCreate: (payload: CreatePayload) => Promise<void>
}) {
  const [step,    setStep]    = useState<Step>(0)
  const [creating, setCreating] = useState(false)
  const [err,     setErr]     = useState<string | null>(null)
  const [allUsers, setAllUsers] = useState<User[]>([])

  // Step 0 – Identidad
  const [name, setName] = useState('')
  const [desc, setDesc] = useState('')

  // Step 1 – Proyecto
  const [mode,     setMode]     = useState<ProjectMode>('single')
  const [board,    setBoard]    = useState('uno')
  const [language, setLanguage] = useState<ProjectLanguage>('go')

  // Step 2 – Recursos
  const [memoryMb, setMemoryMb] = useState(512)
  const [vcpus,    setVcpus]    = useState(2)
  const [diskGb,   setDiskGb]   = useState(5)
  const [encrypt,  setEncrypt]  = useState(false)

  // Step 3 – Acceso
  const [selectedUsers, setSelectedUsers] = useState<string[]>([])
  const [webAccess,     setWebAccess]     = useState(true)
  const [clientAccess,  setClientAccess]  = useState(true)

  // Progress
  const [stageIdx,   setStageIdx]   = useState(0)
  const [barPct,     setBarPct]     = useState(0)

  useEffect(() => {
    getUsers().then(d => setAllUsers(d ?? [])).catch(() => {})
  }, [])

  const toggleUser = (u: string) =>
    setSelectedUsers(prev => prev.includes(u) ? prev.filter(x => x !== u) : [...prev, u])

  // Anima la barra de progreso mientras se espera la respuesta del daemon
  const runProgressAnimation = () => {
    let idx = 0
    let pct = 0
    setStageIdx(0)
    setBarPct(0)

    const advance = () => {
      if (idx >= CREATE_STAGES.length - 1) return
      const stage    = CREATE_STAGES[idx]!
      const nextStage = CREATE_STAGES[idx + 1]!
      const targetPct = nextStage.pct
      const duration  = stage.maxMs
      const steps     = 40
      const interval  = duration / steps
      const increment = (targetPct - pct) / steps

      let tick = 0
      const timer = setInterval(() => {
        tick++
        pct = Math.min(pct + increment, targetPct - 0.5)
        setBarPct(Math.round(pct * 10) / 10)
        if (tick >= steps) {
          clearInterval(timer)
          idx++
          pct = targetPct
          setBarPct(targetPct)
          setStageIdx(idx)
          advance()
        }
      }, interval)
    }

    advance()
  }

  const submit = async () => {
    if (!name.trim()) { setStep(0); return }
    const accessMethods: AccessMethod[] = [
      ...(webAccess    ? ['web'    as AccessMethod] : []),
      ...(clientAccess ? ['client' as AccessMethod] : []),
    ]
    setCreating(true)
    setErr(null)
    runProgressAnimation()
    try {
      await onCreate({
        name: name.trim(), description: desc.trim(),
        users: selectedUsers, groups: [],
        access_methods: accessMethods,
        project: { mode, board, language, packages: [] },
        vm: { memory_mb: memoryMb, vcpus, disk_gb: diskGb, encrypted: encrypt },
      })
      setBarPct(100)
      setStageIdx(CREATE_STAGES.length)
    } catch (e: unknown) {
      setBarPct(0)
      setCreating(false)
      setErr((e instanceof Error ? e.message : null) ?? 'Error al crear el workspace')
    }
  }

  const langMeta  = LANGS.find(l => l.value === language) ?? LANGS[0]!
  const nameInit  = name.trim() ? name.trim()[0]!.toUpperCase() : null
  const canNext0  = name.trim().length > 0
  const totalSteps = STEPS.length

  return (
    <div style={m.overlay} onClick={creating ? undefined : onClose}>
      <div style={m.modal} onClick={e => e.stopPropagation()}>

        {/* ── Header siempre visible ─────────────────────────────────── */}
        <div style={m.header}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            {/* Avatar vivo */}
            <div style={{
              ...m.avatar,
              background: nameInit
                ? `linear-gradient(135deg, ${langMeta.color}25 0%, ${langMeta.color}08 100%)`
                : 'var(--surface-3)',
              border: nameInit ? `1.5px solid ${langMeta.color}40` : '1.5px solid var(--border)',
              boxShadow: nameInit ? `0 0 0 3px ${langMeta.color}10` : 'none',
            }}>
              {nameInit
                ? <span style={{ fontSize: 16, fontWeight: 800, color: langMeta.color, fontFamily: 'IBM Plex Mono, monospace' }}>{nameInit}</span>
                : <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="var(--fg-faint)" strokeWidth="1.5" strokeLinecap="round"><rect x="2" y="2" width="12" height="12" rx="2"/><path d="M5 8h6M8 5v6"/></svg>
              }
            </div>
            <div>
              <div style={{ fontSize: 13, fontWeight: 600, color: name.trim() ? 'var(--fg)' : 'var(--fg-faint)' }}>
                {name.trim() || 'Nuevo workspace'}
              </div>
              <div style={{ fontSize: 11, color: 'var(--fg-faint)', marginTop: 1 }}>
                {creating ? (
                  <span style={{ color: 'var(--info)' }}>
                    {stageIdx < CREATE_STAGES.length ? CREATE_STAGES[stageIdx]!.label + '…' : '✓ Listo'}
                  </span>
                ) : (
                  <>
                    {langMeta.label} · {board} · {fmtMem(memoryMb)} · {vcpus} vCPU
                  </>
                )}
              </div>
            </div>
          </div>

          {!creating && (
            <button style={m.closeBtn} onClick={onClose} title="Cerrar">
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <line x1="1" y1="1" x2="9" y2="9"/><line x1="9" y1="1" x2="1" y2="9"/>
              </svg>
            </button>
          )}
        </div>

        {/* ── Barra de progreso (creación) o indicador de pasos ─────── */}
        {creating ? (
          <div style={m.progressTrack}>
            <div style={{ ...m.progressBar, width: `${barPct}%`, background: barPct === 100 ? 'var(--ok)' : 'var(--fg)' }} />
          </div>
        ) : (
          <div style={m.stepTrack}>
            {STEPS.map((label, i) => (
              <React.Fragment key={label}>
                <button
                  style={{
                    ...m.stepDot,
                    background: i < step ? 'var(--fg)' : i === step ? 'var(--fg)' : 'var(--surface-3)',
                    border: i === step ? '2px solid var(--fg)' : i < step ? '2px solid var(--fg)' : '2px solid var(--border)',
                    cursor: i < step ? 'pointer' : 'default',
                  }}
                  onClick={() => { if (i < step) setStep(i as Step) }}
                  title={label}
                >
                  {i < step
                    ? <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="var(--surface)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><polyline points="1,4 3,6 7,2"/></svg>
                    : <span style={{ width: 6, height: 6, borderRadius: '50%', background: i === step ? 'var(--surface)' : 'var(--surface-4)', display: 'block' }} />
                  }
                </button>
                {i < totalSteps - 1 && (
                  <div style={{ flex: 1, height: 1, background: i < step ? 'var(--fg)' : 'var(--border)', transition: 'background .3s' }} />
                )}
              </React.Fragment>
            ))}
          </div>
        )}

        {/* ── Cuerpo del paso o pantalla de creación ────────────────── */}
        <div style={m.body}>
          {creating ? (
            <CreatingScreen stageIdx={stageIdx} barPct={barPct} err={err} onClose={onClose} />
          ) : (
            <>
              {/* STEP 0 — Identidad */}
              {step === 0 && (
                <div style={m.stepContent}>
                  <StepTitle n={1} title="Identidad del workspace" sub="Elige un nombre claro y descriptivo" />
                  <div style={m.nameRow}>
                    <div style={{
                      ...m.nameBadge,
                      background: nameInit ? `${langMeta.color}18` : 'var(--surface-3)',
                      color: nameInit ? langMeta.color : 'var(--fg-faint)',
                      border: nameInit ? `1px solid ${langMeta.color}30` : '1px solid var(--border)',
                    }}>
                      {nameInit ?? '#'}
                    </div>
                    <input
                      style={m.nameInput}
                      value={name}
                      autoFocus
                      placeholder="nombre-del-workspace"
                      onChange={e => setName(e.target.value.replace(/\s/g, '-').toLowerCase())}
                      onKeyDown={e => e.key === 'Enter' && canNext0 && setStep(1)}
                      spellCheck={false}
                    />
                  </div>
                  <input
                    style={m.descInput}
                    value={desc}
                    placeholder="Descripción opcional — qué hace este workspace"
                    onChange={e => setDesc(e.target.value)}
                  />
                  {err && <ErrBanner msg={err} />}
                </div>
              )}

              {/* STEP 1 — Proyecto */}
              {step === 1 && (
                <div style={m.stepContent}>
                  <StepTitle n={2} title="Lenguaje y plataforma" sub="Define el entorno de desarrollo del workspace" />

                  <div style={m.langGrid}>
                    {LANGS.map(l => {
                      const active = language === l.value
                      return (
                        <button key={l.value}
                          style={{
                            ...m.langCard,
                            borderColor:  active ? l.color + '70' : 'var(--border)',
                            background:   active ? l.color + '12' : 'var(--surface)',
                            boxShadow:    active ? `0 0 0 1px ${l.color}30, 0 4px 16px ${l.color}10` : 'none',
                            transform:    active ? 'translateY(-1px)' : 'none',
                          }}
                          onClick={() => setLanguage(l.value)}>
                          <span style={{
                            fontSize: 17, fontWeight: 900,
                            color: active ? l.color : 'var(--fg-faint)',
                            fontFamily: 'IBM Plex Mono, monospace',
                            lineHeight: 1, marginBottom: 6, transition: 'color .15s',
                          }}>
                            {l.icon}
                          </span>
                          <span style={{ fontSize: 13, fontWeight: 600, color: active ? 'var(--fg)' : 'var(--fg-muted)', transition: 'color .15s' }}>
                            {l.label}
                          </span>
                          <span style={{ fontSize: 10, color: active ? l.color : 'var(--fg-faint)', marginTop: 2, transition: 'color .15s' }}>
                            {l.desc}
                          </span>
                          {active && <div style={{ position: 'absolute', top: 8, right: 8, width: 6, height: 6, borderRadius: '50%', background: l.color }} />}
                        </button>
                      )
                    })}
                  </div>

                  <div style={m.twoCol}>
                    <WLabel label="Placa (board)">
                      <select style={m.select} value={board} onChange={e => setBoard(e.target.value)}>
                        {BOARDS.map(b => <option key={b} value={b}>{b}</option>)}
                      </select>
                    </WLabel>
                    <WLabel label="Modo de proyecto">
                      <div style={m.segmented}>
                        {(['single', 'multi'] as ProjectMode[]).map(md => (
                          <button key={md}
                            style={{ ...m.segBtn, ...(mode === md ? m.segBtnOn : {}) }}
                            onClick={() => setMode(md)}>
                            {md === 'single'
                              ? <><span style={{ fontSize: 11 }}>◎</span> Único</>
                              : <><span style={{ fontSize: 11 }}>⊞</span> Multi</>
                            }
                          </button>
                        ))}
                      </div>
                    </WLabel>
                  </div>
                </div>
              )}

              {/* STEP 2 — Recursos */}
              {step === 2 && (
                <div style={m.stepContent}>
                  <StepTitle n={3} title="Recursos del contenedor" sub="Asigna cómputo y almacenamiento a la VM" />

                  <div style={m.resGrid}>
                    {/* RAM */}
                    <div style={m.resCard}>
                      <div style={m.resCardTop}>
                        <span style={m.resIcon}>
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><rect x="1" y="4" width="14" height="8" rx="1.5"/><path d="M4 4V2M7 4V2M10 4V2M13 4V2M4 12v2M7 12v2M10 12v2M13 12v2"/></svg>
                        </span>
                        <span style={m.resLabel}>Memoria RAM</span>
                        <span style={m.resVal}>{fmtMem(memoryMb)}</span>
                      </div>
                      <input type="range" min={128} max={4096} step={128} value={memoryMb}
                        onChange={e => setMemoryMb(Number(e.target.value))}
                        style={{ width: '100%', accentColor: 'var(--fg)', marginTop: 4 }} />
                      <div style={m.rangeHints}><span>128 MB</span><span>4 GB</span></div>
                      <div style={m.ramBar}>
                        {[128, 256, 512, 1024, 2048, 4096].map(v => (
                          <button key={v}
                            style={{ ...m.ramChip, background: memoryMb === v ? 'var(--fg)' : 'var(--surface-3)', color: memoryMb === v ? 'var(--surface)' : 'var(--fg-faint)' }}
                            onClick={() => setMemoryMb(v)}>
                            {fmtMem(v)}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* CPU */}
                    <div style={m.resCard}>
                      <div style={m.resCardTop}>
                        <span style={m.resIcon}>
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><rect x="3" y="3" width="10" height="10" rx="1.5"/><path d="M6 3V1M10 3V1M6 15v-2M10 15v-2M1 6h2M1 10h2M13 6h2M13 10h2"/><rect x="5.5" y="5.5" width="5" height="5" rx="0.8" fill="currentColor" opacity="0.15"/></svg>
                        </span>
                        <span style={m.resLabel}>vCPUs</span>
                        <span style={m.resVal}>{vcpus} núcleo{vcpus !== 1 ? 's' : ''}</span>
                      </div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
                        {[1, 2, 4, 8].map(n => (
                          <button key={n}
                            style={{ flex: 1, padding: '10px 0', borderRadius: 7, border: 'none', cursor: 'pointer', fontSize: 14, fontWeight: 700, fontFamily: 'IBM Plex Mono, monospace', transition: 'all .12s', background: vcpus === n ? 'var(--fg)' : 'var(--surface-3)', color: vcpus === n ? 'var(--surface)' : 'var(--fg-muted)' }}
                            onClick={() => setVcpus(n)}>{n}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Disco */}
                    <div style={m.resCard}>
                      <div style={m.resCardTop}>
                        <span style={m.resIcon}>
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><ellipse cx="8" cy="5" rx="6" ry="2.5"/><path d="M2 5v6c0 1.38 2.69 2.5 6 2.5s6-1.12 6-2.5V5"/><path d="M2 8c0 1.38 2.69 2.5 6 2.5s6-1.12 6-2.5"/></svg>
                        </span>
                        <span style={m.resLabel}>Disco</span>
                        <span style={m.resVal}>{diskGb} GB</span>
                      </div>
                      <input type="range" min={1} max={50} step={1} value={diskGb}
                        onChange={e => setDiskGb(Number(e.target.value))}
                        style={{ width: '100%', accentColor: 'var(--fg)', marginTop: 4 }} />
                      <div style={m.rangeHints}><span>1 GB</span><span>50 GB</span></div>
                    </div>

                    {/* Cifrado */}
                    <div style={{ ...m.resCard, cursor: 'pointer', transition: 'border-color .15s, background .15s', borderColor: encrypt ? 'color-mix(in srgb, var(--ok) 35%, transparent)' : 'var(--border)', background: encrypt ? 'color-mix(in srgb, var(--ok) 5%, var(--surface))' : 'var(--surface)' }}
                      onClick={() => setEncrypt(v => !v)}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12, height: '100%' }}>
                        <span style={{ ...m.resIcon, background: encrypt ? 'color-mix(in srgb, var(--ok) 15%, transparent)' : 'var(--surface-3)', transition: 'background .15s' }}>
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke={encrypt ? 'var(--ok)' : 'currentColor'} strokeWidth="1.4" strokeLinecap="round"><rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5 7V5a3 3 0 1 1 6 0v2"/><circle cx="8" cy="10.5" r="1" fill="currentColor"/></svg>
                        </span>
                        <div style={{ flex: 1 }}>
                          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg)' }}>Cifrado LUKS2</div>
                          <div style={{ fontSize: 11, color: 'var(--fg-faint)', marginTop: 2 }}>Datos en reposo cifrados</div>
                        </div>
                        <WToggle on={encrypt} onToggle={() => setEncrypt(v => !v)} />
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* STEP 3 — Acceso y usuarios */}
              {step === 3 && (
                <div style={m.stepContent}>
                  <StepTitle n={4} title="Acceso y usuarios" sub="Define quién puede usar este workspace y desde dónde" />

                  {/* Métodos de acceso */}
                  <div style={{ marginBottom: 20 }}>
                    <div style={m.sectionLabel}>Métodos de conexión</div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      {[
                        { id: 'web', label: 'Navegador', sub: 'Chrome, Firefox, Safari', icon: '🌐', on: webAccess, toggle: () => setWebAccess(v => !v) },
                        { id: 'client', label: 'Cliente nativo', sub: 'App Tauri de escritorio', icon: '⚡', on: clientAccess, toggle: () => setClientAccess(v => !v) },
                      ].map(a => (
                        <div key={a.id}
                          style={{ ...m.accessCard, borderColor: a.on ? 'rgba(255,255,255,0.18)' : 'var(--border)', background: a.on ? 'rgba(255,255,255,0.04)' : 'var(--surface)', cursor: 'pointer', flex: 1 }}
                          onClick={a.toggle}>
                          <span style={{ fontSize: 18, flexShrink: 0 }}>{a.icon}</span>
                          <div style={{ flex: 1 }}>
                            <div style={{ fontSize: 12, fontWeight: 600, color: a.on ? 'var(--fg)' : 'var(--fg-muted)' }}>{a.label}</div>
                            <div style={{ fontSize: 11, color: 'var(--fg-faint)', marginTop: 1 }}>{a.sub}</div>
                          </div>
                          <WToggle on={a.on} onToggle={a.toggle} />
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Usuarios */}
                  {allUsers.length > 0 && (
                    <div>
                      <div style={m.sectionLabel}>
                        Usuarios
                        {selectedUsers.length > 0 && (
                          <span style={{ marginLeft: 6, fontSize: 10, background: 'var(--fg)', color: 'var(--surface)', borderRadius: 10, padding: '1px 6px', fontWeight: 700 }}>
                            {selectedUsers.length}
                          </span>
                        )}
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap' as const, gap: 6 }}>
                        {allUsers.map(u => {
                          const active = selectedUsers.includes(u.username)
                          return (
                            <button key={u.username}
                              style={{ ...m.userChip, background: active ? 'var(--surface-3)' : 'var(--surface)', borderColor: active ? 'var(--fg-muted)' : 'var(--border)', color: active ? 'var(--fg)' : 'var(--fg-muted)' }}
                              onClick={() => toggleUser(u.username)}>
                              <span style={{ width: 22, height: 22, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 700, background: active ? 'var(--fg)' : 'var(--surface-4)', color: active ? 'var(--surface)' : 'var(--fg-muted)', flexShrink: 0 }}>
                                {u.username[0]!.toUpperCase()}
                              </span>
                              <span>{u.username}</span>
                              {u.role === 'admin' && <span style={{ fontSize: 10, color: 'var(--info)', fontFamily: 'IBM Plex Mono, monospace', fontWeight: 600 }}>admin</span>}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}

                  {allUsers.length === 0 && (
                    <div style={{ padding: '16px', borderRadius: 8, border: '1px solid var(--border)', textAlign: 'center' as const, color: 'var(--fg-faint)', fontSize: 12 }}>
                      No hay usuarios disponibles — el workspace estará disponible para todos los admins
                    </div>
                  )}

                  {err && <ErrBanner msg={err} />}
                </div>
              )}
            </>
          )}
        </div>

        {/* ── Footer de navegación ───────────────────────────────────── */}
        {!creating && (
          <div style={m.footer}>
            {/* Resumen compacto */}
            <div style={m.chips}>
              {name.trim() && <WChip>{name}</WChip>}
              {step >= 1 && <WChip color={langMeta.color}>{langMeta.label} · {board}</WChip>}
              {step >= 2 && <WChip>{fmtMem(memoryMb)} · {vcpus}vCPU · {diskGb}GB{encrypt ? ' · 🔒' : ''}</WChip>}
              {step >= 3 && selectedUsers.length > 0 && <WChip>{selectedUsers.length} usuario{selectedUsers.length !== 1 ? 's' : ''}</WChip>}
            </div>

            <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
              {step > 0 && (
                <button style={m.btnBack} onClick={() => { setStep((step - 1) as Step); setErr(null) }}>
                  ← Atrás
                </button>
              )}
              {step < 3 ? (
                <button
                  style={{ ...m.btnPrimary, opacity: (step === 0 && !canNext0) ? 0.4 : 1 }}
                  disabled={step === 0 && !canNext0}
                  onClick={() => { setErr(null); setStep((step + 1) as Step) }}>
                  Siguiente →
                </button>
              ) : (
                <button
                  style={{ ...m.btnPrimary, minWidth: 130 }}
                  onClick={submit}>
                  Crear workspace
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// ── Pantalla de creación con progreso ─────────────────────────────────────────

function CreatingScreen({ stageIdx, barPct, err, onClose }: {
  stageIdx: number
  barPct:   number
  err:      string | null
  onClose:  () => void
}) {
  const done = barPct === 100
  const isDockerTimeout = err ? isDockerTimeoutMsg(err) : false

  return (
    <div style={{ padding: '24px 24px 8px', display: 'flex', flexDirection: 'column' as const, gap: 20 }}>
      {/* Etapas */}
      <div style={{ display: 'flex', flexDirection: 'column' as const, gap: 8 }}>
        {CREATE_STAGES.map((stage, i) => {
          const isDone    = i < stageIdx || done
          const isActive  = i === stageIdx && !done && !err
          const isPending = i > stageIdx && !done && !err

          return (
            <div key={stage.label} style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              {/* Icono de estado */}
              <div style={{
                width: 22, height: 22, borderRadius: '50%', flexShrink: 0,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                background: isDone ? 'var(--ok)' : isActive ? 'var(--fg)' : 'var(--surface-3)',
                border: isActive ? '2px solid var(--fg)' : isDone ? '2px solid var(--ok)' : '2px solid var(--border)',
                transition: 'all .3s',
              }}>
                {isDone
                  ? <svg width="9" height="9" viewBox="0 0 9 9" fill="none" stroke="white" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><polyline points="1,4.5 3.5,7 8,2"/></svg>
                  : isActive
                    ? <SpinDot />
                    : <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--surface-4)', display: 'block' }} />
                }
              </div>
              <span style={{
                fontSize: 13, fontWeight: isActive ? 600 : 400,
                color: isDone ? 'var(--fg-muted)' : isActive ? 'var(--fg)' : isPending ? 'var(--fg-faint)' : 'var(--fg-faint)',
                transition: 'color .3s',
              }}>
                {stage.label}
              </span>
              {isActive && (
                <span style={{ fontSize: 11, color: 'var(--fg-faint)', marginLeft: 'auto', fontFamily: 'IBM Plex Mono, monospace' }}>
                  {Math.round(barPct)}%
                </span>
              )}
            </div>
          )
        })}

        {/* Paso final: listo */}
        {done && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 4 }}>
            <div style={{ width: 22, height: 22, borderRadius: '50%', background: 'var(--ok)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <svg width="9" height="9" viewBox="0 0 9 9" fill="none" stroke="white" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><polyline points="1,4.5 3.5,7 8,2"/></svg>
            </div>
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--ok)' }}>Workspace creado y listo</span>
          </div>
        )}
      </div>

      {/* Error */}
      {err && (
        <div style={{ borderRadius: 9, border: '1px solid color-mix(in srgb, var(--err) 30%, transparent)', background: 'color-mix(in srgb, var(--err) 7%, transparent)', padding: '12px 14px', display: 'flex', flexDirection: 'column' as const, gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
            <span style={{ fontSize: 14, flexShrink: 0 }}>✖</span>
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--err)', marginBottom: 4 }}>Error al crear el workspace</div>
              <div style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.5, fontFamily: 'IBM Plex Mono, monospace', wordBreak: 'break-word' as const }}>{err}</div>
            </div>
          </div>

          {isDockerTimeout && (
            <div style={{ borderTop: '1px solid color-mix(in srgb, var(--err) 20%, transparent)', paddingTop: 10, display: 'flex', flexDirection: 'column' as const, gap: 5 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--fg-muted)', textTransform: 'uppercase' as const, letterSpacing: '0.06em' }}>Pasos para solucionarlo en Windows</div>
              {[
                'Abre Docker Desktop',
                'Ve a Settings → Resources → File Sharing',
                'Añade la carpeta de workspaces (normalmente C:\\tsuki\\workspaces)',
                'Aplica los cambios y vuelve a intentarlo',
              ].map((step, i) => (
                <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                  <span style={{ fontSize: 10, width: 16, height: 16, borderRadius: '50%', background: 'color-mix(in srgb, var(--err) 20%, transparent)', color: 'var(--err)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, flexShrink: 0, marginTop: 1 }}>{i + 1}</span>
                  <span style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.5 }}>{step}</span>
                </div>
              ))}
            </div>
          )}

          <button
            style={{ alignSelf: 'flex-start' as const, padding: '6px 12px', borderRadius: 6, border: '1px solid color-mix(in srgb, var(--err) 30%, transparent)', background: 'transparent', color: 'var(--err)', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', marginTop: 2 }}
            onClick={onClose}>
            Cerrar
          </button>
        </div>
      )}
    </div>
  )
}

// ── Spinner CSS puro ──────────────────────────────────────────────────────────

function SpinDot() {
  return (
    <span style={{
      width: 8, height: 8, borderRadius: '50%',
      border: '1.5px solid var(--surface)',
      borderTopColor: 'transparent',
      display: 'block',
      animation: 'tsuki-spin 0.6s linear infinite',
    }}>
      <style>{`@keyframes tsuki-spin { to { transform: rotate(360deg); } }`}</style>
    </span>
  )
}

// ── Primitivos del modal ──────────────────────────────────────────────────────

function StepTitle({ n, title, sub }: { n: number; title: string; sub: string }) {
  return (
    <div style={{ marginBottom: 20 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--fg-faint)', fontFamily: 'IBM Plex Mono, monospace', letterSpacing: '0.08em' }}>
          PASO {n} DE 4
        </span>
      </div>
      <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--fg)', letterSpacing: '-0.02em' }}>{title}</div>
      <div style={{ fontSize: 12, color: 'var(--fg-muted)', marginTop: 3 }}>{sub}</div>
    </div>
  )
}

function WLabel({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column' as const, gap: 7 }}>
      <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--fg-faint)', textTransform: 'uppercase' as const, letterSpacing: '0.06em' }}>{label}</label>
      {children}
    </div>
  )
}

function WToggle({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return (
    <button role="switch" aria-checked={on} onClick={e => { e.stopPropagation(); onToggle() }}
      style={{ width: 32, height: 18, borderRadius: 100, border: 'none', cursor: 'pointer', padding: 0, flexShrink: 0, background: on ? 'var(--fg)' : 'var(--surface-4)', position: 'relative', transition: 'background .15s' }}>
      <span style={{ position: 'absolute', top: 2, left: on ? 16 : 2, width: 14, height: 14, borderRadius: '50%', background: on ? 'var(--surface)' : 'var(--fg-faint)', transition: 'left .15s' }} />
    </button>
  )
}

function WChip({ children, color }: { children: React.ReactNode; color?: string }) {
  return (
    <span style={{
      fontSize: 11, padding: '3px 8px', borderRadius: 4,
      background: color ? color + '12' : 'var(--surface-3)',
      border: `1px solid ${color ? color + '30' : 'var(--border)'}`,
      color: color ?? 'var(--fg-muted)',
      fontFamily: 'IBM Plex Mono, monospace',
    }}>
      {children}
    </span>
  )
}

function ErrBanner({ msg }: { msg: string }) {
  return (
    <div style={{ marginTop: 12, padding: '10px 12px', borderRadius: 7, background: 'color-mix(in srgb, var(--err) 8%, transparent)', border: '1px solid color-mix(in srgb, var(--err) 25%, transparent)', fontSize: 12, color: 'var(--err)', lineHeight: 1.5 }}>
      {msg}
    </div>
  )
}

// ── Estilos del modal ─────────────────────────────────────────────────────────

const m: Record<string, React.CSSProperties> = {
  overlay:   { position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100, padding: 16, backdropFilter: 'blur(2px)' },
  modal:     { background: 'var(--surface-1)', border: '1px solid var(--border)', borderRadius: 16, width: 'min(540px, 100%)', display: 'flex', flexDirection: 'column', boxShadow: '0 0 0 1px rgba(255,255,255,0.04), 0 40px 100px rgba(0,0,0,.8)', maxHeight: '90vh', overflow: 'hidden' },

  header:    { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 18px', borderBottom: '1px solid var(--border)', flexShrink: 0, background: 'var(--surface-2)' },
  avatar:    { width: 36, height: 36, borderRadius: 9, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, transition: 'all .2s' },
  closeBtn:  { background: 'transparent', border: 'none', color: 'var(--fg-faint)', cursor: 'pointer', padding: 6, borderRadius: 5, display: 'flex', alignItems: 'center', justifyContent: 'center' },

  stepTrack: { display: 'flex', alignItems: 'center', padding: '12px 20px', borderBottom: '1px solid var(--border)', gap: 4, flexShrink: 0, background: 'var(--surface-2)' },
  stepDot:   { width: 20, height: 20, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, transition: 'all .25s', padding: 0 },

  progressTrack: { height: 3, background: 'var(--surface-3)', flexShrink: 0, position: 'relative' },
  progressBar:   { position: 'absolute', left: 0, top: 0, bottom: 0, transition: 'width .4s ease, background .3s', borderRadius: 2 },

  body:      { flex: 1, overflowY: 'auto', minHeight: 0 },
  stepContent: { padding: '22px 22px 0' },

  // Step 0
  nameRow:   { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 },
  nameBadge: { width: 38, height: 38, borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, fontSize: 16, fontWeight: 800, fontFamily: 'IBM Plex Mono, monospace', transition: 'all .2s' },
  nameInput: { flex: 1, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '10px 13px', fontSize: 15, fontWeight: 600, color: 'var(--fg)', outline: 'none', fontFamily: 'IBM Plex Mono, monospace', letterSpacing: '-0.01em' },
  descInput: { width: '100%', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '9px 13px', fontSize: 12, color: 'var(--fg-muted)', outline: 'none', fontFamily: 'inherit', boxSizing: 'border-box' },

  // Step 1
  langGrid:  { display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 8, marginBottom: 16 },
  langCard:  { position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 0, padding: '14px 6px', borderRadius: 10, border: '1px solid var(--border)', cursor: 'pointer', transition: 'all .15s', background: 'var(--surface)', fontFamily: 'inherit' },
  twoCol:    { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, paddingBottom: 4 },
  select:    { background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 7, padding: '9px 11px', color: 'var(--fg)', fontSize: 12, outline: 'none', fontFamily: 'inherit', width: '100%', cursor: 'pointer' },
  segmented: { display: 'flex', border: '1px solid var(--border)', borderRadius: 7, overflow: 'hidden' },
  segBtn:    { flex: 1, background: 'transparent', border: 'none', borderRight: '1px solid var(--border)', padding: '8px 10px', cursor: 'pointer', fontSize: 12, color: 'var(--fg-muted)', fontFamily: 'inherit', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5, transition: 'all .12s' },
  segBtnOn:  { background: 'var(--surface-3)', color: 'var(--fg)' },

  // Step 2
  resGrid:      { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 4 },
  resCard:      { background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 10, padding: '13px 14px' },
  resCardTop:   { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 },
  resIcon:      { width: 28, height: 28, borderRadius: 6, background: 'var(--surface-3)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, color: 'var(--fg-muted)', transition: 'background .15s' },
  resLabel:     { fontSize: 12, fontWeight: 500, color: 'var(--fg-muted)', flex: 1 },
  resVal:       { fontSize: 12, fontWeight: 700, color: 'var(--fg)', fontFamily: 'IBM Plex Mono, monospace' },
  rangeHints:   { display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--fg-faint)', marginTop: 3 },
  ramBar:       { display: 'flex', gap: 4, marginTop: 8 },
  ramChip:      { flex: 1, padding: '5px 0', borderRadius: 5, border: 'none', cursor: 'pointer', fontSize: 10, fontWeight: 600, fontFamily: 'IBM Plex Mono, monospace', transition: 'all .12s' },

  // Step 3
  sectionLabel: { fontSize: 11, fontWeight: 700, color: 'var(--fg-faint)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 } as React.CSSProperties,
  accessCard:   { display: 'flex', alignItems: 'center', gap: 12, padding: '12px 14px', borderRadius: 10, border: '1px solid var(--border)', transition: 'all .15s' },
  userChip:     { display: 'flex', alignItems: 'center', gap: 7, padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border)', cursor: 'pointer', fontSize: 12, transition: 'all .12s', fontFamily: 'inherit' },

  footer:    { borderTop: '1px solid var(--border)', padding: '12px 18px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexShrink: 0, background: 'var(--surface-2)', flexWrap: 'wrap' },
  chips:     { display: 'flex', flexWrap: 'wrap' as const, gap: 5, flex: 1, minWidth: 0 },
  btnBack:   { background: 'transparent', border: '1px solid var(--border)', borderRadius: 7, padding: '8px 14px', cursor: 'pointer', fontSize: 13, color: 'var(--fg-muted)', fontFamily: 'inherit', fontWeight: 500 },
  btnPrimary:{ background: 'var(--fg)', color: 'var(--surface)', border: 'none', borderRadius: 7, padding: '8px 16px', cursor: 'pointer', fontWeight: 700, fontSize: 13, fontFamily: 'inherit', transition: 'opacity .15s' },
}

// ── Estilos de WorkspaceGrid (sin cambios) ────────────────────────────────────

const s: Record<string, React.CSSProperties> = {
  root:    { display: 'flex', height: '100%', overflow: 'hidden' },
  main:    { flex: 1, overflowY: 'auto', padding: 'clamp(16px,3vw,32px) clamp(16px,4vw,40px)' },
  header:  { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 24 },
  title:   { margin: 0, fontSize: 18, fontWeight: 600 },
  sub:     { margin: '3px 0 0', fontSize: 12, color: 'var(--fg-faint)' },
  hint:    { color: 'var(--fg-muted)', fontSize: 13 },
  grid:    { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(228px, 1fr))', gap: 12 },
  cardAdd: { display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, height: 160, borderRadius: 10, border: '1px dashed var(--border)', background: 'transparent', color: 'var(--fg-faint)', cursor: 'pointer', transition: 'border-color .15s, color .15s', width: '100%' },
  addPlus: { fontSize: 22, lineHeight: 1 },
  addLabel:{ fontSize: 12 },
  btnNew:  { background: 'var(--fg)', color: 'var(--surface)', border: 'none', borderRadius: 6, padding: '7px 14px', cursor: 'pointer', fontWeight: 600, fontSize: 13, flexShrink: 0 },
}