import React, { useEffect, useRef, useState, useCallback } from 'react'
import { getConfig, updateConfig } from '../../lib/api'
import { getDaemonLogPath, readDaemonLogTail, isTauri, openInBrowser } from '../../lib/tauri'
import { useStore, type Theme } from '../../lib/store'

// ─────────────────────────────────────────────────────────────────────────────
//  Types
// ─────────────────────────────────────────────────────────────────────────────

type Tab = 'general' | 'network' | 'devtools' | 'appearance'

// ─────────────────────────────────────────────────────────────────────────────
//  UI Persistence helpers
//  Preferences (log filters, last tab…) are stored in localStorage under a
//  single JSON key. The user can disable persistence from DevTools.
// ─────────────────────────────────────────────────────────────────────────────

const PREFS_KEY    = 'tsuki_ui_prefs'
const PERSIST_FLAG = 'tsuki_persist_enabled'

function isPersistEnabled(): boolean {
  const v = localStorage.getItem(PERSIST_FLAG)
  return v === null || v === 'true'   // on by default
}

function setPersistEnabled(on: boolean) {
  localStorage.setItem(PERSIST_FLAG, String(on))
  if (!on) localStorage.removeItem(PREFS_KEY)
}

function loadPref<T>(key: string, def: T): T {
  if (!isPersistEnabled()) return def
  try {
    const all = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}')
    return (all[key] as T) ?? def
  } catch { return def }
}

function savePref(key: string, value: unknown) {
  if (!isPersistEnabled()) return
  try {
    const all = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}')
    all[key] = value
    localStorage.setItem(PREFS_KEY, JSON.stringify(all))
  } catch {}
}

interface ServerConfig {
  port?:               number
  https?:              boolean
  ssl_cert?:           string
  ssl_key?:            string
  redis_addr?:         string
  redis_password?:     string
  firecracker_bin?:    string
  workspace_base_dir?: string
  suspension_timeout?: number
  cors_origins?:       string[]
  vm_backend?:         string
  web_admin_enabled?:  boolean
  web_admin_port?:     number
}

// Log categories — which subsystems of the daemon produce log entries.
// These are UI-only (daemon always logs everything); toggling them just filters
// the viewer client-side so the admin can focus on what matters.
const LOG_CATEGORIES = [
  { key: 'boot',       label: 'Boot',        desc: 'Startup & shutdown sequence' },
  { key: 'auth',       label: 'Auth',         desc: 'Login, logout, token refresh' },
  { key: 'workspace',  label: 'Workspaces',   desc: 'VM create, start, stop, suspend' },
  { key: 'api',        label: 'HTTP API',     desc: 'Incoming requests and responses' },
  { key: 'license',    label: 'License',      desc: 'License validation & activation' },
  { key: 'redis',      label: 'Redis',        desc: 'Store connectivity events' },
  { key: 'proxy',      label: 'Proxy',        desc: 'Port proxy & WebSocket traffic' },
  { key: 'error',      label: 'Errors',       desc: 'All error-level entries (always on)', locked: true },
] as const

type CatKey = typeof LOG_CATEGORIES[number]['key']

type LevelFilter  = 'all' | 'error' | 'warn' | 'info'
type LineCount    = 100 | 300 | 500 | 1000

// ─────────────────────────────────────────────────────────────────────────────
//  Log parsing
// ─────────────────────────────────────────────────────────────────────────────

interface ParsedLine {
  raw:   string
  ts:    string    // timestamp portion if any
  cat:   string    // [CATEGORY] token
  level: 'error' | 'warn' | 'info' | 'log'
  msg:   string
}

function parseLine(raw: string): ParsedLine {
  // Go log output: "2006/01/02 15:04:05 [CATEGORY] message"
  const withTs = raw.match(/^(\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2})\s+\[([^\]]+)\]\s+(.*)$/)
  if (withTs) {
    const cat = withTs[2]!.toUpperCase()
    const msg = withTs[3]!
    return { raw, ts: withTs[1]!, cat, level: levelFromCat(cat, msg), msg }
  }
  // No timestamp: "[CATEGORY] message"
  const noTs = raw.match(/^\[([^\]]+)\]\s+(.*)$/)
  if (noTs) {
    const cat = noTs[1]!.toUpperCase()
    const msg = noTs[2]!
    return { raw, ts: '', cat, level: levelFromCat(cat, msg), msg }
  }
  return { raw, ts: '', cat: '', level: 'log', msg: raw }
}

function levelFromCat(cat: string, msg: string): ParsedLine['level'] {
  if (cat === 'ERROR' || cat.startsWith('ERROR') || msg.toLowerCase().startsWith('error')) return 'error'
  if (cat === 'WARN'  || cat.startsWith('WARN')  || msg.toLowerCase().startsWith('warn'))  return 'warn'
  if (cat === 'SHUTDOWN') return 'warn'
  if (cat === 'BOOT' || cat === 'INFO') return 'info'
  return 'log'
}

function catMatchesFilter(line: ParsedLine, enabled: Record<CatKey, boolean>): boolean {
  const cat = line.cat.toLowerCase()
  // always show errors
  if (line.level === 'error') return true
  if (cat.includes('boot') || cat.includes('shutdown')) return enabled.boot
  if (cat.includes('auth') || cat.includes('login') || cat.includes('token')) return enabled.auth
  if (cat.includes('workspace') || cat.includes('vm') || cat.includes('firecracker') || cat.includes('docker')) return enabled.workspace
  if (cat.includes('api') || cat.includes('http') || cat.includes('request')) return enabled.api
  if (cat.includes('licens')) return enabled.license
  if (cat.includes('redis') || cat.includes('store')) return enabled.redis
  if (cat.includes('proxy') || cat.includes('ws') || cat.includes('websocket')) return enabled.proxy
  return true // unknown cats pass through
}

// ─────────────────────────────────────────────────────────────────────────────
//  Primitive helpers
// ─────────────────────────────────────────────────────────────────────────────

function Field({ label, hint, children }: {
  label: string; hint?: string; children: React.ReactNode
}) {
  return (
    <div style={s.field}>
      <div style={s.fieldLeft}>
        <div style={s.fieldLabel}>{label}</div>
        {hint && <div style={s.fieldHint}>{hint}</div>}
      </div>
      <div style={s.fieldCtrl}>{children}</div>
    </div>
  )
}

function GroupLabel({ children }: { children: React.ReactNode }) {
  return <div style={s.groupLabel}>{children}</div>
}

function Btn({
  children, onClick, disabled, variant = 'ghost', size = 'md'
}: {
  children: React.ReactNode
  onClick?: () => void
  disabled?: boolean
  variant?: 'ghost' | 'solid' | 'danger'
  size?: 'sm' | 'md'
}) {
  const [hover, setHover] = useState(false)
  const base: React.CSSProperties = {
    display: 'inline-flex', alignItems: 'center', gap: 5,
    border: 'none', borderRadius: 5, cursor: disabled ? 'default' : 'pointer',
    fontFamily: 'inherit', fontWeight: 500, transition: 'background .12s, color .12s, opacity .12s',
    opacity: disabled ? 0.4 : 1,
    fontSize: size === 'sm' ? 11 : 13,
    padding: size === 'sm' ? '3px 8px' : '6px 14px',
  }
  const varStyle: React.CSSProperties =
    variant === 'solid'
      ? { background: hover ? 'rgba(237,237,237,0.85)' : 'var(--fg, #ededed)', color: 'var(--surface, #0a0a0a)' }
      : variant === 'danger'
      ? { background: hover ? 'color-mix(in srgb, #ef4444 12%, transparent)' : 'transparent', color: '#ef4444',
          outline: '1px solid color-mix(in srgb, #ef4444 30%, transparent)', outlineOffset: -1 }
      : { background: hover ? 'var(--hover, rgba(255,255,255,0.04))' : 'transparent',
          color: 'var(--fg-muted, #8c8c8c)', outline: '1px solid var(--border, #242424)', outlineOffset: -1 }
  return (
    <button
      style={{ ...base, ...varStyle }}
      onClick={disabled ? undefined : onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      disabled={disabled}
    >
      {children}
    </button>
  )
}

function TextInput({ value, onChange, placeholder, mono, disabled, type = 'text' }: {
  value: string; onChange: (v: string) => void
  placeholder?: string; mono?: boolean; disabled?: boolean; type?: string
}) {
  const [focus, setFocus] = useState(false)
  return (
    <input
      type={type}
      value={value}
      onChange={e => onChange(e.target.value)}
      placeholder={placeholder}
      disabled={disabled}
      onFocus={() => setFocus(true)}
      onBlur={() => setFocus(false)}
      style={{
        width: '100%', boxSizing: 'border-box',
        background: 'var(--surface, #0a0a0a)',
        border: `1px solid ${focus ? 'var(--fg-muted, #8c8c8c)' : 'var(--border, #242424)'}`,
        borderRadius: 5, padding: '6px 10px', color: 'var(--fg, #ededed)',
        fontSize: 13, outline: 'none', fontFamily: mono ? 'IBM Plex Mono, monospace' : 'inherit',
        opacity: disabled ? 0.5 : 1, transition: 'border-color .12s',
      }}
    />
  )
}

function Toggle({ on, onToggle, disabled }: { on: boolean; onToggle: () => void; disabled?: boolean }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      onClick={disabled ? undefined : onToggle}
      style={{
        width: 32, height: 18, borderRadius: 9, border: 'none', cursor: disabled ? 'default' : 'pointer',
        background: on ? 'var(--fg, #ededed)' : 'var(--surface-4, #282828)',
        position: 'relative', flexShrink: 0, transition: 'background .15s', opacity: disabled ? 0.4 : 1,
        padding: 0,
      }}
    >
      <span style={{
        position: 'absolute', top: 2, left: on ? 14 : 2,
        width: 14, height: 14, borderRadius: '50%',
        background: on ? 'var(--surface, #0a0a0a)' : 'var(--fg-faint, #484848)',
        transition: 'left .15s, background .15s',
      }} />
    </button>
  )
}

