import React, { useState } from 'react'
import { useStore } from '../../lib/store'
import { checkNow } from '../../lib/health'

export function EditWorkspace() {
  const { workspaces, editTargetId, setModal, updateWorkspace } = useStore()
  const ws = workspaces.find((w) => w.id === editTargetId)

  const [form, setForm] = useState({
    serverUrl:     ws?.serverUrl     ?? '',
    workspaceName: ws?.workspaceName ?? '',
    username:      ws?.username      ?? '',
    password:      '',   // blank = no change
  })
  const [saving, setSaving] = useState(false)
  const [error,  setError]  = useState<string | null>(null)

  if (!ws) return null

  async function handleSave() {
    if (!ws) return
    const { serverUrl, workspaceName, username, password } = form
    if (!serverUrl || !workspaceName || !username) {
      setError('URL, workspace y usuario son obligatorios.')
      return
    }
    setSaving(true)
    setError(null)

    let token: string | undefined = ws.token

    // Si se cambió la contraseña, reautenticar
    if (password) {
      try {
        const res = await fetch(`${serverUrl}/api/auth/login`, {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({ username, password }),
        })
        if (res.ok) {
          const data = await res.json() as { token?: string }
          token = data.token
        } else {
          setError('Credenciales incorrectas.')
          setSaving(false)
          return
        }
      } catch {
        setError('No se pudo conectar con el servidor.')
        setSaving(false)
        return
      }
    }

    updateWorkspace(ws.id, {
      serverUrl,
      workspaceName,
      username,
      name:   `${workspaceName} · ${serverUrl.replace(/https?:\/\//, '')}`,
      token,
      status: token ? 'connecting' : 'offline',
    })

    setModal(null)
    if (token) checkNow(ws.id)
  }

  const fields = [
    { label: 'URL del servidor', key: 'serverUrl',     placeholder: 'https://192.168.1.50:7780' },
    { label: 'Workspace',        key: 'workspaceName', placeholder: 'firmware-equipo-a' },
    { label: 'Usuario',          key: 'username',      placeholder: 'alice' },
    { label: 'Nueva contraseña', key: 'password',      type: 'password', placeholder: 'Dejar vacío para mantener' },
  ]

  return (
    <div style={overlayStyle} onClick={() => setModal(null)}>
      <div style={panelStyle} onClick={(e) => e.stopPropagation()}>

        <div style={headerStyle}>
          <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--fg)' }}>
            Editar workspace
          </span>
          <button onClick={() => setModal(null)} style={closeBtnStyle}>✕</button>
        </div>

        <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {fields.map((f) => (
            <div key={f.key}>
              <label style={labelStyle}>{f.label}</label>
              <input
                type={f.type ?? 'text'}
                value={form[f.key as keyof typeof form]}
                placeholder={f.placeholder}
                onChange={(e) => setForm((p) => ({ ...p, [f.key]: e.target.value }))}
                onKeyDown={(e) => e.key === 'Enter' && handleSave()}
                style={inputStyle}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
          ))}

          {/* Token status */}
          <div style={{ fontSize: '10px', color: 'var(--fg-faint)' }}>
            Token actual: {ws.token
              ? <span style={{ color: 'var(--ok)' }}>configurado</span>
              : <span style={{ color: 'var(--warn)' }}>no configurado</span>
            }
          </div>

          {error && (
            <div style={{ fontSize: '11px', color: 'var(--err)' }}>{error}</div>
          )}
        </div>

        <div style={footerStyle}>
          <button onClick={() => setModal(null)} style={btnOutline}>Cancelar</button>
          <button onClick={handleSave} disabled={saving} style={btnSolid}>
            {saving ? 'Guardando…' : 'Guardar'}
          </button>
        </div>
      </div>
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
  borderRadius: '8px', width: '340px',
  boxShadow: '0 24px 64px rgba(0,0,0,0.5)', animation: 'fadeUp 180ms ease',
  overflow: 'hidden',
}
const headerStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
  padding: '12px 16px', borderBottom: '1px solid var(--border-subtle)',
}
const closeBtnStyle: React.CSSProperties = {
  background: 'transparent', border: 'none', color: 'var(--fg-faint)',
  cursor: 'pointer', fontSize: '12px', padding: '2px 4px', borderRadius: '3px',
}
const labelStyle: React.CSSProperties = {
  display: 'block', fontSize: '11px', fontWeight: 500,
  color: 'var(--fg-muted)', marginBottom: '5px',
}
const inputStyle: React.CSSProperties = {
  width: '100%', boxSizing: 'border-box' as const,
  background: 'var(--surface)', border: '1px solid var(--border)',
  borderRadius: '5px', color: 'var(--fg)', fontSize: '12px',
  fontFamily: 'var(--font-sans)', padding: '7px 10px', outline: 'none',
}
const footerStyle: React.CSSProperties = {
  display: 'flex', justifyContent: 'flex-end', gap: '8px',
  padding: '12px 16px', borderTop: '1px solid var(--border-subtle)',
}
const btnBase: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: '6px',
  padding: '6px 14px', fontSize: '12px', fontWeight: 500,
  borderRadius: '5px', cursor: 'pointer', border: '1px solid transparent',
  transition: 'opacity 120ms',
}
const btnSolid: React.CSSProperties = {
  ...btnBase, background: 'var(--fg)', color: 'var(--accent-inv)', border: 'none',
}
const btnOutline: React.CSSProperties = {
  ...btnBase, background: 'transparent', border: '1px solid var(--border)', color: 'var(--fg-muted)',
}
