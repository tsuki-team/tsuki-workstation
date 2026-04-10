import React, { useEffect, useState } from 'react'
import { useStore }          from '../../lib/store'
import { loadWorkspaces }    from '../../lib/workspaces'
import { WorkspaceItem }     from '../WorkspaceItem/WorkspaceItem'
import { AddWorkspace }      from '../AddWorkspace/AddWorkspace'
import { NetworkScan }       from '../NetworkScan/NetworkScan'
import { Settings }          from '../Settings/Settings'
import { DockerSetupModal } from '../DockerBuild/DockerSetupModal'
import { EditWorkspace }   from '../AddWorkspace/EditWorkspace'

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Strip protocol and format as `user@host:port` when a username hint is available,
 *  otherwise just return `host:port`. Used as a group label. */
function formatGroupLabel(serverUrl: string): string {
  try {
    const { hostname, port } = new URL(serverUrl)
    return port ? `${hostname}:${port}` : hostname
  } catch {
    return serverUrl
  }
}

// ── FooterButton ──────────────────────────────────────────────────────────────

function FooterButton({
  label,
  title,
  onClick,
}: {
  label:   string
  title:   string
  onClick: () => void
}) {
  const [hovered, setHovered] = useState(false)

  return (
    <button
      title={title}
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        width:          '36px',
        height:         '36px',
        display:        'flex',
        alignItems:     'center',
        justifyContent: 'center',
        background:     hovered ? 'var(--hover)' : 'transparent',
        border:         '1px solid transparent',
        borderRadius:   '6px',
        cursor:         'pointer',
        color:          hovered ? 'var(--fg)' : 'var(--fg-muted)',
        fontSize:       '16px',
        lineHeight:     1,
        transition:     'background 120ms, color 120ms, border-color 120ms',
        flexShrink:     0,
      }}
    >
      {label}
    </button>
  )
}

// ── Sidebar ───────────────────────────────────────────────────────────────────