function SelectInput({ value, onChange, children, disabled }: {
  value: string; onChange: (v: string) => void
  children: React.ReactNode; disabled?: boolean
}) {
  return (
    <select
      value={value}
      onChange={e => onChange(e.target.value)}
      disabled={disabled}
      style={{
        width: '100%', background: 'var(--surface, #0a0a0a)',
        border: '1px solid var(--border, #242424)', borderRadius: 5,
        padding: '6px 10px', color: 'var(--fg, #ededed)',
        fontSize: 13, outline: 'none', cursor: 'pointer', fontFamily: 'inherit',
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {children}
    </select>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
//  Spin animation via CSS injection
// ─────────────────────────────────────────────────────────────────────────────

const STYLE_ID = 'tsuki-settings-spin'
function ensureSpinStyle() {
  if (document.getElementById(STYLE_ID)) return
  const el = document.createElement('style')
  el.id = STYLE_ID
  el.textContent = `
    @keyframes tsukiSpin { to { transform: rotate(360deg); } }
    .tsuki-spin { animation: tsukiSpin 1s linear infinite; }
    @keyframes tsukiFadeUp { from { opacity:0; transform:translateY(4px); } to { opacity:1; transform:translateY(0); } }
    .tsuki-fade { animation: tsukiFadeUp 180ms ease both; }
  `
  document.head.appendChild(el)
}

// ─────────────────────────────────────────────────────────────────────────────
//  SVG Icons (inline, no external dep)
// ─────────────────────────────────────────────────────────────────────────────

const IcoSettings = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="8" cy="8" r="2.2"/>
    <path d="M8 1v1.7M8 12.3V14M1 8h1.7M12.3 8H14M2.9 2.9l1.2 1.2M11.9 11.9l1.2 1.2M2.9 13.1l1.2-1.2M11.9 4.1l1.2-1.2"/>
  </svg>
)

const IcoNetwork = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <rect x="1" y="10" width="4" height="4" rx="1"/>
    <rect x="6" y="10" width="4" height="4" rx="1"/>
    <rect x="11" y="10" width="4" height="4" rx="1"/>
    <rect x="6" y="2"  width="4" height="4" rx="1"/>
    <path d="M8 6v2.5M3 10V8.5h10V10M8 8.5V10"/>
  </svg>
)

const IcoLogs = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 4h10M3 7h10M3 10h6"/>
    <circle cx="12.5" cy="12.5" r="2.5"/>
    <path d="M14.5 14.5l1 1"/>
  </svg>
)

const IcoRefresh = ({ spinning }: { spinning?: boolean }) => (
  <svg className={spinning ? 'tsuki-spin' : ''} width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'block' }}>
    <path d="M1 8a7 7 0 1 0 7-7 7 7 0 0 0-4.95 2.05L1 5"/>
    <path d="M1 1v4h4"/>
  </svg>
)

const IcoTrash = () => (
  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 4h12M6 4V2h4v2M5 4l.5 10h5L11 4"/>
  </svg>
)

const IcoExternal = () => (
  <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M7 3H3a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V9"/>
    <path d="M10 2h4v4M14 2l-6 6"/>
  </svg>
)

const IcoCopy = () => (
  <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <rect x="5" y="5" width="9" height="9" rx="1"/>
    <path d="M11 5V3a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h2"/>
  </svg>
)

const IcoCheck = () => (
  <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2.5 8l4 4 7-7"/>
  </svg>
)

const IcoSearch = () => (
  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="6.5" cy="6.5" r="5"/>
    <path d="M10.5 10.5l3.5 3.5"/>
  </svg>
)

const IcoFilter = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 4h12M5 8h6M7.5 12h1"/>
  </svg>
)

const IcoPlay = () => (
  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="8" cy="8" r="7"/>
    <path d="M6.5 5.5l5 2.5-5 2.5V5.5z" fill="currentColor" stroke="none"/>
  </svg>
)

const IcoPause = () => (
  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="8" cy="8" r="7"/>
    <path d="M6 5v6M10 5v6"/>
  </svg>
)

// ─────────────────────────────────────────────────────────────────────────────
//  GeneralTab
// ─────────────────────────────────────────────────────────────────────────────

