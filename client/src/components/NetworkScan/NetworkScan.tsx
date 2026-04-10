import React, { useEffect, useState } from 'react'
import { useStore } from '../../lib/store'
import { scanNetwork, type DiscoveredServer } from '../../lib/scan'
import { generateId, pickCursorColor } from '../../lib/workspaces'

type ScanState = 'scanning' | 'done' | 'error'

export function NetworkScan() {
  const { addWorkspace, setModal, workspaces } = useStore()
  const [state,    setState]    = useState<ScanState>('scanning')
  const [results,  setResults]  = useState<DiscoveredServer[]>([])
  const [selected, setSelected] = useState<{ server: DiscoveredServer; ws: string } | null>(null)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error,    setError]    = useState<string | null>(null)
  const [connecting, setConnecting] = useState(false)

  useEffect(() => {
    let cancelled = false
    scanNetwork()
      .then((r) => { if (!cancelled) { setResults(r); setState('done') } })
      .catch(() => { if (!cancelled) setState('error') })
    return () => { cancelled = true }
  }, [])

  const handleConnect = async () => {
    if (!selected || !username || !password) { setError('Completa los campos.'); return }
    setConnecting(true); setError(null)
    try {
      const res = await fetch(`${selected.server.url}/api/auth/login`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ username, password }),
      })
      let token: string | undefined
      if (res.ok) { token = (await res.json()).token }
      addWorkspace({
        id:            generateId(),
        name:          `${selected.ws} · ${selected.server.name}`,
        serverUrl:     selected.server.url,
        workspaceName: selected.ws,
        username,
        token,
        certFingerprint: selected.server.certFingerprint,
        status:          token ? 'connected' : 'offline',
        lastSeen:        token ? new Date().toISOString() : undefined,
        cursorColor:     pickCursorColor(workspaces.length),
      })
      setModal(null)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Error de conexión.')
    } finally {
      setConnecting(false)
    }
  }

  return (
    <div style={overlayStyle} onClick={() => setModal(null)}>
      <div style={panelStyle} onClick={(e) => e.stopPropagation()}>

        {/* Header */}
        <div style={headerStyle}>
          <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--fg)' }}>
            Escanear red
          </span>
          <button onClick={() => setModal(null)} style={closeBtnStyle}>✕</button>
        </div>

        <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px', maxHeight: '420px', overflowY: 'auto' }}>

          {/* Scanning spinner */}
          {state === 'scanning' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', color: 'var(--fg-muted)', fontSize: '12px' }}>
              <span style={{ animation: 'spin 1s linear infinite', display: 'inline-block' }}>◌</span>
              Buscando servidores tsuki en la red local…
            </div>
          )}

          {state === 'error' && (
            <div style={{ fontSize: '12px', color: 'var(--err)' }}>
              No se pudo completar el escaneo. Verifica la red.
            </div>
          )}

          {state === 'done' && results.length === 0 && (
            <div style={{ fontSize: '12px', color: 'var(--fg-muted)', textAlign: 'center', padding: '24px 0' }}>
              No se encontraron servidores en la red local.
            </div>
          )}

          {/* Results */}
          {results.map((server) => (
            <div key={server.url}>
              <div style={{ fontSize: '10px', fontWeight: 600, color: 'var(--fg-faint)', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: '6px' }}>
                {server.name}
                <span style={{ fontFamily: 'var(--font-mono)', marginLeft: '6px', textTransform: 'none', letterSpacing: 0 }}>
                  {server.url.replace('https://', '')}
                </span>
              </div>
              {server.workspaces.map((ws) => (
                <button
                  key={ws}
                  onClick={() => setSelected({ server, ws })}
                  style={{
                    width:        '100%',
                    display:      'flex',
                    alignItems:   'center',
                    gap:          '8px',
                    padding:      '7px 10px',
                    marginBottom: '3px',
                    background:   selected?.ws === ws && selected?.server === server ? 'var(--active)' : 'var(--surface)',
                    border:       `1px solid ${selected?.ws === ws && selected?.server === server ? 'var(--active-border)' : 'var(--border)'}`,
                    borderRadius: '5px',
                    cursor:       'pointer',
                    color:        'var(--fg-muted)',
                    fontSize:     '12px',
                    textAlign:    'left',
                    transition:   'background 100ms, border-color 100ms',
                  }}
                >
                  <span style={{ fontSize: '8px', color: 'var(--fg-faint)' }}>▶</span>
                  {ws}
                </button>
              ))}
            </div>
          ))}

          {/* Credential form when a workspace is selected */}
          {selected && (
            <>
              <div style={{ height: '1px', background: 'var(--border-subtle)' }} />
              <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--fg-muted)' }}>
                Acceder a <em style={{ fontStyle: 'normal', color: 'var(--fg)' }}>{selected.ws}</em>
              </div>
              {[
                { label: 'Usuario',     key: 'username', value: username, setter: setUsername, type: 'text' },
                { label: 'Contraseña',  key: 'password', value: password, setter: setPassword, type: 'password' },
              ].map((f) => (
                <div key={f.key}>
                  <label style={labelStyle}>{f.label}</label>
                  <input
                    type={f.type}
                    value={f.value}
                    onChange={(e) => f.setter(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && handleConnect()}
                    style={inputStyle}
                    autoComplete="off"
                  />
                </div>
              ))}
              {error && <div style={{ fontSize: '11px', color: 'var(--err)' }}>{error}</div>}
            </>
          )}
        </div>

        {/* Footer */}
        <div style={footerStyle}>
          <button onClick={() => setModal(null)} style={btnOutline}>Cerrar</button>
          {selected && (
            <button onClick={handleConnect} disabled={connecting} style={btnSolid}>
              {connecting ? 'Conectando…' : 'Conectar'}
            </button>
          )}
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
  borderRadius: '8px', width: '380px', maxHeight: '80vh',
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
const labelStyle: React.CSSProperties = {
  display: 'block', fontSize: '11px', fontWeight: 500,
  color: 'var(--fg-muted)', marginBottom: '5px',
}
const inputStyle: React.CSSProperties = {
  width: '100%', boxSizing: 'border-box',
  background: 'var(--surface)', border: '1px solid var(--border)',
  borderRadius: '5px', color: 'var(--fg)', fontSize: '12px',
  fontFamily: 'var(--font-sans)', padding: '7px 10px', outline: 'none',
}
const footerStyle: React.CSSProperties = {
  display: 'flex', justifyContent: 'flex-end', gap: '8px',
  padding: '12px 16px', borderTop: '1px solid var(--border-subtle)',
}
const btnBase: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', padding: '6px 14px',
  fontSize: '12px', fontWeight: 500, borderRadius: '5px',
  cursor: 'pointer', border: '1px solid transparent', transition: 'opacity 120ms',
}
const btnSolid: React.CSSProperties  = { ...btnBase, background: 'var(--fg)', color: 'var(--accent-inv)' }
const btnOutline: React.CSSProperties = { ...btnBase, background: 'transparent', border: '1px solid var(--border)', color: 'var(--fg-muted)' }