import React, { useState } from 'react'
import { useStore } from '../../lib/store'
import { DockerBuildPanel } from './DockerBuildPanel'

// ─────────────────────────────────────────────────────────────────────────────
//  DockerSetupModal
//
//  Pantalla de entrada para el build de imagen Docker.
//  Permite seleccionar a qué servidor lanzar el build.
//  Si hay workspaces guardados con token los muestra como opción;
//  también permite introducir URL y token manualmente.
// ─────────────────────────────────────────────────────────────────────────────

export function DockerSetupModal() {
  const { workspaces, setModal } = useStore()
  const close = () => setModal(null)

  // Servidores únicos con token disponible
  const servers = Array.from(
    new Map(
      workspaces
        .filter((w) => w.token)
        .map((w) => [w.serverUrl, w])
    ).values()
  )

  const [selectedUrl,   setSelectedUrl]   = useState(servers[0]?.serverUrl ?? '')
  const [selectedToken, setSelectedToken] = useState(servers[0]?.token     ?? '')
  const [manualUrl,     setManualUrl]     = useState('')
  const [manualToken,   setManualToken]   = useState('')
  const [useManual,     setUseManual]     = useState(servers.length === 0)
  const [showBuild,     setShowBuild]     = useState(false)

  const finalUrl   = useManual ? manualUrl   : selectedUrl
  const finalToken = useManual ? manualToken : selectedToken

  const canBuild = finalUrl.trim() !== '' && finalToken.trim() !== ''

  if (showBuild && canBuild) {
    return (
      <DockerBuildPanel
        serverUrl={finalUrl.trim()}
        token={finalToken.trim()}
        onClose={close}
      />
    )
  }

  return (
    <div style={overlayStyle} onClick={close}>
      <div style={panelStyle} onClick={(e) => e.stopPropagation()}>

        {/* Header */}
        <div style={headerStyle}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span style={{
              fontSize: '15px', lineHeight: 1,
              filter: 'drop-shadow(0 0 4px var(--accent))',
            }}>🐳</span>
            <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--fg)' }}>
              Imagen Docker del workspace
            </span>
          </div>
          <button onClick={close} style={closeBtnStyle}>✕</button>
        </div>

        {/* Body */}
        <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>

          <p style={{ margin: 0, fontSize: '12px', color: 'var(--fg-muted)', lineHeight: 1.6 }}>
            La imagen <code style={codeStyle}>tsuki/workspace:latest</code> no existe en el
            servidor. Selecciona el servidor donde construirla y pulsa{' '}
            <strong>Construir imagen</strong>.
          </p>

          {/* Selector de servidor */}
          {servers.length > 0 && (
            <>
              <div style={fieldGroupStyle}>
                <label style={labelStyle}>Servidor</label>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  {servers.map((ws) => (
                    <label key={ws.serverUrl} style={{
                      display: 'flex', alignItems: 'center', gap: '8px',
                      padding: '7px 10px',
                      borderRadius: '5px',
                      border: `1px solid ${!useManual && selectedUrl === ws.serverUrl
                        ? 'var(--accent)' : 'var(--border)'}`,
                      background: !useManual && selectedUrl === ws.serverUrl
                        ? 'color-mix(in srgb, var(--accent) 8%, var(--surface))'
                        : 'var(--surface)',
                      cursor: 'pointer',
                      transition: 'border-color 120ms, background 120ms',
                    }}>
                      <input
                        type="radio"
                        name="server"
                        checked={!useManual && selectedUrl === ws.serverUrl}
                        onChange={() => {
                          setUseManual(false)
                          setSelectedUrl(ws.serverUrl)
                          setSelectedToken(ws.token ?? '')
                        }}
                        style={{ accentColor: 'var(--accent)', flexShrink: 0 }}
                      />
                      <div>
                        <div style={{ fontSize: '12px', fontWeight: 500, color: 'var(--fg)' }}>
                          {ws.serverUrl}
                        </div>
                        <div style={{ fontSize: '10px', color: 'var(--fg-faint)' }}>
                          autenticado como {ws.username}
                        </div>
                      </div>
                    </label>
                  ))}

                  {/* Opción: manual */}
                  <label style={{
                    display: 'flex', alignItems: 'center', gap: '8px',
                    padding: '7px 10px', borderRadius: '5px',
                    border: `1px solid ${useManual ? 'var(--accent)' : 'var(--border)'}`,
                    background: useManual
                      ? 'color-mix(in srgb, var(--accent) 8%, var(--surface))'
                      : 'var(--surface)',
                    cursor: 'pointer',
                    transition: 'border-color 120ms, background 120ms',
                  }}>
                    <input
                      type="radio"
                      name="server"
                      checked={useManual}
                      onChange={() => setUseManual(true)}
                      style={{ accentColor: 'var(--accent)', flexShrink: 0 }}
                    />
                    <span style={{ fontSize: '12px', color: 'var(--fg-muted)' }}>
                      Otro servidor…
                    </span>
                  </label>
                </div>
              </div>
            </>
          )}

          {/* Campos manuales */}
          {useManual && (
            <div style={fieldGroupStyle}>
              <label style={labelStyle}>URL del daemon</label>
              <input
                type="text"
                value={manualUrl}
                onChange={(e) => setManualUrl(e.target.value)}
                placeholder="http://localhost:7070"
                style={inputStyle}
              />
              <label style={{ ...labelStyle, marginTop: '8px' }}>Token admin</label>
              <input
                type="password"
                value={manualToken}
                onChange={(e) => setManualToken(e.target.value)}
                placeholder="eyJ..."
                style={inputStyle}
              />
            </div>
          )}

          {/* Nota informativa */}
          <div style={{
            padding: '10px 12px',
            borderRadius: '6px',
            background: 'var(--surface)',
            border: '1px solid var(--border-subtle)',
            fontSize: '11px',
            color: 'var(--fg-faint)',
            lineHeight: 1.6,
          }}>
            El build se ejecuta en el servidor (no en tu equipo). Requiere
            Docker Engine disponible en el host y acceso de administrador.
            Tarda entre 5 y 15 minutos la primera vez.
          </div>
        </div>

        {/* Footer */}
        <div style={footerStyle}>
          <button onClick={close} style={btnGhostStyle}>Cancelar</button>
          <div style={{ flex: 1 }} />
          <button
            disabled={!canBuild}
            onClick={() => setShowBuild(true)}
            style={{
              ...btnPrimaryStyle,
              opacity: canBuild ? 1 : 0.4,
              cursor: canBuild ? 'pointer' : 'not-allowed',
            }}
          >
            Construir imagen →
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Styles ────────────────────────────────────────────────────────────────────

const overlayStyle: React.CSSProperties = {
  position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)',
  display: 'flex', alignItems: 'center', justifyContent: 'center',
  zIndex: 600, animation: 'fadeIn 120ms ease',
}
const panelStyle: React.CSSProperties = {
  background: 'var(--surface-2)', border: '1px solid var(--border)',
  borderRadius: '10px', width: '420px', maxWidth: 'calc(100vw - 32px)',
  maxHeight: '90vh', boxShadow: '0 32px 80px rgba(0,0,0,0.6)',
  animation: 'fadeUp 180ms ease', display: 'flex', flexDirection: 'column',
  overflow: 'hidden',
}
const headerStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
  padding: '12px 16px', borderBottom: '1px solid var(--border-subtle)', flexShrink: 0,
}
const footerStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: '8px',
  padding: '12px 16px', borderTop: '1px solid var(--border-subtle)', flexShrink: 0,
}
const fieldGroupStyle: React.CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: '6px',
}
const labelStyle: React.CSSProperties = {
  fontSize: '10px', fontWeight: 600, color: 'var(--fg-faint)',
  textTransform: 'uppercase', letterSpacing: '0.07em',
}
const inputStyle: React.CSSProperties = {
  background: 'var(--surface)', border: '1px solid var(--border)',
  borderRadius: '5px', color: 'var(--fg)', fontSize: '12px',
  padding: '7px 10px', outline: 'none', fontFamily: 'var(--font-sans)',
  width: '100%', boxSizing: 'border-box',
}
const codeStyle: React.CSSProperties = {
  fontSize: '11px', background: 'var(--surface-4)',
  padding: '1px 5px', borderRadius: '3px',
}
const closeBtnStyle: React.CSSProperties = {
  background: 'transparent', border: 'none', color: 'var(--fg-faint)',
  cursor: 'pointer', fontSize: '12px', padding: '2px 4px',
}
const btnGhostStyle: React.CSSProperties = {
  padding: '7px 14px', fontSize: '12px', background: 'transparent',
  color: 'var(--fg-muted)', border: '1px solid var(--border)',
  borderRadius: '5px', cursor: 'pointer',
}
const btnPrimaryStyle: React.CSSProperties = {
  padding: '7px 16px', fontSize: '12px', fontWeight: 500,
  background: 'var(--fg)', color: 'var(--accent-inv)',
  border: 'none', borderRadius: '5px',
}