function GeneralTab() {
  const [cfg,     setCfg    ] = useState<ServerConfig>({})
  const [loading, setLoading] = useState(true)
  const [saving,  setSaving ] = useState(false)
  const [saved,   setSaved  ] = useState(false)
  const [error,   setError  ] = useState<string | null>(null)

  useEffect(() => {
    setLoading(true)
    getConfig()
      .then(c => setCfg(c as ServerConfig))
      .catch(e => setError(e.message))
      .finally(() => setLoading(false))
  }, [])

  const save = async () => {
    setSaving(true); setError(null)
    try {
      await updateConfig(cfg as Record<string, unknown>)
      setSaved(true); setTimeout(() => setSaved(false), 2500)
    } catch (e: any) {
      setError(e.message)
    } finally { setSaving(false) }
  }

  const set = (k: keyof ServerConfig, v: unknown) => setCfg(c => ({ ...c, [k]: v }))

  if (loading) return <div style={s.placeholder}>Cargando configuración…</div>

  return (
    <div style={s.tabContent}>
      <div style={s.tabHeader}>
        <h2 style={s.tabTitle}>General</h2>
        <p style={s.tabSub}>Parámetros de arranque del daemon. Requieren reinicio para aplicarse.</p>
      </div>

      <GroupLabel>Servidor</GroupLabel>
      <Field label="Puerto" hint="Puerto TCP donde escucha la API REST (por defecto 7780)">
        <TextInput
          value={String(cfg.port ?? 7780)}
          onChange={v => set('port', parseInt(v) || 7780)}
          placeholder="7780"
          mono
        />
      </Field>
      <Field label="Backend de VM" hint="Motor de virtualización para los workspaces">
        <SelectInput value={cfg.vm_backend ?? 'docker'} onChange={v => set('vm_backend', v)}>
          <option value="docker">Docker</option>
          <option value="firecracker">Firecracker (Linux)</option>
          <option value="wsl">WSL2 (Windows)</option>
        </SelectInput>
      </Field>
      <Field label="Directorio base de workspaces" hint="Ruta raíz donde se almacenan los datos de cada workspace">
        <TextInput
          value={cfg.workspace_base_dir ?? ''}
          onChange={v => set('workspace_base_dir', v)}
          placeholder="/var/tsuki/workspaces"
          mono
        />
      </Field>
      <Field label="Tiempo de suspensión" hint="Segundos de inactividad antes de suspender un workspace (0 = nunca)">
        <TextInput
          value={String(cfg.suspension_timeout ?? 300)}
          onChange={v => set('suspension_timeout', parseInt(v) || 0)}
          placeholder="300"
          mono
        />
      </Field>

      <GroupLabel>Redis</GroupLabel>
      <Field label="Dirección" hint="host:puerto del servidor Redis">
        <TextInput
          value={cfg.redis_addr ?? ''}
          onChange={v => set('redis_addr', v)}
          placeholder="localhost:6379"
          mono
        />
      </Field>
      <Field label="Contraseña" hint="Dejar vacío si Redis no requiere auth">
        <TextInput
          type="password"
          value={cfg.redis_password ?? ''}
          onChange={v => set('redis_password', v)}
          placeholder="(sin contraseña)"
        />
      </Field>

      <GroupLabel>Panel web de administración</GroupLabel>
      <Field label="Habilitar panel web" hint={`Accesible en http://localhost:${cfg.port ?? 7780}/admin — no requiere la app de escritorio`}>
        <Toggle
          on={cfg.web_admin_enabled ?? false}
          onToggle={() => set('web_admin_enabled', !(cfg.web_admin_enabled ?? false))}
        />
      </Field>

      <GroupLabel>Firecracker</GroupLabel>
      <Field label="Ruta del binario" hint="Solo necesario si vm_backend = firecracker">
        <TextInput
          value={cfg.firecracker_bin ?? ''}
          onChange={v => set('firecracker_bin', v)}
          placeholder="/usr/bin/firecracker"
          mono
        />
      </Field>

      {error && (
        <div style={{ ...s.banner, borderColor: 'color-mix(in srgb, #ef4444 30%, transparent)', background: 'color-mix(in srgb, #ef4444 8%, transparent)' }}>
          <span style={{ color: '#ef4444', fontSize: 12 }}>✕ {error}</span>
        </div>
      )}

      <div style={{ display: 'flex', gap: 10, marginTop: 8, alignItems: 'center' }}>
        <Btn variant="solid" onClick={save} disabled={saving}>
          {saving ? 'Guardando…' : 'Guardar cambios'}
        </Btn>
        {saved && (
          <span style={{ fontSize: 12, color: 'var(--ok, #22c55e)', display: 'flex', alignItems: 'center', gap: 4 }}>
            <IcoCheck /> Guardado
          </span>
        )}
        <span style={{ fontSize: 11, color: 'var(--fg-faint, #484848)', marginLeft: 4 }}>
          Los cambios se aplican tras reiniciar el daemon.
        </span>
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
//  NetworkTab
// ─────────────────────────────────────────────────────────────────────────────

function NetworkTab() {
  const [cfg,     setCfg   ] = useState<ServerConfig>({})
  const [loading, setLoading] = useState(true)
  const [saving,  setSaving ] = useState(false)
  const [saved,   setSaved  ] = useState(false)
  const [error,   setError  ] = useState<string | null>(null)
  const [corsNew, setCorsNew] = useState('')

  useEffect(() => {
    setLoading(true)
    getConfig()
      .then(c => setCfg(c as ServerConfig))
      .catch(e => setError(e.message))
      .finally(() => setLoading(false))
  }, [])

  const set = (k: keyof ServerConfig, v: unknown) => setCfg(c => ({ ...c, [k]: v }))

  const addCors = () => {
    const url = corsNew.trim()
    if (!url) return
    const current = cfg.cors_origins ?? []
    if (!current.includes(url)) set('cors_origins', [...current, url])
    setCorsNew('')
  }

  const removeCors = (url: string) =>
    set('cors_origins', (cfg.cors_origins ?? []).filter(u => u !== url))

  const save = async () => {
    setSaving(true); setError(null)
    try {
      await updateConfig(cfg as Record<string, unknown>)
      setSaved(true); setTimeout(() => setSaved(false), 2500)
    } catch (e: any) {
      setError(e.message)
    } finally { setSaving(false) }
  }

  if (loading) return <div style={s.placeholder}>Cargando configuración…</div>

  return (
    <div style={s.tabContent}>
      <div style={s.tabHeader}>
        <h2 style={s.tabTitle}>Red</h2>
        <p style={s.tabSub}>Configuración HTTPS y control de orígenes CORS.</p>
      </div>

      <GroupLabel>HTTPS</GroupLabel>
      <Field label="Activar HTTPS" hint="Sirve la API sobre TLS. Requiere cert y clave válidos.">
        <Toggle on={cfg.https ?? false} onToggle={() => set('https', !cfg.https)} />
      </Field>
      <Field label="Certificado SSL" hint="Ruta al archivo .pem o .crt">
        <TextInput value={cfg.ssl_cert ?? ''} onChange={v => set('ssl_cert', v)} placeholder="/etc/tsuki/cert.pem" mono disabled={!cfg.https} />
      </Field>
      <Field label="Clave privada SSL" hint="Ruta al archivo .key o .pem">
        <TextInput value={cfg.ssl_key ?? ''} onChange={v => set('ssl_key', v)} placeholder="/etc/tsuki/key.pem" mono disabled={!cfg.https} />
      </Field>

      <GroupLabel>CORS</GroupLabel>
      <div style={{ fontSize: 12, color: 'var(--fg-faint, #484848)', marginBottom: 10 }}>
        Orígenes que pueden hacer peticiones a la API. Vacío = cualquier origen (solo desarrollo).
      </div>
      {(cfg.cors_origins ?? []).map(url => (
        <div key={url} style={s.corsRow}>
          <code style={{ fontSize: 12, fontFamily: 'IBM Plex Mono, monospace', color: 'var(--fg, #ededed)', flex: 1 }}>{url}</code>
          <button onClick={() => removeCors(url)} style={s.corsRemove}>✕</button>
        </div>
      ))}
      {(cfg.cors_origins ?? []).length === 0 && (
        <div style={{ fontSize: 12, color: 'var(--fg-faint, #484848)', fontStyle: 'italic', marginBottom: 8 }}>
          Sin orígenes configurados — CORS abierto.
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        <TextInput value={corsNew} onChange={setCorsNew} placeholder="https://mi-dominio.com" mono />
        <Btn onClick={addCors} disabled={!corsNew.trim()}>+ Añadir</Btn>
      </div>

      {error && (
        <div style={{ ...s.banner, borderColor: 'color-mix(in srgb, #ef4444 30%, transparent)', background: 'color-mix(in srgb, #ef4444 8%, transparent)' }}>
          <span style={{ color: '#ef4444', fontSize: 12 }}>✕ {error}</span>
        </div>
      )}

      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 8 }}>
        <Btn variant="solid" onClick={save} disabled={saving}>{saving ? 'Guardando…' : 'Guardar cambios'}</Btn>
        {saved && <span style={{ fontSize: 12, color: 'var(--ok, #22c55e)', display: 'flex', alignItems: 'center', gap: 4 }}><IcoCheck /> Guardado</span>}
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
//  LogsTab
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_CATS: Record<CatKey, boolean> = {
  boot: true, auth: true, workspace: true, api: true,
  license: true, redis: true, proxy: true, error: true,
}

const LINE_COUNTS: LineCount[] = [100, 300, 500, 1000]

const LEVEL_CHIPS: { id: LevelFilter; label: string; color: string }[] = [
  { id: 'all',   label: 'Todos',  color: 'var(--fg-muted, #8c8c8c)'   },
  { id: 'error', label: 'Error',  color: 'var(--err, #ef4444)'         },
  { id: 'warn',  label: 'Warn',   color: 'var(--warn, #f59e0b)'        },
  { id: 'info',  label: 'Info',   color: 'var(--info, #93c5fd)'        },
]

function lineColor(level: ParsedLine['level']): string {
  if (level === 'error') return 'var(--err, #ef4444)'
  if (level === 'warn')  return 'var(--warn, #f59e0b)'
  if (level === 'info')  return 'var(--info, #93c5fd)'
  return 'var(--fg-muted, #8c8c8c)'
}

function lineBg(level: ParsedLine['level']): string {
  if (level === 'error') return 'rgba(239,68,68,0.05)'
  if (level === 'warn')  return 'rgba(245,158,11,0.04)'
  return 'transparent'
}

function catBg(level: ParsedLine['level']): string {
  if (level === 'error') return 'rgba(239,68,68,0.12)'
  if (level === 'warn')  return 'rgba(245,158,11,0.10)'
  if (level === 'info')  return 'rgba(147,197,253,0.10)'
  return 'var(--surface-3, #1f1f1f)'
}

function catFg(level: ParsedLine['level']): string {
  if (level === 'error') return '#ef4444'
  if (level === 'warn')  return '#f59e0b'
  if (level === 'info')  return '#93c5fd'
  return 'var(--fg-faint, #484848)'
}

type FontSize  = 'xs' | 'sm' | 'md'
type ExportFmt = 'log' | 'json'

const FONT_SIZES: { id: FontSize; label: string; px: number }[] = [
  { id: 'xs', label: 'XS', px: 10 },
  { id: 'sm', label: 'S',  px: 11 },
  { id: 'md', label: 'M',  px: 13 },
]

// ── Extra icons for advanced panel ──────────────────────────────────────────

const IcoWrap = () => (
  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 4h12M2 8h8a3 3 0 0 1 0 6H8m0 0l2-2m-2 2l2 2"/>
  </svg>
)

const IcoDownload = () => (
  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M8 2v8M5 7l3 3 3-3"/>
    <path d="M2 12v1a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-1"/>
  </svg>
)

const IcoArrowUp = () => (
  <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M8 13V3M3 8l5-5 5 5"/>
  </svg>
)

const IcoArrowDown = () => (
  <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M8 3v10M3 8l5 5 5-5"/>
  </svg>
)

const IcoPin = () => (
  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 2l9 9-2 2-3-1-4 4-1-1 4-4-1-3 2-2z"/>
    <path d="M2 14l2-2"/>
  </svg>
)

const IcoClipboard = () => (
  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <rect x="5" y="3" width="8" height="11" rx="1"/>
    <path d="M5 5H4a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1v-1"/>
    <path d="M8 1h2a1 1 0 0 1 1 1v1H7V2a1 1 0 0 1 1-1z"/>
  </svg>
)

const IcoStat = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <rect x="1" y="10" width="3" height="5" rx="0.5"/>
    <rect x="6" y="6"  width="3" height="9" rx="0.5"/>
    <rect x="11" y="2" width="3" height="13" rx="0.5"/>
  </svg>
)

// ── Stats mini-chart ─────────────────────────────────────────────────────────

function StatsBar({ parsed }: { parsed: ParsedLine[] }) {
  const total = parsed.length
  if (total === 0) return null

  const errors = parsed.filter(l => l.level === 'error').length
  const warns  = parsed.filter(l => l.level === 'warn').length
  const infos  = parsed.filter(l => l.level === 'info').length
  const logs   = total - errors - warns - infos

  const pct = (n: number) => total ? `${Math.max(n / total * 100, n > 0 ? 1 : 0).toFixed(1)}%` : '0%'

  const segments: { color: string; value: number; label: string; bg: string }[] = [
    { color: '#ef4444', bg: 'rgba(239,68,68,0.15)',  value: errors, label: 'error' },
    { color: '#f59e0b', bg: 'rgba(245,158,11,0.15)', value: warns,  label: 'warn'  },
    { color: '#93c5fd', bg: 'rgba(147,197,253,0.15)',value: infos,  label: 'info'  },
    { color: '#484848', bg: 'rgba(72,72,72,0.1)',    value: logs,   label: 'log'   },
  ].filter(s => s.value > 0)

  return (
    <div style={{ marginBottom: 20 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
        <IcoStat />
        <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--fg-faint, #484848)', textTransform: 'uppercase', letterSpacing: '0.07em' }}>
          Resumen — {total.toLocaleString()} líneas cargadas
        </span>
      </div>

      {/* Stacked bar */}
      <div style={{ height: 6, borderRadius: 3, overflow: 'hidden', display: 'flex', background: 'var(--surface-1, #111111)', marginBottom: 10 }}>
        {segments.map(seg => (
          <div
            key={seg.label}
            style={{ width: pct(seg.value), background: seg.color, transition: 'width .3s ease', flexShrink: 0 }}
            title={`${seg.label}: ${seg.value}`}
          />
        ))}
      </div>

      {/* Legend */}
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        {segments.map(seg => (
          <div key={seg.label} style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: seg.color, flexShrink: 0 }} />
            <span style={{ fontSize: 11, color: seg.color, fontWeight: 600, fontFamily: 'IBM Plex Mono, monospace' }}>
              {seg.value.toLocaleString()}
            </span>
            <span style={{ fontSize: 11, color: 'var(--fg-faint, #484848)' }}>{seg.label}</span>
            <span style={{ fontSize: 10, color: 'var(--fg-faint, #484848)', opacity: 0.6 }}>({pct(seg.value)})</span>
          </div>
        ))}
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
//  DevToolsTab  (wrapper: persistence panel + logs viewer)
// ─────────────────────────────────────────────────────────────────────────────

function DevToolsTab() {
  const [persist, setPersist] = useState(isPersistEnabled)

  const togglePersist = () => {
    const next = !persist
    setPersist(next)
    setPersistEnabled(next)
  }

  const clearPrefs = () => {
    localStorage.removeItem(PREFS_KEY)
    // Force a reload so all stateful hooks pick up the cleared defaults.
    window.location.reload()
  }

  return (
    <div>
      {/* ── Persistence panel ─────────────────────────────────────────── */}
      <div style={{ padding: '24px 36px 0', maxWidth: 740 }}>
        <div style={{ marginBottom: 20 }}>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600, letterSpacing: '-0.01em' }}>Dev Tools</h2>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--fg-muted, #8c8c8c)', lineHeight: 1.5 }}>
            Visor de logs, diagnóstico y preferencias de persistencia de la UI.
          </p>
        </div>

        <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--fg-faint, #484848)', textTransform: 'uppercase' as const, letterSpacing: '0.07em', paddingBottom: 6, borderBottom: '1px solid var(--border, #242424)', marginBottom: 0 }}>
          Persistencia de preferencias
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '12px 0', borderBottom: '1px solid var(--border-subtle, #1c1c1c)' }}>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--fg, #ededed)' }}>Guardar preferencias de UI</div>
            <div style={{ fontSize: 11, color: 'var(--fg-faint, #484848)', marginTop: 2, lineHeight: 1.4 }}>
              Recuerda filtros de logs, última pestaña activa y otros ajustes de interfaz entre sesiones.
              Desactívalo si no quieres escribir nada en localStorage.
            </div>
          </div>
          <Toggle on={persist} onToggle={togglePersist} />
        </div>

        {persist && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '12px 0', borderBottom: '1px solid var(--border-subtle, #1c1c1c)' }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--fg, #ededed)' }}>Limpiar preferencias guardadas</div>
              <div style={{ fontSize: 11, color: 'var(--fg-faint, #484848)', marginTop: 2 }}>
                Elimina todos los valores almacenados y reinicia la interfaz con la configuración por defecto.
              </div>
            </div>
            <Btn variant="danger" size="sm" onClick={clearPrefs}><IcoTrash /> Limpiar</Btn>
          </div>
        )}

        <div style={{ height: 24 }} />
      </div>

      {/* ── Logs viewer ─────────────────────────────────────────────── */}
      <LogsTab />
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
//  LogsTab
// ─────────────────────────────────────────────────────────────────────────────

function LogsTab() {
  // ── State ────────────────────────────────────────────────────────────────
  const [rawLines,     setRawLines    ] = useState('')
  const [logPath,      setLogPath     ] = useState('')
  const [loading,      setLoading     ] = useState(false)
  const [clearing,     setClearing    ] = useState(false)
  const [clearDone,    setClearDone   ] = useState(false)
  const [copied,       setCopied      ] = useState(false)
  const [autoRefresh,  setAutoRefresh ] = useState(false)
  const [lineCount,    setLineCount   ] = useState<LineCount>(() => loadPref('log_lineCount', 300 as LineCount))
  const [levelFilter,  setLevelFilter ] = useState<LevelFilter>(() => loadPref('log_levelFilter', 'all' as LevelFilter))
  const [search,       setSearch      ] = useState('')
  const [showCats,     setShowCats    ] = useState(false)
  const [cats,         setCats        ] = useState<Record<CatKey, boolean>>(() => loadPref('log_cats', DEFAULT_CATS))
  // ── Advanced state ───────────────────────────────────────────────────────
  const [wrapLines,    setWrapLines   ] = useState(false)
  const [showTs,       setShowTs      ] = useState(true)
  const [fontSize,     setFontSize    ] = useState<FontSize>('sm')
  const [pinBottom,    setPinBottom   ] = useState(true)
  const [errorIdx,     setErrorIdx    ] = useState(-1) // current jump-to-error index
  const [copiedLines,  setCopiedLines ] = useState(false)
  const [showExport,   setShowExport  ] = useState(false)

  const logRef    = useRef<HTMLDivElement>(null)
  const timerRef  = useRef<ReturnType<typeof setInterval> | null>(null)
  const lineRefs  = useRef<(HTMLDivElement | null)[]>([])

  // ── Parsed + filtered ────────────────────────────────────────────────────
  const parsed: ParsedLine[] = React.useMemo(() => {
    if (!rawLines) return []
    return rawLines.split('\n').filter(Boolean).map(parseLine)
  }, [rawLines])

  const filtered = React.useMemo(() => {
    let lines = parsed

    // Category filter
    lines = lines.filter(l => catMatchesFilter(l, cats))

    // Level filter
    if (levelFilter !== 'all') {
      lines = lines.filter(l => {
        if (levelFilter === 'error') return l.level === 'error'
        if (levelFilter === 'warn')  return l.level === 'warn'
        if (levelFilter === 'info')  return l.level === 'info'
        return true
      })
    }

    // Text search
    if (search.trim()) {
      const q = search.toLowerCase()
      lines = lines.filter(l => l.raw.toLowerCase().includes(q))
    }

    return lines
  }, [parsed, cats, levelFilter, search])

  // Level counts for badges
  const counts = React.useMemo(() => ({
    error: parsed.filter(l => l.level === 'error').length,
    warn:  parsed.filter(l => l.level === 'warn').length,
    info:  parsed.filter(l => l.level === 'info').length,
  }), [parsed])

  // Error line indices within filtered for jump-to-error nav
  const errorPositions: number[] = React.useMemo(
    () => filtered.reduce<number[]>((acc, l, i) => { if (l.level === 'error') acc.push(i); return acc }, []),
    [filtered]
  )

  const fsPx = FONT_SIZES.find(f => f.id === fontSize)?.px ?? 11

  // ── Data fetching ────────────────────────────────────────────────────────
  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const lines = await readDaemonLogTail(lineCount)
      setRawLines(lines)
    } catch {
      setRawLines('(error leyendo el log del daemon)')
    }
    setLoading(false)
  }, [lineCount])

  // Fetch log path on mount
  useEffect(() => {
    ensureSpinStyle()
    getDaemonLogPath().then(p => setLogPath(p)).catch(() => {})
    refresh()
  }, []) // eslint-disable-line

  // Re-fetch when lineCount changes
  useEffect(() => { refresh() }, [refresh])

  // Persist user preferences
  useEffect(() => { savePref('log_lineCount',   lineCount)   }, [lineCount])
  useEffect(() => { savePref('log_levelFilter', levelFilter) }, [levelFilter])
  useEffect(() => { savePref('log_cats',        cats)        }, [cats])

  // Auto-scroll to bottom when new content arrives (only if pinBottom)
  useEffect(() => {
    if (pinBottom && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [rawLines, pinBottom])

  // Reset errorIdx when filtered changes
  useEffect(() => { setErrorIdx(-1) }, [filtered])

  // Auto-refresh timer
  useEffect(() => {
    if (timerRef.current) clearInterval(timerRef.current)
    if (autoRefresh) timerRef.current = setInterval(refresh, 3000)
    return () => { if (timerRef.current) clearInterval(timerRef.current) }
  }, [autoRefresh, refresh])

  // ── Actions ──────────────────────────────────────────────────────────────
  const copyPath = () => {
    navigator.clipboard.writeText(logPath).then(() => {
      setCopied(true); setTimeout(() => setCopied(false), 2000)
    }).catch(() => {})
  }

  const openLog = () => {
    if (isTauri) openInBrowser(`file://${logPath}`).catch(() => {})
  }

  const clearViewer = async () => {
    setClearing(true)
    setRawLines('')
    await new Promise(r => setTimeout(r, 400))
    setClearDone(true)
    setTimeout(() => { setClearDone(false) }, 2500)
    setClearing(false)
  }

  const toggleCat = (key: CatKey) => {
    const cat = LOG_CATEGORIES.find(c => c.key === key)!
    if ('locked' in cat && cat.locked) return
    setCats(c => ({ ...c, [key]: !c[key] }))
  }

  const toggleAllCats = (on: boolean) =>
    setCats(Object.fromEntries(LOG_CATEGORIES.map(c => [c.key, c.key === 'error' ? true : on])) as Record<CatKey, boolean>)

  // ── Advanced actions ─────────────────────────────────────────────────────

  // Copy all filtered lines to clipboard
  const copyFilteredLines = () => {
    const text = filtered.map(l => l.raw).join('\n')
    navigator.clipboard.writeText(text).then(() => {
      setCopiedLines(true); setTimeout(() => setCopiedLines(false), 2500)
    }).catch(() => {})
  }

  // Export filtered lines as .log or .json
  const exportLines = (fmt: ExportFmt) => {
    let content: string
    let mime: string
    let ext: string
    if (fmt === 'json') {
      content = JSON.stringify(filtered.map(l => ({
        timestamp: l.ts,
        category:  l.cat,
        level:     l.level,
        message:   l.msg || l.raw,
      })), null, 2)
      mime = 'application/json'; ext = '.json'
    } else {
      content = filtered.map(l => l.raw).join('\n')
      mime = 'text/plain'; ext = '.log'
    }
    const blob = new Blob([content], { type: mime })
    const url  = URL.createObjectURL(blob)
    const a    = document.createElement('a')
    a.href     = url
    a.download = `tsuki-daemon-${new Date().toISOString().replace(/[:.]/g, '-')}${ext}`
    a.click()
    URL.revokeObjectURL(url)
    setShowExport(false)
  }

  // Jump to prev/next error in the viewer
  const jumpError = (dir: 'prev' | 'next') => {
    if (errorPositions.length === 0) return
    let next: number
    if (dir === 'next') {
      next = errorPositions.findIndex(pos => pos > errorIdx)
      if (next === -1) next = 0
      else next = next
    } else {
      const before = errorPositions.filter(pos => pos < errorIdx)
      next = before.length > 0 ? errorPositions.indexOf(before[before.length - 1]!) : errorPositions.length - 1
    }
    const targetIdx = errorPositions[next]!
    setErrorIdx(targetIdx)
    const el = lineRefs.current[targetIdx]
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  // Detect manual scroll to unlock pin-to-bottom
  const handleScroll = () => {
    const el = logRef.current
    if (!el) return
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 8
    if (!atBottom && pinBottom) setPinBottom(false)
  }

  // ── Highlight search term ─────────────────────────────────────────────────
  const highlightMsg = (line: ParsedLine): React.ReactNode => {
    const text = line.msg || line.raw
    const q = search.trim()
    if (!q) return text
    const idx = text.toLowerCase().indexOf(q.toLowerCase())
    if (idx === -1) return text
    return (
      <>
        {text.slice(0, idx)}
        <mark style={{ background: 'rgba(251,191,36,0.3)', color: '#fbbf24', borderRadius: 2, padding: '0 1px' }}>
          {text.slice(idx, idx + q.length)}
        </mark>
        {text.slice(idx + q.length)}
      </>
    )
  }

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div style={s.tabContent}>

      {/* Header */}
      <div style={s.tabHeader}>
        <h2 style={s.tabTitle}>Logs del daemon</h2>
        <p style={s.tabSub}>
          Visor avanzado del proceso tsuki-server-daemon. Filtra, exporta, navega entre errores y configura qué subsistemas registran eventos.
        </p>
      </div>

      {/* ── Stats summary ── */}
      <StatsBar parsed={parsed} />

      {/* ── Log file path ── */}
      <GroupLabel>Archivo de log</GroupLabel>
      <div style={s.pathRow}>
        <code style={s.pathCode}>{logPath || '(obteniendo ruta…)'}</code>
        <button onClick={copyPath} title="Copiar ruta" style={s.iconBtn}>
          {copied ? <IcoCheck /> : <IcoCopy />}
        </button>
        <button onClick={openLog} title="Abrir en editor externo" style={s.iconBtn} disabled={!logPath}>
          <IcoExternal />
        </button>
      </div>
      <p style={{ fontSize: 11, color: 'var(--fg-faint, #484848)', marginTop: 4, marginBottom: 16 }}>
        El daemon escribe cada línea inmediatamente a disco. Para seguirlo en tiempo real usa <code style={{ fontFamily: 'IBM Plex Mono, monospace' }}>tail -f</code> sobre esa ruta, o activa el auto-refresh del visor abajo.
      </p>

      {/* ── Category filters (collapsible) ── */}
      <div style={s.catsSection}>
        <button onClick={() => setShowCats(v => !v)} style={s.catsTrigger}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <IcoFilter />
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg, #ededed)' }}>Categorías de log</span>
            <span style={{ fontSize: 11, color: 'var(--fg-faint, #484848)' }}>— filtra el visor por subsistema del daemon</span>
          </span>
          <span style={{ fontSize: 11, color: 'var(--fg-faint, #484848)', transform: showCats ? 'rotate(180deg)' : 'none', display: 'inline-block', transition: 'transform .15s' }}>▾</span>
        </button>

        {showCats && (
          <div className="tsuki-fade">
            {/* All on/off */}
            <div style={s.catsHeader}>
              <span style={{ fontSize: 10, color: 'var(--fg-faint, #484848)', textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 600 }}>
                Activas
              </span>
              <div style={{ display: 'flex', gap: 4 }}>
                <button onClick={() => toggleAllCats(true)}  style={s.allBtn}>todas activas</button>
                <button onClick={() => toggleAllCats(false)} style={s.allBtn}>todas off</button>
              </div>
            </div>
            <div style={s.catsGrid}>
              {LOG_CATEGORIES.map(cat => {
                const on      = cats[cat.key]
                const locked  = 'locked' in cat && cat.locked
                return (
                  <button
                    key={cat.key}
                    onClick={() => toggleCat(cat.key)}
                    style={{
                      ...s.catItem,
                      opacity: on ? 1 : 0.45,
                      cursor: locked ? 'default' : 'pointer',
                    }}
                  >
                    {/* Checkbox */}
                    <span style={{
                      width: 13, height: 13, borderRadius: 3, flexShrink: 0, marginTop: 1,
                      border: `1px solid ${on ? 'var(--fg, #ededed)' : 'var(--fg-faint, #484848)'}`,
                      background: on ? 'var(--fg, #ededed)' : 'transparent',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      transition: 'background .12s, border-color .12s',
                    }}>
                      {on && <svg width="8" height="8" viewBox="0 0 8 8"><path d="M1 4l2 2 4-4" stroke="var(--surface, #0a0a0a)" strokeWidth="1.4" strokeLinecap="round" fill="none"/></svg>}
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 12, fontFamily: 'IBM Plex Mono, monospace', fontWeight: 600, color: 'var(--fg, #ededed)' }}>
                        {cat.key}
                        {locked && <span style={{ marginLeft: 4, fontSize: 10, color: 'var(--fg-faint, #484848)' }}>siempre</span>}
                      </div>
                      <div style={{ fontSize: 10, color: 'var(--fg-faint, #484848)', lineHeight: 1.4 }}>{cat.desc}</div>
                    </div>
                  </button>
                )
              })}
            </div>
            <div style={s.catsFooter}>
              Los cambios de categoría solo afectan a la vista — no al archivo de log en disco.
            </div>
          </div>
        )}
      </div>

      {/* ── Viewer ── */}
      <div style={s.viewer}>

        {/* Toolbar row 1: title + line count + auto-refresh + actions */}
        <div style={s.viewerToolbar}>
          <span style={{ fontSize: 10, fontFamily: 'IBM Plex Mono, monospace', color: 'var(--fg-faint, #484848)', textTransform: 'uppercase', letterSpacing: '0.06em', flexShrink: 0 }}>
            log viewer
          </span>

          {/* Line count */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
            {LINE_COUNTS.map(n => (
              <button
                key={n}
                onClick={() => setLineCount(n)}
                style={{
                  ...s.chipBtn,
                  background: lineCount === n ? 'rgba(237,237,237,0.1)' : 'transparent',
                  color: lineCount === n ? 'var(--fg, #ededed)' : 'var(--fg-faint, #484848)',
                  fontWeight: lineCount === n ? 600 : 400,
                }}
              >
                {n}
              </button>
            ))}
            <span style={{ fontSize: 10, color: 'var(--fg-faint, #484848)', marginLeft: 2 }}>líneas</span>
          </div>

          <div style={s.sep} />

          {/* Auto-refresh */}
          <button
            onClick={() => setAutoRefresh(v => !v)}
            title={autoRefresh ? 'Pausar auto-refresh' : 'Activar auto-refresh (cada 3 s)'}
            style={{
              ...s.toolBtn,
              color: autoRefresh ? 'var(--ok, #22c55e)' : 'var(--fg-faint, #484848)',
              background: autoRefresh ? 'rgba(34,197,94,0.1)' : 'transparent',
            }}
          >
            {autoRefresh ? <IcoPause /> : <IcoPlay />}
            <span style={{ fontSize: 11 }}>{autoRefresh ? 'live' : 'auto'}</span>
          </button>

          {/* Manual refresh */}
          <button onClick={refresh} disabled={loading} style={s.toolBtn} title="Refrescar">
            <IcoRefresh spinning={loading} />
          </button>

          <div style={s.sep} />

          {/* ── Advanced controls group ── */}

          {/* Wrap toggle */}
          <button
            onClick={() => setWrapLines(v => !v)}
            title={wrapLines ? 'Desactivar ajuste de línea' : 'Activar ajuste de línea'}
            style={{
              ...s.toolBtn,
              color: wrapLines ? 'var(--fg, #ededed)' : 'var(--fg-faint, #484848)',
              background: wrapLines ? 'rgba(237,237,237,0.08)' : 'transparent',
            }}
          >
            <IcoWrap />
            <span style={{ fontSize: 11 }}>wrap</span>
          </button>

          {/* Timestamp toggle */}
          <button
            onClick={() => setShowTs(v => !v)}
            title={showTs ? 'Ocultar timestamps' : 'Mostrar timestamps'}
            style={{
              ...s.toolBtn,
              color: showTs ? 'var(--fg, #ededed)' : 'var(--fg-faint, #484848)',
              background: showTs ? 'rgba(237,237,237,0.08)' : 'transparent',
              fontFamily: 'IBM Plex Mono, monospace',
              fontSize: 10,
            }}
          >
            ts
          </button>

          {/* Font size */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            {FONT_SIZES.map(f => (
              <button
                key={f.id}
                onClick={() => setFontSize(f.id)}
                title={`Tamaño de fuente ${f.px}px`}
                style={{
                  ...s.chipBtn,
                  fontSize: 10,
                  background: fontSize === f.id ? 'rgba(237,237,237,0.1)' : 'transparent',
                  color: fontSize === f.id ? 'var(--fg, #ededed)' : 'var(--fg-faint, #484848)',
                  fontWeight: fontSize === f.id ? 700 : 400,
                  padding: '2px 5px',
                }}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div style={s.sep} />

          {/* Pin to bottom */}
          <button
            onClick={() => {
              const next = !pinBottom
              setPinBottom(next)
              if (next && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
            }}
            title={pinBottom ? 'Desanclar del final' : 'Anclar al final (scroll automático)'}
            style={{
              ...s.toolBtn,
              color: pinBottom ? 'var(--ok, #22c55e)' : 'var(--fg-faint, #484848)',
              background: pinBottom ? 'rgba(34,197,94,0.1)' : 'transparent',
            }}
          >
            <IcoPin />
            <span style={{ fontSize: 11 }}>{pinBottom ? 'anclado' : 'anclar'}</span>
          </button>

          {/* Jump to error */}
          {errorPositions.length > 0 && (
            <>
              <div style={s.sep} />
              <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                <span style={{ fontSize: 10, color: '#ef4444', fontFamily: 'IBM Plex Mono, monospace', marginRight: 2 }}>
                  {errorPositions.length} err
                </span>
                <button onClick={() => jumpError('prev')} style={{ ...s.toolBtn, padding: '3px 5px' }} title="Error anterior">
                  <IcoArrowUp />
                </button>
                <button onClick={() => jumpError('next')} style={{ ...s.toolBtn, padding: '3px 5px' }} title="Siguiente error">
                  <IcoArrowDown />
                </button>
              </div>
            </>
          )}

          <div style={s.sep} />

          {/* Copy filtered lines */}
          <button
            onClick={copyFilteredLines}
            disabled={filtered.length === 0}
            style={{ ...s.toolBtn, color: copiedLines ? 'var(--ok, #22c55e)' : 'var(--fg-muted, #8c8c8c)' }}
            title="Copiar líneas visibles al portapapeles"
          >
            {copiedLines ? <IcoCheck /> : <IcoClipboard />}
            <span style={{ fontSize: 11 }}>{copiedLines ? 'copiado' : 'copiar'}</span>
          </button>

          {/* Export dropdown */}
          <div style={{ position: 'relative' }}>
            <button
              onClick={() => setShowExport(v => !v)}
              disabled={filtered.length === 0}
              style={{ ...s.toolBtn, color: 'var(--fg-muted, #8c8c8c)' }}
              title="Exportar log"
            >
              <IcoDownload />
              <span style={{ fontSize: 11 }}>exportar</span>
            </button>
            {showExport && (
              <div style={s.exportMenu}>
                <button onClick={() => exportLines('log')}  style={s.exportItem}>
                  <span style={{ fontFamily: 'IBM Plex Mono, monospace', fontSize: 11 }}>.log</span>
                  <span style={{ fontSize: 10, color: 'var(--fg-faint, #484848)' }}>texto plano</span>
                </button>
                <button onClick={() => exportLines('json')} style={s.exportItem}>
                  <span style={{ fontFamily: 'IBM Plex Mono, monospace', fontSize: 11 }}>.json</span>
                  <span style={{ fontSize: 10, color: 'var(--fg-faint, #484848)' }}>estructurado</span>
                </button>
              </div>
            )}
          </div>

          {/* Clear viewer */}
          <div style={s.sep} />
          <button
            onClick={clearViewer}
            disabled={clearing}
            style={{ ...s.toolBtn, color: clearDone ? 'var(--ok, #22c55e)' : 'var(--fg-muted, #8c8c8c)' }}
            title="Limpiar visor"
          >
            {clearDone ? <IcoCheck /> : <IcoTrash />}
            <span style={{ fontSize: 11 }}>{clearDone ? 'listo' : 'limpiar'}</span>
          </button>
        </div>

        {/* Toolbar row 2: search + level chips */}
        <div style={s.viewerFilters}>
          {/* Search */}
          <div style={s.searchBox}>
            <IcoSearch />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Buscar en logs…"
              style={s.searchInput}
            />
            {search && (
              <button onClick={() => setSearch('')} style={s.searchClear}>✕</button>
            )}
          </div>

          <div style={s.sep} />

          {/* Level chips */}
          <div style={{ display: 'flex', gap: 3, alignItems: 'center' }}>
            {LEVEL_CHIPS.map(chip => {
              const active = levelFilter === chip.id
              const count  = chip.id === 'error' ? counts.error
                           : chip.id === 'warn'  ? counts.warn
                           : chip.id === 'info'  ? counts.info
                           : parsed.length
              return (
                <button
                  key={chip.id}
                  onClick={() => setLevelFilter(chip.id)}
                  style={{
                    ...s.chipBtn,
                    color: active ? chip.color : 'var(--fg-faint, #484848)',
                    background: active ? `color-mix(in srgb, ${chip.id === 'all' ? '#8c8c8c' : chip.color} 12%, transparent)` : 'transparent',
                    border: active ? `1px solid color-mix(in srgb, ${chip.id === 'all' ? '#8c8c8c' : chip.color} 35%, transparent)` : '1px solid transparent',
                    fontWeight: active ? 600 : 400,
                    opacity: active ? 1 : 0.55,
                  }}
                >
                  {chip.label}
                  {count > 0 && chip.id !== 'all' && (
                    <span style={{ fontSize: 9, opacity: 0.7, marginLeft: 2 }}>{count}</span>
                  )}
                </button>
              )
            })}
          </div>
        </div>

        {/* Stats bar */}
        <div style={s.viewerStats}>
          <span style={{ fontSize: 10, color: 'var(--fg-faint, #484848)' }}>
            {filtered.length}
            {filtered.length !== parsed.length && ` de ${parsed.length}`}
            {' '}líneas
            {search && <> · búsqueda: <code style={{ fontFamily: 'IBM Plex Mono, monospace' }}>{search}</code></>}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {autoRefresh && (
              <span style={{ fontSize: 10, color: 'var(--ok, #22c55e)', display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ width: 5, height: 5, borderRadius: '50%', background: 'var(--ok, #22c55e)', display: 'inline-block' }} />
                actualizando cada 3 s
              </span>
            )}
            {errorIdx >= 0 && errorPositions.length > 0 && (
              <span style={{ fontSize: 10, color: '#ef4444', fontFamily: 'IBM Plex Mono, monospace' }}>
                error {errorPositions.indexOf(errorIdx) + 1}/{errorPositions.length}
              </span>
            )}
          </div>
        </div>

        {/* Log lines */}
        <div ref={logRef} style={s.logLines} onScroll={handleScroll}>
          {filtered.length === 0 ? (
            <div style={s.logEmpty}>
              <span style={{ fontSize: 22, opacity: 0.15 }}>⬜</span>
              <span style={{ fontSize: 12, color: 'var(--fg-faint, #484848)' }}>
                {rawLines
                  ? 'No hay líneas que coincidan con los filtros activos'
                  : 'Log vacío — el daemon puede no estar corriendo o el archivo aún no existe'}
              </span>
            </div>
          ) : filtered.map((line, i) => {
            const isJumped = errorPositions[errorPositions.indexOf(errorIdx)] === i && errorIdx === i
            return (
              <div
                key={i}
                ref={el => { lineRefs.current[i] = el }}
                style={{
                  display: 'flex', alignItems: 'flex-start', gap: 8,
                  padding: '2px 12px',
                  borderBottom: '1px solid var(--border-subtle, #1c1c1c)',
                  background: isJumped
                    ? 'rgba(239,68,68,0.12)'
                    : lineBg(line.level),
                  outline: isJumped ? '1px solid rgba(239,68,68,0.4)' : 'none',
                  outlineOffset: -1,
                }}
              >
                {/* Timestamp */}
                {showTs && line.ts && (
                  <span style={{ fontSize: fsPx - 1, fontFamily: 'IBM Plex Mono, monospace', color: 'var(--fg-faint, #484848)', flexShrink: 0, paddingTop: 2 } as React.CSSProperties}>
                    {line.ts}
                  </span>
                )}

                {/* Category badge */}
                {line.cat && (
                  <span style={{
                    fontSize: 9, fontFamily: 'IBM Plex Mono, monospace', fontWeight: 600,
                    padding: '1px 5px', borderRadius: 3, flexShrink: 0, marginTop: 2,
                    background: catBg(line.level), color: catFg(line.level),
                    border: `1px solid color-mix(in srgb, ${catFg(line.level)} 25%, transparent)`,
                  }}>
                    {line.cat}
                  </span>
                )}

                {/* Message */}
                <span style={{
                  fontSize: fsPx, fontFamily: 'IBM Plex Mono, monospace', lineHeight: 1.6,
                  color: lineColor(line.level), flex: 1, paddingTop: 1,
                  wordBreak: wrapLines ? 'break-all' : 'keep-all',
                  whiteSpace: wrapLines ? 'pre-wrap' : 'pre',
                  overflow: wrapLines ? 'visible' : 'hidden',
                  textOverflow: wrapLines ? 'clip' : 'ellipsis',
                }}>
                  {highlightMsg(line)}
                </span>
              </div>
            )
          })}
        </div>
      </div>

      <p style={{ fontSize: 10, color: 'var(--fg-faint, #484848)', marginTop: 6 }}>
        El visor muestra las últimas {lineCount} líneas del archivo en disco. Activa auto-refresh o abre el archivo directamente para seguirlo en tiempo real.
      </p>
    </div>
  )
}
// ─────────────────────────────────────────────────────────────────────────────
//  Appearance tab
// ─────────────────────────────────────────────────────────────────────────────

const THEMES: { id: Theme; label: string; accent: string; bg: string; fg: string }[] = [
  { id: 'dark',   label: 'Dark',   accent: '#ededed', bg: '#0a0a0a', fg: '#ededed' },
  { id: 'light',  label: 'Light',  accent: '#111111', bg: '#ffffff', fg: '#111111' },
  { id: 'amber',  label: 'Amber',  accent: '#f59e0b', bg: '#0d0900', fg: '#fde68a' },
  { id: 'blue',   label: 'Blue',   accent: '#38bdf8', bg: '#060b14', fg: '#e0f2fe' },
  { id: 'green',  label: 'Green',  accent: '#22c55e', bg: '#030a03', fg: '#d1fae5' },
  { id: 'rose',   label: 'Rose',   accent: '#f472b6', bg: '#0d060a', fg: '#fce7f3' },
]

function AppearanceTab() {
  const { theme, setTheme } = useStore()

  return (
    <div style={s.tabContent}>
      <GroupLabel>Tema de la interfaz</GroupLabel>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(130px, 1fr))', gap: 10, marginBottom: 24 }}>
        {THEMES.map(t => {
          const active = theme === t.id
          return (
            <button
              key={t.id}
              onClick={() => setTheme(t.id)}
              style={{
                display:       'flex',
                flexDirection: 'column',
                gap:           8,
                padding:       '12px 14px',
                borderRadius:  8,
                cursor:        'pointer',
                border:        active ? `1.5px solid ${t.accent}` : '1.5px solid var(--border)',
                background:    active ? `color-mix(in srgb, ${t.accent} 8%, var(--surface-2))` : 'var(--surface-2)',
                transition:    'border-color 120ms, background 120ms',
                textAlign:     'left',
              }}
            >
              {/* Mini preview */}
              <div style={{ width: '100%', height: 48, borderRadius: 5, background: t.bg, overflow: 'hidden', position: 'relative', flexShrink: 0 }}>
                {/* Simulated sidebar */}
                <div style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: 26, background: 'rgba(0,0,0,0.3)' }} />
                {/* Accent stripe */}
                <div style={{ position: 'absolute', left: 28, top: 10, width: 40, height: 3, borderRadius: 2, background: t.accent, opacity: 0.9 }} />
                <div style={{ position: 'absolute', left: 28, top: 20, width: 60, height: 2, borderRadius: 2, background: t.fg, opacity: 0.2 }} />
                <div style={{ position: 'absolute', left: 28, top: 28, width: 45, height: 2, borderRadius: 2, background: t.fg, opacity: 0.15 }} />
                {/* Active indicator dot */}
                {active && (
                  <div style={{ position: 'absolute', right: 6, top: 6, width: 8, height: 8, borderRadius: '50%', background: t.accent, boxShadow: `0 0 6px ${t.accent}` }} />
                )}
              </div>
              <span style={{ fontSize: 12, fontWeight: active ? 600 : 400, color: active ? 'var(--fg)' : 'var(--fg-muted)' }}>
                {t.label}
              </span>
            </button>
          )
        })}
      </div>

      <GroupLabel>Fuente y escala</GroupLabel>
      <Field label="Escala de texto" hint="Ajusta el tamaño base de la interfaz">
        <div style={{ display: 'flex', gap: 6 }}>
          {(['small', 'medium', 'large'] as const).map(size => {
            const labels = { small: 'Pequeño', medium: 'Mediano', large: 'Grande' }
            const pxMap  = { small: '11px', medium: '13px', large: '15px' }
            const current = (() => {
              try { return JSON.parse(localStorage.getItem('tsuki_ui_prefs') ?? '{}').fontSize ?? 'medium' } catch { return 'medium' }
            })()
            const active = current === size
            return (
              <button
                key={size}
                onClick={() => {
                  try {
                    const prefs = JSON.parse(localStorage.getItem('tsuki_ui_prefs') ?? '{}')
                    prefs.fontSize = size
                    localStorage.setItem('tsuki_ui_prefs', JSON.stringify(prefs))
                    document.documentElement.style.fontSize = pxMap[size]
                  } catch {}
                }}
                style={{
                  padding:      '4px 10px',
                  borderRadius: 5,
                  border:       active ? '1.5px solid var(--accent)' : '1.5px solid var(--border)',
                  background:   active ? 'var(--active)' : 'transparent',
                  color:        active ? 'var(--fg)' : 'var(--fg-muted)',
                  fontSize:     11,
                  fontWeight:   active ? 500 : 400,
                  cursor:       'pointer',
                }}
              >
                {labels[size]}
              </button>
            )
          })}
        </div>
      </Field>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
//  Settings root
// ─────────────────────────────────────────────────────────────────────────────

const IcoDevTools = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4.5 5.5L2 8l2.5 2.5M11.5 5.5L14 8l-2.5 2.5M9.5 3.5l-3 9"/>
  </svg>
)

const IcoAppearance = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="8" cy="8" r="6.5"/>
    <path d="M8 1.5v1M8 13.5v1M1.5 8h1M13.5 8h1M3.4 3.4l.7.7M11.9 11.9l.7.7M3.4 12.6l.7-.7M11.9 4.1l.7-.7"/>
    <circle cx="8" cy="8" r="2.5" fill="currentColor" stroke="none" opacity=".4"/>
  </svg>
)

const NAV: { id: Tab; label: string; Icon: () => React.JSX.Element }[] = [
  { id: 'general',    label: 'General',     Icon: IcoSettings   },
  { id: 'appearance', label: 'Apariencia',  Icon: IcoAppearance },
  { id: 'network',    label: 'Red',         Icon: IcoNetwork    },
  { id: 'devtools',   label: 'Dev Tools',   Icon: IcoDevTools   },
]

export function Settings() {
  const [tab, setTab] = useState<Tab>(() => loadPref('settings_tab', 'general' as Tab))

  const handleTabChange = (t: Tab) => {
    setTab(t)
    savePref('settings_tab', t)
  }

  return (
    <div style={s.root}>
      {/* Inner sidebar */}
      <aside style={s.sidebar}>
        <div style={s.sidebarHead}>Configuración</div>
        {NAV.map(item => {
          const active = tab === item.id
          return (
            <button
              key={item.id}
              onClick={() => handleTabChange(item.id)}
              style={{
                ...s.navItem,
                background: active ? 'rgba(255,255,255,0.06)' : 'transparent',
                color: active ? 'var(--fg, #ededed)' : 'var(--fg-faint, #484848)',
                fontWeight: active ? 500 : 400,
              }}
            >
              <span style={{
                ...s.navItemBar,
                background: active ? 'var(--fg, #ededed)' : 'transparent',
              }} />
              <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16, color: active ? 'var(--fg, #ededed)' : 'var(--fg-faint, #484848)' }}>
                <item.Icon />
              </span>
              {item.label}
            </button>
          )
        })}
      </aside>

      {/* Content */}
      <div style={s.content}>
        {tab === 'general'    && <GeneralTab />}
        {tab === 'appearance' && <AppearanceTab />}
        {tab === 'network'    && <NetworkTab />}
        {tab === 'devtools'   && <DevToolsTab />}
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
//  Styles
// ─────────────────────────────────────────────────────────────────────────────

const s: Record<string, React.CSSProperties> = {
  // Layout
  root:    { display: 'flex', height: '100%', overflow: 'hidden', background: 'var(--surface, #0a0a0a)' },
  sidebar: {
    width: 180, flexShrink: 0, borderRight: '1px solid var(--border, #242424)',
    background: 'var(--surface-1, #111111)', display: 'flex', flexDirection: 'column',
    padding: '16px 8px', gap: 2, overflowY: 'auto',
  },
  content: { flex: 1, overflowY: 'auto' },

  // Sidebar nav
  sidebarHead: {
    fontSize: 10, fontWeight: 600, color: 'var(--fg-faint, #484848)',
    textTransform: 'uppercase', letterSpacing: '0.07em',
    padding: '2px 10px 10px', userSelect: 'none',
  },
  navItem: {
    position: 'relative', display: 'flex', alignItems: 'center', gap: 9,
    padding: '7px 10px 7px 14px', borderRadius: 5, border: 'none',
    cursor: 'pointer', fontSize: 13, width: '100%', textAlign: 'left',
    transition: 'background .1s, color .1s', fontFamily: 'inherit',
  },
  navItemBar: {
    position: 'absolute', left: 0, top: '22%', bottom: '22%',
    width: 2.5, borderRadius: 2, transition: 'background .15s',
  },

  // Tab content
  tabContent: {
    padding: '28px 36px 48px',
    maxWidth: 740,
  },
  tabHeader: { marginBottom: 24 },
  tabTitle:  { margin: 0, fontSize: 18, fontWeight: 600, letterSpacing: '-0.01em' },
  tabSub:    { margin: '4px 0 0', fontSize: 13, color: 'var(--fg-muted, #8c8c8c)', lineHeight: 1.5 },

  placeholder: { padding: 32, color: 'var(--fg-faint, #484848)', fontSize: 13 },

  // Fields
  field: {
    display: 'flex', alignItems: 'center', gap: 16,
    padding: '12px 0', borderBottom: '1px solid var(--border-subtle, #1c1c1c)',
  },
  fieldLeft:  { flex: 1 },
  fieldLabel: { fontSize: 13, fontWeight: 500, color: 'var(--fg, #ededed)' },
  fieldHint:  { fontSize: 11, color: 'var(--fg-faint, #484848)', marginTop: 2, lineHeight: 1.4 },
  fieldCtrl:  { width: 220, flexShrink: 0 },

  groupLabel: {
    fontSize: 10, fontWeight: 700, color: 'var(--fg-faint, #484848)',
    textTransform: 'uppercase', letterSpacing: '0.07em',
    paddingTop: 20, paddingBottom: 6, borderBottom: '1px solid var(--border, #242424)',
    marginBottom: 0,
  },

  banner: {
    padding: '10px 14px', borderRadius: 6, border: '1px solid',
    marginTop: 12, marginBottom: 4,
  },

  // Network tab
  corsRow: {
    display: 'flex', alignItems: 'center', gap: 8,
    padding: '6px 10px', borderRadius: 5, border: '1px solid var(--border, #242424)',
    background: 'var(--surface-1, #111111)', marginBottom: 4,
  },
  corsRemove: {
    background: 'transparent', border: 'none', cursor: 'pointer',
    color: 'var(--fg-faint, #484848)', fontSize: 13, padding: '2px 4px',
    borderRadius: 3, lineHeight: 1,
  },

  // Logs tab — path row
  pathRow: {
    display: 'flex', alignItems: 'center', gap: 6,
    background: 'var(--surface-1, #111111)', border: '1px solid var(--border, #242424)',
    borderRadius: 6, padding: '7px 10px', marginBottom: 4,
  },
  pathCode: {
    flex: 1, fontFamily: 'IBM Plex Mono, monospace', fontSize: 11,
    color: 'var(--fg-muted, #8c8c8c)', overflow: 'hidden', textOverflow: 'ellipsis',
    whiteSpace: 'nowrap', userSelect: 'all',
  },
  iconBtn: {
    background: 'transparent', border: 'none', cursor: 'pointer',
    color: 'var(--fg-faint, #484848)', padding: 4, borderRadius: 4, lineHeight: 0,
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    flexShrink: 0,
  },

  // Categories
  catsSection: {
    border: '1px solid var(--border, #242424)', borderRadius: 7,
    overflow: 'hidden', marginBottom: 20,
  },
  catsTrigger: {
    width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    padding: '10px 14px', background: 'var(--surface-1, #111111)',
    border: 'none', cursor: 'pointer', fontFamily: 'inherit',
  },
  catsHeader: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    padding: '8px 14px', borderTop: '1px solid var(--border, #242424)',
    background: 'var(--surface, #0a0a0a)',
  },
  allBtn: {
    background: 'transparent', border: 'none', cursor: 'pointer', fontSize: 10,
    color: 'var(--fg-faint, #484848)', padding: '2px 6px', borderRadius: 3, fontFamily: 'inherit',
  },
  catsGrid: {
    display: 'grid', gridTemplateColumns: '1fr 1fr',
    borderTop: '1px solid var(--border, #242424)',
    background: 'var(--surface-1, #111111)',
  },
  catItem: {
    display: 'flex', alignItems: 'flex-start', gap: 10,
    padding: '10px 14px', background: 'transparent', border: 'none',
    fontFamily: 'inherit', textAlign: 'left', borderRight: '1px solid var(--border-subtle, #1c1c1c)',
    borderBottom: '1px solid var(--border-subtle, #1c1c1c)',
    transition: 'opacity .12s',
  },
  catsFooter: {
    padding: '7px 14px', fontSize: 10, color: 'var(--fg-faint, #484848)',
    borderTop: '1px solid var(--border, #242424)', background: 'var(--surface, #0a0a0a)',
  },

  // Viewer
  viewer: {
    border: '1px solid var(--border, #242424)', borderRadius: 8,
    overflow: 'hidden',
    marginBottom: 6,
  },
  viewerToolbar: {
    display: 'flex', alignItems: 'center', gap: 6, padding: '7px 12px',
    borderBottom: '1px solid var(--border, #242424)', background: 'var(--surface-1, #111111)',
  },
  viewerFilters: {
    display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
    borderBottom: '1px solid var(--border, #242424)', background: 'var(--surface, #0a0a0a)',
  },
  viewerStats: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    padding: '4px 12px', borderBottom: '1px solid var(--border, #242424)',
    background: 'var(--surface-1, #111111)',
  },
  logLines: {
    height: 420, overflowY: 'auto', overflowX: 'hidden',
    background: 'var(--surface, #0a0a0a)',
    scrollbarWidth: 'thin', scrollbarColor: 'rgba(255,255,255,0.08) transparent',
  },
  logEmpty: {
    height: '100%', display: 'flex', flexDirection: 'column',
    alignItems: 'center', justifyContent: 'center', gap: 10,
    color: 'var(--fg-faint, #484848)',
  },

  // Toolbar controls
  chipBtn: {
    padding: '2px 7px', borderRadius: 4, border: '1px solid transparent',
    cursor: 'pointer', fontSize: 10, fontFamily: 'IBM Plex Mono, monospace',
    background: 'transparent', transition: 'all .1s', fontWeight: 400,
  },
  toolBtn: {
    display: 'flex', alignItems: 'center', gap: 4, padding: '3px 7px',
    borderRadius: 4, border: 'none', cursor: 'pointer', fontFamily: 'inherit',
    background: 'transparent', color: 'var(--fg-muted, #8c8c8c)',
    transition: 'background .1s, color .1s', fontSize: 11,
  },
  sep: { width: 1, height: 14, background: 'var(--border, #242424)', flexShrink: 0 },

  // Search box
  searchBox: {
    display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0,
    background: 'var(--surface-1, #111111)', border: '1px solid var(--border, #242424)',
    borderRadius: 5, padding: '4px 8px', color: 'var(--fg-faint, #484848)',
  },
  searchInput: {
    flex: 1, background: 'transparent', border: 'none', outline: 'none',
    color: 'var(--fg, #ededed)', fontSize: 11, fontFamily: 'inherit',
    minWidth: 0,
  },
  searchClear: {
    background: 'transparent', border: 'none', cursor: 'pointer',
    color: 'var(--fg-faint, #484848)', fontSize: 11, padding: 0, lineHeight: 1,
  },

  // Export dropdown
  exportMenu: {
    position: 'absolute', top: '110%', right: 0, zIndex: 50,
    background: 'var(--surface-1, #111111)', border: '1px solid var(--border, #242424)',
    borderRadius: 7, overflow: 'hidden', minWidth: 140,
    boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
  },
  exportItem: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    width: '100%', padding: '9px 14px', border: 'none', background: 'transparent',
    cursor: 'pointer', fontFamily: 'inherit', color: 'var(--fg, #ededed)',
    borderBottom: '1px solid var(--border-subtle, #1c1c1c)',
    transition: 'background .1s',
  },
}