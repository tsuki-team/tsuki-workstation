import React, { useState } from 'react'
import { useStore } from '../../lib/store'
import { DockerBuildPanel } from '../DockerBuild/DockerBuildPanel'

interface SettingRow {
  id:       string
  label:    string
  desc:     string
  type:     'toggle' | 'select' | 'text'
  options?: string[]
}

const APPEARANCE_SETTINGS: SettingRow[] = [
  {
    id: 'theme', label: 'Tema', desc: 'Apariencia de la interfaz.', type: 'select',
    options: ['dark', 'light', 'midnight', 'catppuccin-mocha', 'tokyo-night', 'dracula', 'one-dark'],
  },
  { id: 'compact', label: 'Modo compacto', desc: 'Reduce el tamaño de filas y texto.', type: 'toggle' },
]

const CLIENT_SETTINGS: SettingRow[] = [
  { id: 'saveCredentials', label: 'Guardar credenciales',    desc: 'Cifra y guarda tokens en el keychain del SO.',       type: 'toggle' },
  { id: 'autoConnect',     label: 'Reconexión automática',   desc: 'Reconecta al iniciar si el servidor está online.',   type: 'toggle' },
  { id: 'certPinning',     label: 'Certificate pinning',     desc: 'Verifica el fingerprint TLS (TOFU) en cada acceso.', type: 'toggle' },
]

export function Settings() {
  const { setModal, workspaces, activeId, clientSettings, updateClientSettings } = useStore()
  const [showDockerBuild, setShowDockerBuild] = useState(false)

  const activeWs = workspaces.find((w) => w.id === activeId) ?? workspaces.find(w => w.token) ?? null

  function handleChange(id: string, v: string | boolean) {
    updateClientSettings({ [id]: v } as Record<string, string | boolean>)
    // Side effects: apply immediately
    if (id === 'theme') {
      const theme = v as string
      if (theme === 'dark' || theme === 'default') {
        document.documentElement.removeAttribute('data-theme')
      } else {
        document.documentElement.setAttribute('data-theme', theme)
      }
    }
    if (id === 'compact') {
      document.documentElement.setAttribute('data-compact', String(v))
    }
  }

  function handleOpenDocker() {
    if (activeWs) {
      setShowDockerBuild(true)
    } else {
      setModal(null)
      setTimeout(() => setModal('docker'), 50)
    }
  }

  const vals: Record<string, string | boolean> = clientSettings as unknown as Record<string, string | boolean>

  return (
    <>
      <div style={overlayStyle} onClick={() => setModal(null)}>
        <div style={panelStyle} onClick={(e) => e.stopPropagation()}>

          {/* Header */}
          <div style={headerStyle}>
            <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--fg)' }}>
              Configuración del cliente
            </span>
            <button onClick={() => setModal(null)} style={closeBtnStyle}>✕</button>
          </div>

          <div style={{ overflowY: 'auto', flex: 1 }}>
            <Section title="Apariencia">
              {APPEARANCE_SETTINGS.map((s) => (
                <SettingField
                  key={s.id}
                  row={s}
                  value={vals[s.id] ?? (s.type === 'toggle' ? false : '')}
                  onChange={(v) => handleChange(s.id, v)}
                />
              ))}
            </Section>

            <Section title="Cliente">
              {CLIENT_SETTINGS.map((s) => (
                <SettingField
                  key={s.id}
                  row={s}
                  value={vals[s.id] ?? (s.type === 'toggle' ? false : '')}
                  onChange={(v) => handleChange(s.id, v)}
                />
              ))}
            </Section>

            {/* Sección Docker */}
            <Section title="Docker workspace">
              <div style={{ padding: '10px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                <div style={{ marginBottom: '6px' }}>
                  <div style={{ fontSize: '12px', fontWeight: 500, color: 'var(--fg)', marginBottom: '2px' }}>
                    Imagen del workspace
                  </div>
                  <div style={{ fontSize: '11px', color: 'var(--fg-faint)' }}>
                    Reconstruye la imagen Docker{' '}
                    <code style={{ fontSize: '10px', background: 'var(--surface-4)', padding: '1px 4px', borderRadius: '3px' }}>
                      tsuki/workspace
                    </code>{' '}
                    con los cambios más recientes.
                  </div>
                </div>
                <button
                  onClick={handleOpenDocker}
                  style={{ ...btnBase, background: 'transparent', color: 'var(--fg)', border: '1px solid var(--border)', fontSize: '11px', padding: '5px 12px' }}
                >
                  Reconstruir imagen…
                </button>
              </div>
            </Section>
          </div>

          {/* Footer */}
          <div style={footerStyle}>
            <span style={{ fontSize: '10px', color: 'var(--fg-faint)', flex: 1 }}>
              tsuki client · v0.9.1
            </span>
            <button onClick={() => setModal(null)} style={btnSolid}>Listo</button>
          </div>
        </div>
      </div>

      {/* Docker Build Panel */}
      {showDockerBuild && activeWs && (
        <DockerBuildPanel
          serverUrl={activeWs.serverUrl}
          token={activeWs.token ?? ''}
          onClose={() => setShowDockerBuild(false)}
        />
      )}
    </>
  )
}

// ── Sub-components ────────────────────────────────────────────────────────────

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ padding: '0 16px' }}>
      <div style={{
        fontSize: '10px', fontWeight: 600, color: 'var(--fg-faint)',
        textTransform: 'uppercase', letterSpacing: '0.07em', padding: '14px 0 6px',
      }}>
        {title}
      </div>
      {children}
    </div>
  )
}

