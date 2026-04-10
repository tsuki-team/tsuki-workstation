import React, { useState } from 'react'
import type { SavedWorkspace } from '../../lib/store'
import { useStore } from '../../lib/store'
import { checkNow } from '../../lib/health'

interface Props {
  workspace: SavedWorkspace
  active:    boolean
  onSelect:  () => void
}

const STATUS_DOT: Record<SavedWorkspace['status'], { color: string; label: string }> = {
  connected:  { color: 'var(--ok)',      label: 'conectado'   },
  offline:    { color: 'var(--fg-faint)', label: 'offline'    },
  error:      { color: 'var(--err)',      label: 'error'      },
  connecting: { color: 'var(--warn)',     label: 'conectando' },
}

function fmtLastSeen(iso?: string): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    const now = Date.now()
    const diff = now - d.getTime()
    if (diff < 60_000)   return 'hace un momento'
    if (diff < 3_600_000) return `hace ${Math.floor(diff / 60_000)}min`
    if (diff < 86_400_000) return `hace ${Math.floor(diff / 3_600_000)}h`
    return d.toLocaleDateString('es', { day: 'numeric', month: 'short' })
  } catch { return '' }
}

export function WorkspaceItem({ workspace: ws, active, onSelect }: Props) {
  const { removeWorkspace, openEdit } = useStore()
  const [menuOpen, setMenuOpen] = useState(false)
  const dot = STATUS_DOT[ws.status]
  const lastSeen = fmtLastSeen(ws.lastSeen)

  return (
    <div
      className="ws-item"
      onClick={onSelect}
      style={{
        position: 'relative', display: 'flex', alignItems: 'center', gap: '8px',
        padding: '7px 10px', borderRadius: '5px', cursor: 'pointer',
        background: active ? 'var(--active)' : 'transparent',
        borderLeft: active ? '2px solid var(--active-border)' : '2px solid transparent',
        transition: 'background 120ms ease', userSelect: 'none',
      }}
      onMouseEnter={(e) => { if (!active) (e.currentTarget as HTMLDivElement).style.background = 'var(--hover)' }}
      onMouseLeave={(e) => { if (!active) (e.currentTarget as HTMLDivElement).style.background = 'transparent' }}
    >
      {/* Status dot */}
      <span style={{
        flexShrink: 0, width: '6px', height: '6px', borderRadius: '50%',
        background: dot.color,
        boxShadow: ws.status === 'connected' ? `0 0 5px ${dot.color}` : 'none',
        transition: 'background 200ms',
      }} />

      {/* Text */}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{
          fontSize: '12px', fontWeight: 500,
          color: active ? 'var(--fg)' : 'var(--fg-muted)',
          overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis',
          lineHeight: '1.3', transition: 'color 120ms',
        }}>
          {ws.workspaceName}
        </div>
        <div style={{
          fontSize: '10px', color: 'var(--fg-faint)',
          overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis',
          lineHeight: '1.3', marginTop: '1px',
        }}>
          {ws.username}
          {lastSeen && ws.status !== 'connecting'
            ? <span> · {ws.status === 'connected' ? 'en línea' : lastSeen}</span>
            : <span> · {dot.label}</span>
          }
        </div>
      </div>

      {/* Menu button */}
      <button
        onClick={(e) => { e.stopPropagation(); setMenuOpen((v) => !v) }}
        className="ws-item-menu-btn"
        title="Opciones"
        style={{
          flexShrink: 0, width: '18px', height: '18px', display: 'flex',
          alignItems: 'center', justifyContent: 'center',
          background: 'transparent', border: 'none', borderRadius: '3px',
          cursor: 'pointer', color: 'var(--fg-faint)', fontSize: '14px',
          lineHeight: 1, opacity: 0, transition: 'opacity 120ms, color 120ms',
        }}
      >
        ⋯
      </button>

      {/* Dropdown */}
      {menuOpen && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'absolute', right: '4px', top: '100%', zIndex: 200,
            background: 'var(--surface-2)', border: '1px solid var(--border)',
            borderRadius: '6px', padding: '4px 0', minWidth: '160px',
            boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
          }}
        >
          <DropItem label="Conectar" onClick={() => { onSelect(); setMenuOpen(false) }} />
          {(ws.status === 'offline' || ws.status === 'error') && (
            <DropItem label="Reconectar" onClick={() => { checkNow(ws.id); setMenuOpen(false) }} />
          )}
          <DropItem label="Editar" onClick={() => { openEdit(ws.id); setMenuOpen(false) }} />
          <div style={{ height: '1px', background: 'var(--border)', margin: '4px 0' }} />
          <DropItem label="Eliminar" danger onClick={() => { removeWorkspace(ws.id); setMenuOpen(false) }} />
        </div>
      )}

      <style>{`
        .ws-item-menu-btn { opacity: 0 }
        div:hover > .ws-item-menu-btn { opacity: 1 !important }
        .ws-item-menu-btn:hover { color: var(--fg) !important }
      `}</style>
    </div>
  )
}

function DropItem({ label, onClick, danger }: { label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button
      onClick={onClick}
      style={{
        width: '100%', display: 'flex', alignItems: 'center',
        padding: '5px 12px', background: 'transparent', border: 'none',
        cursor: 'pointer', fontSize: '11px',
        color: danger ? 'var(--err)' : 'var(--fg-muted)',
        textAlign: 'left', transition: 'background 80ms, color 80ms',
      }}
      onMouseEnter={(e) => {
        const el = e.currentTarget as HTMLButtonElement
        el.style.background = danger ? 'color-mix(in srgb, var(--err) 10%, transparent)' : 'var(--hover)'
        el.style.color = danger ? 'var(--err)' : 'var(--fg)'
      }}
      onMouseLeave={(e) => {
        const el = e.currentTarget as HTMLButtonElement
        el.style.background = 'transparent'
        el.style.color = danger ? 'var(--err)' : 'var(--fg-muted)'
      }}
    >
      {label}
    </button>
  )
}