export function Sidebar() {
  const {
    workspaces,
    activeId,
    modal,
    setWorkspaces,
    setActive,
    setModal,
  } = useStore()

  const [query, setQuery] = useState('')

  // One-time migration: if new persist store is empty but old key has data
  useEffect(() => {
    if (workspaces.length === 0) {
      const migrated = loadWorkspaces()
      if (migrated.length > 0) setWorkspaces(migrated)
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Filtered list based on search query
  const filtered = query.trim()
    ? workspaces.filter((w) =>
        w.workspaceName.toLowerCase().includes(query.toLowerCase()) ||
        w.username.toLowerCase().includes(query.toLowerCase()) ||
        w.serverUrl.toLowerCase().includes(query.toLowerCase())
      )
    : workspaces

  // Group by serverUrl, preserving insertion order
  const groups = filtered.reduce<Map<string, typeof workspaces>>(
    (acc, ws) => {
      const key = ws.serverUrl
      if (!acc.has(key)) acc.set(key, [])
      acc.get(key)!.push(ws)
      return acc
    },
    new Map()
  )

  // Connection indicator: any workspace currently connected?
  const anyConnected = workspaces.some((w) => w.status === 'connected')

  return (
    <>
      {/* ── Sidebar panel ─────────────────────────────────────────────────── */}
      <div
        style={{
          width:          '240px',
          flexShrink:     0,
          height:         '100vh',
          display:        'flex',
          flexDirection:  'column',
          background:     'var(--surface)',
          borderRight:    '1px solid var(--border)',
          overflow:       'hidden',
        }}
      >
        {/* ── Header ──────────────────────────────────────────────────────── */}
        <div
          style={{
            height:         '48px',
            flexShrink:     0,
            display:        'flex',
            alignItems:     'center',
            padding:        '0 12px',
            borderBottom:   '1px solid var(--border-subtle)',
            gap:            '8px',
          }}
        >
          {/* Logo dot */}
          <span
            style={{
              width:        '8px',
              height:       '8px',
              borderRadius: '50%',
              background:   'var(--accent)',
              flexShrink:   0,
              boxShadow:    '0 0 6px var(--accent)',
            }}
          />

          {/* Wordmark */}
          <span
            style={{
              fontSize:    '13px',
              fontWeight:  700,
              color:       'var(--fg)',
              letterSpacing: '-0.01em',
            }}
          >
            tsuki
          </span>
          <span
            style={{
              fontSize:      '9px',
              fontWeight:    600,
              color:         'var(--fg-faint)',
              letterSpacing: '0.1em',
              textTransform: 'uppercase',
              marginTop:     '1px',
            }}
          >
            CLIENT
          </span>

          {/* Spacer */}
          <div style={{ flex: 1 }} />

          {/* Connection indicator */}
          <span
            title={anyConnected ? 'Al menos un workspace conectado' : 'Sin conexiones activas'}
            style={{
              width:        '7px',
              height:       '7px',
              borderRadius: '50%',
              background:   anyConnected ? 'var(--ok)' : 'var(--fg-faint)',
              boxShadow:    anyConnected ? '0 0 5px var(--ok)' : 'none',
              flexShrink:   0,
              transition:   'background 300ms, box-shadow 300ms',
            }}
          />
        </div>

        {/* ── Search bar ──────────────────────────────────────────────────── */}
        <div style={{ padding: '8px 10px 6px', flexShrink: 0 }}>
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="🔍 Buscar workspace…"
            spellCheck={false}
            autoComplete="off"
            style={{
              width:        '100%',
              height:       '28px',
              background:   'var(--surface-3)',
              border:       '1px solid var(--border)',
              borderRadius: '4px',
              color:        'var(--fg-muted)',
              fontSize:     '11px',
              fontFamily:   'var(--font-sans)',
              padding:      '0 8px',
              outline:      'none',
              transition:   'border-color 120ms, color 120ms',
            }}
            onFocus={(e) => {
              e.currentTarget.style.borderColor = 'var(--active-border)'
              e.currentTarget.style.color = 'var(--fg)'
            }}
            onBlur={(e) => {
              e.currentTarget.style.borderColor = 'var(--border)'
              e.currentTarget.style.color = 'var(--fg-muted)'
            }}
          />
        </div>

        {/* ── Workspace list ──────────────────────────────────────────────── */}
        <div
          style={{
            flex:      1,
            overflowY: 'auto',
            padding:   '4px 6px',
          }}
        >
          {filtered.length === 0 ? (
            <div
              style={{
                padding:    '32px 12px',
                textAlign:  'center',
                fontSize:   '11px',
                color:      'var(--fg-faint)',
                lineHeight: 1.6,
              }}
            >
              {workspaces.length === 0
                ? 'Sin workspaces guardados.\nPulsa + para añadir uno.'
                : 'Sin resultados para la búsqueda.'}
            </div>
          ) : (
            Array.from(groups.entries()).map(([serverUrl, items]) => (
              <div key={serverUrl} style={{ marginBottom: '8px' }}>
                {/* Group label */}
                <div
                  style={{
                    fontSize:      '9px',
                    fontWeight:    600,
                    color:         'var(--fg-faint)',
                    letterSpacing: '0.07em',
                    textTransform: 'uppercase',
                    padding:       '6px 4px 4px',
                    fontFamily:    'var(--font-mono)',
                    overflow:      'hidden',
                    whiteSpace:    'nowrap',
                    textOverflow:  'ellipsis',
                  }}
                  title={serverUrl}
                >
                  {formatGroupLabel(serverUrl)}
                </div>

                {/* Items */}
                {items.map((ws) => (
                  <WorkspaceItem
                    key={ws.id}
                    workspace={ws}
                    active={ws.id === activeId}
                    onSelect={() => setActive(ws.id)}
                  />
                ))}
              </div>
            ))
          )}
        </div>

        {/* ── Footer ──────────────────────────────────────────────────────── */}
        <div
          style={{
            height:         '48px',
            flexShrink:     0,
            display:        'flex',
            alignItems:     'center',
            justifyContent: 'center',
            gap:            '4px',
            padding:        '0 10px',
            borderTop:      '1px solid var(--border-subtle)',
          }}
        >
          <FooterButton
            label="+"
            title="Añadir workspace"
            onClick={() => setModal('add')}
          />
          <FooterButton
            label="⊙"
            title="Escanear red"
            onClick={() => setModal('scan')}
          />
          <FooterButton
            label="🐳"
            title="Construir imagen Docker"
            onClick={() => setModal('docker')}
          />
          <div style={{ flex: 1 }} />
          <FooterButton
            label="⚙"
            title="Configuración"
            onClick={() => setModal('settings')}
          />
        </div>
      </div>

      {/* ── Modals ────────────────────────────────────────────────────────── */}
      {modal === 'add'      && <AddWorkspace />}
      {modal === 'edit'     && <EditWorkspace />}
      {modal === 'scan'     && <NetworkScan />}
      {modal === 'settings' && <Settings />}
      {modal === 'docker'   && <DockerSetupModal />}
    </>
  )
}