function SettingField({ row, value, onChange }: {
  row:      SettingRow
  value:    string | boolean
  onChange: (v: string | boolean) => void
}) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: '12px',
      padding: '10px 0', borderBottom: '1px solid var(--border-subtle)',
    }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: '12px', fontWeight: 500, color: 'var(--fg)', marginBottom: '2px' }}>{row.label}</div>
        <div style={{ fontSize: '11px', color: 'var(--fg-faint)' }}>{row.desc}</div>
      </div>
      <div style={{ flexShrink: 0 }}>
        {row.type === 'toggle' && <Toggle on={value as boolean} onToggle={() => onChange(!value)} />}
        {row.type === 'select' && (
          <select
            value={value as string}
            onChange={(e) => onChange(e.target.value)}
            style={{
              background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '4px',
              color: 'var(--fg)', fontSize: '11px', padding: '4px 8px', outline: 'none',
              fontFamily: 'var(--font-sans)', cursor: 'pointer', minWidth: '140px',
            }}
          >
            {row.options?.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
        )}
      </div>
    </div>
  )
}

function Toggle({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return (
    <div role="switch" aria-checked={on} onClick={onToggle}
      style={{
        width: '32px', height: '18px', borderRadius: '100px',
        background: on ? 'var(--fg)' : 'var(--surface-4)',
        position: 'relative', cursor: 'pointer', transition: 'background 150ms', flexShrink: 0,
      }}
    >
      <div style={{
        position: 'absolute', top: '2px', left: on ? '16px' : '2px',
        width: '14px', height: '14px', borderRadius: '50%',
        background: on ? 'var(--accent-inv)' : 'var(--fg-muted)',
        transition: 'left 150ms, background 150ms',
      }} />
    </div>
  )
}

// ── Styles ────────────────────────────────────────────────────────────────────

const overlayStyle: React.CSSProperties = {
  position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)',
  display: 'flex', alignItems: 'center', justifyContent: 'center',
  zIndex: 500, animation: 'fadeIn 120ms ease',
}
const panelStyle: React.CSSProperties = {
  background: 'var(--surface-2)', border: '1px solid var(--border)',
  borderRadius: '8px', width: '400px', maxHeight: '80vh',
  boxShadow: '0 24px 64px rgba(0,0,0,0.5)', animation: 'fadeUp 180ms ease',
  overflow: 'hidden', display: 'flex', flexDirection: 'column',
}
const headerStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
  padding: '12px 16px', borderBottom: '1px solid var(--border-subtle)',
}
const closeBtnStyle: React.CSSProperties = {
  background: 'transparent', border: 'none', color: 'var(--fg-faint)',
  cursor: 'pointer', fontSize: '12px', padding: '2px 4px', borderRadius: '3px',
}
const footerStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: '8px',
  padding: '12px 16px', borderTop: '1px solid var(--border-subtle)',
}
const btnBase: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: '6px',
  padding: '6px 14px', fontSize: '12px', fontWeight: 500,
  borderRadius: '5px', cursor: 'pointer', border: '1px solid transparent',
  transition: 'opacity 120ms, background 120ms',
}
const btnSolid: React.CSSProperties = {
  ...btnBase, background: 'var(--fg)', color: 'var(--accent-inv)', border: 'none',
}
