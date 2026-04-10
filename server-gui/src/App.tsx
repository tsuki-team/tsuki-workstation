import React, { useEffect, useState } from 'react'
import { isTauri, getDefaultDaemonPath, pathExists, startDaemon, stopDaemon } from './lib/tauri'
import { AppShell }      from './components/AppShell/AppShell'
import { WorkspaceGrid } from './components/WorkspaceGrid/WorkspaceGrid'
import { SetupWizard }   from './components/SetupWizard/SetupWizard'
import { UserManager }   from './components/UserManager/UserManager'
import { License }       from './components/License/License'
import { Settings }      from './components/Settings/Settings'
import { AuditLog }      from './components/AuditLog/AuditLog'
import { WorkspaceLogs } from './components/WorkspaceLogs/WorkspaceLogs'
import { Stats }         from './components/Stats/Stats'
import { ImagesPanel } from './components/Images/ImagesPanel'
import { useStore }      from './lib/store'
import { getMe, getToken, setToken, getSetupStatus } from './lib/api'

// ── ErrorBoundary ─────────────────────────────────────────────────────────────
// Catches any rendering crash so the app never shows a fully blank/black screen.
class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { error: null }
  }
  static getDerivedStateFromError(e: Error) { return { error: e } }
  render() {
    if (this.state.error) {
      return (
        <div style={{
          height: '100vh', display: 'flex', flexDirection: 'column',
          alignItems: 'center', justifyContent: 'center', gap: 16,
          background: 'var(--surface, #0a0a0a)', color: 'var(--fg, #ededed)',
          fontFamily: 'IBM Plex Sans, system-ui, sans-serif', padding: 32,
        }}>
          <div style={{ fontSize: 32 }}>⚠</div>
          <div style={{ fontSize: 16, fontWeight: 600 }}>Error de renderizado</div>
          <pre style={{
            fontSize: 11, color: 'var(--fg-muted, #8c8c8c)',
            background: 'var(--surface-2, #171717)', borderRadius: 8,
            padding: '12px 16px', maxWidth: 540, overflow: 'auto',
            border: '1px solid var(--border, #242424)', whiteSpace: 'pre-wrap',
          }}>
            {this.state.error.message}
          </pre>
          <button
            onClick={() => this.setState({ error: null })}
            style={{
              background: 'var(--fg, #ededed)', color: 'var(--surface, #0a0a0a)',
              border: 'none', borderRadius: 6, padding: '8px 20px',
              fontWeight: 600, fontSize: 13, cursor: 'pointer',
            }}
          >
            Reintentar
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

// ── App ───────────────────────────────────────────────────────────────────────
export default function App() {
  const { setupComplete, activeSection, setCurrentUser, setSetupComplete } = useStore()
  // Key bumped when setup completes to guarantee a fresh mount of AppShell.
  const [shellKey, setShellKey] = useState(0)

  useEffect(() => {
    async function ensureDaemon() {
      if (!isTauri) return

      // Comprueba HTTP real, no solo TCP. Si el daemon responde correctamente
      // no hace nada. Si falla (daemon caído, versión vieja, error CORS, etc.)
      // para el subprocess anterior y arranca el binario actualizado.
      const httpOk = await getSetupStatus().then(() => true).catch(() => false)
      if (httpOk) return

      const binPath = await getDefaultDaemonPath()
      if (!await pathExists(binPath)) return

      // Parar subprocess anterior antes de arrancar el nuevo binario
      await stopDaemon().catch(() => {})
      await new Promise(r => setTimeout(r, 600))

      await startDaemon(binPath, 7780).catch(() => {})
      for (let i = 0; i < 10; i++) {
        await new Promise(r => setTimeout(r, 500))
        if (await getSetupStatus().then(() => true).catch(() => false)) break
      }
    }

    async function init() {
      // 0. Asegurarse de que el daemon está up antes de cualquier llamada HTTP.
      await ensureDaemon()

      // 1. Comprobar primero si el servidor necesita configuración inicial.
      //    Esto garantiza que el wizard aparece siempre en el primer arranque,
      //    incluso si hay un token guardado de una sesión parcial o de desarrollo.
      try {
        const { needs_setup } = await getSetupStatus()
        if (needs_setup) {
          setToken(null)
          return  // setupComplete queda false → se renderiza <SetupWizard />
        }
      } catch {
        return  // Daemon no disponible → wizard (SetupWizard tiene su propio poll)
      }

      // 2. Servidor ya configurado → intentar restaurar sesión desde token guardado
      if (!getToken()) return  // sin token → wizard en modo login

      try {
        const u = await getMe()
        setCurrentUser(u)
        setSetupComplete(true)
      } catch {
        setToken(null)
      }
    }

    init()
  }, []) // eslint-disable-line

  if (!setupComplete) {
    return (
      <SetupWizard onComplete={() => setShellKey(k => k + 1)} />
    )
  }

  const section = (() => {
    switch (activeSection) {
      case 'users':    return <UserManager />
      case 'license':  return <License />
      case 'settings': return <Settings />
      case 'audit':    return <AuditLog />
      case 'logs':     return <WorkspaceLogs />
      case 'stats':    return <Stats />
      case 'images':   return <ImagesPanel />
      default:         return <WorkspaceGrid />
    }
  })()

  return (
    <ErrorBoundary key={shellKey}>
      <AppShell>{section}</AppShell>
    </ErrorBoundary>
  )
}