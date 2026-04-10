import './index.css'
import React, { useEffect, useState } from 'react'
import { useStore }           from './lib/store'
import { Sidebar }            from './components/Sidebar/Sidebar'
import { DockerBuildPanel }   from './components/DockerBuild/DockerBuildPanel'
import { startHealthPoller, checkNow } from './lib/health'
import type { SavedWorkspace }         from './lib/store'

// Tauri webview element is not a standard HTML element; extend JSX intrinsics.
declare module 'react' {
  interface WebViewHTMLAttributes<T> {
    webpreferences?: string
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Docker setup key
// ─────────────────────────────────────────────────────────────────────────────

const SETUP_KEY = 'tsuki.docker.setup.done'

// ─────────────────────────────────────────────────────────────────────────────
//  Main App
// ─────────────────────────────────────────────────────────────────────────────

export default function App() {
  const { workspaces, activeId, setModal, clientSettings } = useStore()
  const activeWorkspace = workspaces.find((w) => w.id === activeId) ?? null

  // IDE URL — only show webview when workspace is connected
  const ideUrl = (activeWorkspace?.status === 'connected' && activeWorkspace.serverUrl)
    ? `${activeWorkspace.serverUrl}/ide/${activeWorkspace.workspaceName}/`
    : null

  // Docker setup state
  const [dockerSetupOpen, setDockerSetupOpen] = useState(false)
  const [dockerSetupWs,   setDockerSetupWs]   = useState<typeof activeWorkspace>(null)

  // ── Apply saved theme + compact on startup ──
  useEffect(() => {
    const { theme, compact } = clientSettings
    if (theme && theme !== 'dark') {
      document.documentElement.setAttribute('data-theme', theme)
    }
    if (compact) {
      document.documentElement.setAttribute('data-compact', 'true')
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Start health poller ──
  useEffect(() => {
    startHealthPoller()
  }, [])

  // ── Docker image check on new workspace ──
  useEffect(() => {
    if (!activeWorkspace?.token || !activeWorkspace.serverUrl) return
    if (activeWorkspace.status !== 'connected') return

    const doneKey = `${SETUP_KEY}.${activeWorkspace.serverUrl}`
    if (localStorage.getItem(doneKey)) return

    fetch(`${activeWorkspace.serverUrl}/api/docker/image-status`, {
      headers: { Authorization: `Bearer ${activeWorkspace.token}` },
    })
      .then((r) => r.json())
      .then((data: { exists: boolean }) => {
        if (!data.exists) {
          setDockerSetupWs(activeWorkspace)
          setDockerSetupOpen(true)
        } else {
          localStorage.setItem(doneKey, '1')
        }
      })
      .catch(() => {})
  }, [activeWorkspace?.id, activeWorkspace?.status])

  function handleDockerBuildSuccess() {
    if (!dockerSetupWs) return
    localStorage.setItem(`${SETUP_KEY}.${dockerSetupWs.serverUrl}`, '1')
  }

  function handleDockerBuildClose() {
    setDockerSetupOpen(false)
    setDockerSetupWs(null)
  }

  return (
    <>
      <div style={{ display: 'flex', height: '100vh' }}>
        <Sidebar />

        <main style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
          {ideUrl ? (
            // ── Connected: show IDE webview ──
            <webview
              src={ideUrl}
              style={{
                width: '100%', height: '100%',
                display: 'flex', border: 'none', outline: 'none',
              } as React.CSSProperties}
            />
          ) : activeWorkspace ? (
            // ── Workspace selected but not connected ──
            <WorkspaceStatusPanel
              workspace={activeWorkspace}
              onSettings={() => setModal('settings')}
            />
          ) : (
            // ── No workspace selected ──
            <EmptyState onAdd={() => setModal('add')} />
          )}
        </main>
      </div>

      {/* Docker setup panel (first boot) */}
      {dockerSetupOpen && dockerSetupWs && (
        <DockerBuildPanel
          serverUrl={dockerSetupWs.serverUrl}
          token={dockerSetupWs.token ?? ''}
          setupMode
          onClose={handleDockerBuildClose}
          onBuildSuccess={handleDockerBuildSuccess}
        />
      )}
    </>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
//  Empty state
// ─────────────────────────────────────────────────────────────────────────────

function EmptyState({ onAdd }: { onAdd: () => void }) {
  return (
    <div style={{
      width: '100%', height: '100%',
      display: 'flex', flexDirection: 'column',
      alignItems: 'center', justifyContent: 'center',
      gap: '16px', animation: 'fadeIn 200ms ease',
    }}>
      {/* Logo */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '4px' }}>
        <span style={{
          width: '12px', height: '12px', borderRadius: '50%',
          background: 'var(--accent)', boxShadow: '0 0 10px var(--accent)', flexShrink: 0,
        }} />
        <span style={{ fontSize: '20px', fontWeight: 700, color: 'var(--fg)', letterSpacing: '-0.02em' }}>
          tsuki
        </span>
      </div>

      <p style={{ fontSize: '13px', color: 'var(--fg-muted)', textAlign: 'center', lineHeight: 1.5 }}>
        Selecciona o añade un workspace
      </p>

      <button
        onClick={onAdd}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: '6px',
          padding: '8px 18px', fontSize: '12px', fontWeight: 500,
          color: 'var(--accent-inv)', background: 'var(--fg)',
          border: 'none', borderRadius: '6px', cursor: 'pointer', transition: 'opacity 120ms',
        }}
        onMouseEnter={(e) => { e.currentTarget.style.opacity = '0.85' }}
        onMouseLeave={(e) => { e.currentTarget.style.opacity = '1' }}
      >
        + Añadir workspace
      </button>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
//  Workspace status panel (offline / connecting / error)
// ─────────────────────────────────────────────────────────────────────────────

function WorkspaceStatusPanel({
  workspace: ws,
  onSettings,
}: {
  workspace:  SavedWorkspace
  onSettings: () => void
}) {
  const STATUS_INFO = {
    offline:    { icon: '○', color: 'var(--fg-faint)', label: 'Sin conexión',  detail: 'El servidor no responde o no está disponible.' },
    connecting: { icon: '◌', color: 'var(--warn)',     label: 'Conectando…',   detail: 'Intentando establecer conexión con el servidor.' },
    error:      { icon: '⊗', color: 'var(--err)',      label: 'Error',         detail: 'No se pudo autenticar. Verifica el token o la URL.' },
    connected:  { icon: '●', color: 'var(--ok)',       label: 'Conectado',     detail: '' },
  }

  const info = STATUS_INFO[ws.status]

  return (
    <div style={{
      width: '100%', height: '100%',
      display: 'flex', flexDirection: 'column',
      alignItems: 'center', justifyContent: 'center',
      gap: '12px', animation: 'fadeIn 200ms ease',
    }}>
      {/* Status icon */}
      <span style={{
        fontSize: '32px', color: info.color,
        animation: ws.status === 'connecting' ? 'pulse 1.5s ease-in-out infinite' : 'none',
      }}>
        {info.icon}
      </span>

      {/* Workspace name */}
      <div style={{ textAlign: 'center' }}>
        <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--fg)', marginBottom: '4px' }}>
          {ws.workspaceName}
        </div>
        <div style={{ fontSize: '11px', color: 'var(--fg-faint)' }}>
          {ws.username} @ {(() => { try { return new URL(ws.serverUrl).hostname } catch { return ws.serverUrl } })()}
        </div>
      </div>

      {/* Status */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: '6px',
        padding: '4px 10px', borderRadius: '100px',
        background: 'var(--surface-3)', fontSize: '11px',
      }}>
        <span style={{ color: info.color }}>{info.icon}</span>
        <span style={{ color: 'var(--fg-muted)' }}>{info.label}</span>
      </div>

      {info.detail && (
        <p style={{ fontSize: '11px', color: 'var(--fg-faint)', textAlign: 'center', maxWidth: '280px', lineHeight: 1.5 }}>
          {info.detail}
        </p>
      )}

      {/* Actions */}
      {ws.status !== 'connecting' && (
        <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
          <button
            onClick={() => checkNow(ws.id)}
            style={reconnectBtnStyle}
            onMouseEnter={(e) => { e.currentTarget.style.opacity = '0.8' }}
            onMouseLeave={(e) => { e.currentTarget.style.opacity = '1'   }}
          >
            ↺ Reconectar
          </button>
          {ws.status === 'error' && (
            <button
              onClick={onSettings}
              style={editBtnStyle}
              onMouseEnter={(e) => { e.currentTarget.style.opacity = '0.8' }}
              onMouseLeave={(e) => { e.currentTarget.style.opacity = '1'   }}
            >
              Configuración
            </button>
          )}
        </div>
      )}

      <style>{`
        @keyframes pulse { 0%,100% { opacity: 1 } 50% { opacity: 0.4 } }
      `}</style>
    </div>
  )
}

const reconnectBtnStyle: React.CSSProperties = {
  padding: '7px 16px', fontSize: '12px', fontWeight: 500,
  color: 'var(--accent-inv)', background: 'var(--fg)',
  border: 'none', borderRadius: '6px', cursor: 'pointer', transition: 'opacity 120ms',
}

const editBtnStyle: React.CSSProperties = {
  padding: '7px 16px', fontSize: '12px', fontWeight: 500,
  color: 'var(--fg-muted)', background: 'transparent',
  border: '1px solid var(--border)', borderRadius: '6px', cursor: 'pointer', transition: 'opacity 120ms',
}
