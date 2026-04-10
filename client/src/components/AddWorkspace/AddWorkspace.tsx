import React, { useState } from 'react'
import { useStore } from '../../lib/store'
import { generateId, pickCursorColor } from '../../lib/workspaces'

interface Field {
  label:       string
  key:         string
  type?:       string
  placeholder: string
  mono?:       boolean
}

const FIELDS: Field[] = [
  { label: 'URL del servidor', key: 'serverUrl',     placeholder: 'https://192.168.1.50:7780' },
  { label: 'Workspace',        key: 'workspaceName', placeholder: 'firmware-equipo-a'          },
  { label: 'Usuario',          key: 'username',      placeholder: 'alice'                      },
  { label: 'Contraseña',       key: 'password',      type: 'password', placeholder: '••••••••' },
]

export function AddWorkspace() {
  const { addWorkspace, setModal, workspaces } = useStore()
  const [form, setForm] = useState<Record<string, string>>({
    serverUrl: '', workspaceName: '', username: '', password: '',
  })
  const [saving, setSaving] = useState(false)
  const [error,  setError]  = useState<string | null>(null)

  const handleSubmit = async () => {
    const { serverUrl, workspaceName, username, password } = form
    if (!serverUrl || !workspaceName || !username || !password) {
      setError('Todos los campos son obligatorios.')
      return
    }
    setSaving(true)
    setError(null)
    try {
      // Intentar login para verificar credenciales
      const res = await fetch(`${serverUrl}/api/auth/login`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ username, password }),
      })
      let token: string | undefined
      if (res.ok) {
        const data = await res.json()
        token = data.token
      }
      // Añadir workspace (incluso si offline — se reintentará al conectar)
      addWorkspace({
        id:            generateId(),
        name:          `${workspaceName} · ${serverUrl.replace(/https?:\/\//, '')}`,
        serverUrl,
        workspaceName,
        username,
        token,
        status:        token ? 'connected' : 'offline',
        lastSeen:      token ? new Date().toISOString() : undefined,
        cursorColor:   pickCursorColor(workspaces.length),
      })
      setModal(null)
    } catch {
      // Guardar de todos modos en estado offline
      addWorkspace({
        id:            generateId(),
        name:          `${workspaceName} · ${serverUrl.replace(/https?:\/\//, '')}`,
        serverUrl,
        workspaceName,
        username,
        status:        'offline',
        cursorColor:   pickCursorColor(workspaces.length),
      })
      setModal(null)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div style={overlayStyle} onClick={() => setModal(null)}>
      <div style={panelStyle} onClick={(e) => e.stopPropagation()}>

        {/* Header */}
        <div style={headerStyle}>
          <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--fg)' }}>
            Añadir workspace
          </span>
          <button onClick={() => setModal(null)} style={closeBtnStyle}>✕</button>
        </div>

        {/* Fields */}
        <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {FIELDS.map((f) => (
            <div key={f.key}>
              <label style={labelStyle}>{f.label}</label>
              <input
                type={f.type ?? 'text'}
                value={form[f.key] ?? ''}
                placeholder={f.placeholder}
                onChange={(e) => setForm((p) => ({ ...p, [f.key]: e.target.value }))}
                onKeyDown={(e) => e.key === 'Enter' && handleSubmit()}
                style={inputStyle(f.mono)}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
          ))}

          {error && (
            <div style={{ fontSize: '11px', color: 'var(--err)', marginTop: '-4px' }}>
              {error}
            </div>
          )}

          {/* Save hint */}
          <div style={{ fontSize: '10px', color: 'var(--fg-faint)', marginTop: '-4px' }}>
            Las credenciales se guardan cifradas en el keychain del sistema.
          </div>
        </div>

        {/* Footer */}
        <div style={footerStyle}>
          <button onClick={() => setModal(null)} style={btnOutline}>Cancelar</button>
          <button onClick={handleSubmit} disabled={saving} style={btnSolid}>
            {saving ? 'Conectando…' : 'Conectar'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Styles ────────────────────────────────────────────────────────────────────

const overlayStyle: React.CSSProperties = {
  position:       'fixed',
  inset:          0,
  background:     'rgba(0,0,0,0.55)',
  display:        'flex',
  alignItems:     'center',
  justifyContent: 'center',
  zIndex:         500,
  animation:      'fadeIn 120ms ease',
}

const panelStyle: React.CSSProperties = {
  background:    'var(--surface-2)',
  border:        '1px solid var(--border)',
  borderRadius:  '8px',
  width:         '340px',
  boxShadow:     '0 24px 64px rgba(0,0,0,0.5)',
  animation:     'fadeUp 180ms ease',
  overflow:      'hidden',
}

const headerStyle: React.CSSProperties = {
  display:        'flex',
  alignItems:     'center',
  justifyContent: 'space-between',
  padding:        '12px 16px',
  borderBottom:   '1px solid var(--border-subtle)',
}

const closeBtnStyle: React.CSSProperties = {
  background:  'transparent',
  border:      'none',
  color:       'var(--fg-faint)',
  cursor:      'pointer',
  fontSize:    '12px',
  padding:     '2px 4px',
  borderRadius: '3px',
}

const labelStyle: React.CSSProperties = {
  display:      'block',
  fontSize:     '11px',
  fontWeight:   500,
  color:        'var(--fg-muted)',
  marginBottom: '5px',
}

const inputStyle = (mono?: boolean): React.CSSProperties => ({
  width:        '100%',
  boxSizing:    'border-box',
  background:   'var(--surface)',
  border:       '1px solid var(--border)',
  borderRadius: '5px',
  color:        'var(--fg)',
  fontSize:     mono ? '11px' : '12px',
  fontFamily:   mono ? 'var(--font-mono)' : 'var(--font-sans)',
  padding:      '7px 10px',
  outline:      'none',
  transition:   'border-color 120ms',
})

const footerStyle: React.CSSProperties = {
  display:        'flex',
  justifyContent: 'flex-end',
  gap:            '8px',
  padding:        '12px 16px',
  borderTop:      '1px solid var(--border-subtle)',
}

const btnBase: React.CSSProperties = {
  display:      'inline-flex',
  alignItems:   'center',
  gap:          '6px',
  padding:      '6px 14px',
  fontSize:     '12px',
  fontWeight:   500,
  borderRadius: '5px',
  cursor:       'pointer',
  border:       '1px solid transparent',
  transition:   'opacity 120ms, background 120ms',
}

const btnSolid: React.CSSProperties = {
  ...btnBase,
  background: 'var(--fg)',
  color:      'var(--accent-inv)',
}

const btnOutline: React.CSSProperties = {
  ...btnBase,
  background:   'transparent',
  border:       '1px solid var(--border)',
  color:        'var(--fg-muted)',
}