'use client'
import { useStore } from '@/lib/store'
import { useEffect, useState } from 'react'
import dynamic from 'next/dynamic'
import { ContextMenuProvider } from '@/components/shared/ContextMenu'
import SplashScreen from '@/components/screens/SplashScreen'
import OnboardingModal from '@/components/other/OnboardingModal'
import WhatsNewModal from '@/components/other/WhatsNewModal'
import ErrorBoundary from '@/components/shared/ErrorBoundary'
import { IS_WEB, setSessionToken, getSessionToken, idePath } from '@/lib/web-adapter'
import { applyTheme } from '@/lib/themes'
import type { ChangelogEntry } from '@/components/other/WhatsNewModal'

const WelcomeScreen  = dynamic(() => import('@/components/screens/WelcomeScreen'),  { ssr: false })
const IdeScreen      = dynamic(() => import('@/components/screens/IdeScreen'),      { ssr: false })
const SettingsScreen = dynamic(() => import('@/components/screens/SettingsScreen'), { ssr: false })
const DocsScreen     = dynamic(() => import('@/components/docs/DocsScreen'),     { ssr: false })
const LoginScreen    = dynamic(() => import('@/components/screens/LoginScreen'),  { ssr: false })
const FirstTimeSetupModal = dynamic(() => import('@/components/screens/FirstTimeSetupModal'), { ssr: false })

// ─────────────────────────────────────────────────────────────────────────────
//  LocalStorage keys
// ─────────────────────────────────────────────────────────────────────────────

const LS_ONBOARDING_DONE    = 'tsuki-onboarding-done'
const LS_ONBOARDING_VERSION = 'tsuki-onboarding-version'
const LS_WHATS_NEW_SEEN     = 'tsuki-whats-new-seen'

// ─────────────────────────────────────────────────────────────────────────────
//  Semver helpers
// ─────────────────────────────────────────────────────────────────────────────

function parseSemver(v: string): [number, number, number] {
  const [ma, mi, pa] = (v ?? '0.0.0').replace(/^v/, '').split('.').map(Number)
  return [ma || 0, mi || 0, pa || 0]
}

function semverGt(a: string, b: string): boolean {
  const [aMa, aMi, aPa] = parseSemver(a)
  const [bMa, bMi, bPa] = parseSemver(b)
  if (bMa !== aMa) return bMa > aMa
  if (bMi !== aMi) return bMi > aMi
  return bPa > aPa
}

// ─────────────────────────────────────────────────────────────────────────────
//  Page
// ─────────────────────────────────────────────────────────────────────────────

export default function Page() {
  const screen   = useStore(s => s.screen)
  const settings = useStore(s => s.settings)

  const [splashReady, setSplashReady] = useState(false)
  const [showSplash,  setShowSplash]  = useState(!IS_WEB) // skip splash in web mode

  // Onboarding (desktop only)
  const [showOnboard,    setShowOnboard]    = useState(false)
  const [onboardMode,    setOnboardMode]    = useState<'first-run'|'update'>('first-run')
  const [onboardVersion, setOnboardVersion] = useState<string|undefined>(undefined)

  // What's New (desktop only)
  const [showWhatsNew,    setShowWhatsNew]    = useState(false)
  const [whatsNewVersion, setWhatsNewVersion] = useState('')
  const [whatsNewEntries, setWhatsNewEntries] = useState<ChangelogEntry[]>([])

  // Web auth
  const [authChecked,   setAuthChecked]   = useState(!IS_WEB)
  const [authed,        setAuthed]        = useState(!IS_WEB)
  const [currentUser,   setCurrentUser]   = useState('')
  const [showRelogin,   setShowRelogin]   = useState(false)
  const [showFirstSetup, setShowFirstSetup] = useState(false)

  // ── Web: check existing session ──
  useEffect(() => {
    if (!IS_WEB) return
    ;(async () => {
      try {
        const res = await fetch('/api/auth/me')
        if (res.ok) {
          const body = await res.json() as { username: string; token?: string }
          if (body.token) setSessionToken(body.token)
          setCurrentUser(body.username)
          setAuthed(true)
        } else {
          setAuthed(false)
        }
      } catch {
        setAuthed(false)
      } finally {
        setAuthChecked(true)
      }
    })()
  }, [])

  // ── Web: listen for session expiry ──
  useEffect(() => {
    if (!IS_WEB) return
    const handler = () => setShowRelogin(true)
    window.addEventListener('tsuki:session-expired', handler)
    return () => window.removeEventListener('tsuki:session-expired', handler)
  }, [])

  // ── Load persisted settings ──
  useEffect(() => {
    if (IS_WEB && !authed) return
    import('@/lib/tauri').then(async ({ loadSettings, installDebugLogger }) => {
      try {
        const raw   = await loadSettings()
        const saved = JSON.parse(raw)
        if (saved && typeof saved === 'object' && Object.keys(saved).length > 0) {
          useStore.setState(s => ({ settings: { ...s.settings, ...saved } }))
          if (saved.debugMode === true) installDebugLogger()
        }
      } catch { /* ignore — use defaults */ }
    })
  }, [authed])

  // ── Splash countdown (desktop only) ──
  useEffect(() => {
    if (IS_WEB) return
    const t = setTimeout(() => setSplashReady(true), 900)
    return () => clearTimeout(t)
  }, [])

  // ── Web: go directly to IDE once authed ──
  // On page refresh the user is authed but no project was loaded yet → load it now.
  // On normal login this path is handled by handleLoginSuccess → loadUserPresetAndProject.
  useEffect(() => {
    if (!IS_WEB || !authed) return
    if (screen === 'welcome') {
      loadWebProject().finally(() => useStore.setState({ screen: 'ide' }))
    }
  }, [authed]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Web: file-system watch (/ws/files → refreshTree on any change) ──
  useEffect(() => {
    if (!IS_WEB || !authed) return
    let ws: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let refreshTimer: ReturnType<typeof setTimeout> | null = null
    let stopped = false

    function connect() {
      if (stopped) return
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      const path  = idePath('/ws/files')
      ws = new WebSocket(`${proto}//${window.location.host}${path}`)
      ws.onmessage = () => {
        // Debounce: batch rapid bursts (e.g. a `go get` writing many files at once)
        clearTimeout(refreshTimer!)
        refreshTimer = setTimeout(() => { useStore.getState().refreshTree() }, 300)
      }
      ws.onclose = () => {
        if (!stopped) reconnectTimer = setTimeout(connect, 4000)
      }
    }

    connect()

    return () => {
      stopped = true
      clearTimeout(reconnectTimer!)
      clearTimeout(refreshTimer!)
      ws?.close()
    }
  }, [authed]) // eslint-disable-line

  // ── Called once the splash finishes (desktop only) ──
  function handleSplashDone() {
    setShowSplash(false)
    try {
      const lsOnboard  = localStorage.getItem(LS_ONBOARDING_DONE)
      const lsVersion  = localStorage.getItem(LS_ONBOARDING_VERSION) ?? '0.0.0'
      const lsWhatsNew = localStorage.getItem(LS_WHATS_NEW_SEEN) ?? '0.0.0'

      if (!lsOnboard) { setOnboardMode('first-run'); setShowOnboard(true); return }

      const forcedV = settings.forcedOnboardingVersion
      if (forcedV && semverGt(lsVersion, forcedV)) {
        setOnboardMode('update'); setOnboardVersion(forcedV); setShowOnboard(true); return
      }
      checkWhatsNew(lsWhatsNew)
    } catch { /* private browsing */ }
  }

  function checkWhatsNew(lastSeenWhatsNew: string) {
    try {
      const wnVersion   = settings.whatsNewVersion
      const wnChangelog = settings.whatsNewChangelog
      if (wnVersion && wnChangelog && semverGt(lastSeenWhatsNew, wnVersion)) {
        try {
          const parsed: ChangelogEntry[] = JSON.parse(wnChangelog)
          if (Array.isArray(parsed) && parsed.length > 0) {
            setWhatsNewVersion(wnVersion); setWhatsNewEntries(parsed); setShowWhatsNew(true)
          }
        } catch {}
      }
    } catch {}
  }

  function handleOnboardingClose() {
    setShowOnboard(false)
    try {
      localStorage.setItem(LS_ONBOARDING_DONE, '1')
      const v = onboardVersion ?? settings.whatsNewVersion ?? '0.0.0'
      localStorage.setItem(LS_ONBOARDING_VERSION, v)
    } catch {}
    if (onboardMode === 'update') {
      const lsWhatsNew = (() => { try { return localStorage.getItem(LS_WHATS_NEW_SEEN) ?? '0.0.0' } catch { return '0.0.0' } })()
      checkWhatsNew(lsWhatsNew)
    }
  }

  function handleWhatsNewClose() {
    setShowWhatsNew(false)
    try { localStorage.setItem(LS_WHATS_NEW_SEEN, whatsNewVersion) } catch {}
  }

  function handleLoginSuccess(username: string) {
    setCurrentUser(username)
    setAuthed(true)
    setShowRelogin(false)
    if (IS_WEB) {
      loadUserPresetAndProject(username)
    } else {
      useStore.setState({ screen: 'ide' })
    }
  }

  async function loadUserPresetAndProject(uname: string) {
    try {
      const headers: Record<string, string> = {}
      const tok = getSessionToken()
      if (tok) headers['Authorization'] = `Bearer ${tok}`

      const presetRes = await fetch(idePath('/internal/prefs/user-preset'), { headers })

      if (!presetRes.ok || presetRes.status === 404) {
        setShowFirstSetup(true)
        return
      }

      const presetBody = await presetRes.json() as { value?: Record<string, unknown> }
      const preset = presetBody.value

      if (!preset || Object.keys(preset).length === 0) {
        setShowFirstSetup(true)
        return
      }

      useStore.setState(s => ({
        settings: {
          ...s.settings,
          ...(typeof preset.ideTheme     === 'string'  ? { ideTheme: preset.ideTheme }       : {}),
          ...(typeof preset.syntaxTheme  === 'string'  ? { syntaxTheme: preset.syntaxTheme } : {}),
          ...(typeof preset.fontSize     === 'number'  ? { fontSize: preset.fontSize }       : {}),
          ...(typeof preset.language     === 'string'  ? { language: preset.language as 'en' | 'es' } : {}),
          ...(typeof preset.sidebarWidth === 'number'  ? { sidebarWidth: preset.sidebarWidth } : {}),
          ...(typeof preset.compactMode  === 'boolean' ? { compactMode: preset.compactMode } : {}),
          ...(typeof preset.fontRendering=== 'string'  ? { fontRendering: preset.fontRendering as 'auto'|'crisp'|'smooth'|'subpixel' } : {}),
          ...(typeof preset.iconPack     === 'string'  ? { iconPack: preset.iconPack }       : {}),
        }
      }))

      if (typeof preset.ideTheme === 'string') {
        applyTheme(preset.ideTheme, typeof preset.syntaxTheme === 'string' ? preset.syntaxTheme : 'material')
      }
    } catch { /* non-fatal */ }

    await loadWebProject()
    useStore.setState({ screen: 'ide' })
  }

  async function handleFirstSetupDone() {
    setShowFirstSetup(false)
    await loadWebProject()
    useStore.setState({ screen: 'ide' })
  }

  async function loadWebProject() {
    try {
      const headers: Record<string, string> = {}
      const tok = getSessionToken()
      if (tok) headers['Authorization'] = `Bearer ${tok}`

      const res = await fetch(idePath('/internal/project'), { headers })
      if (!res.ok) {
        // Si el servidor no responde, al menos establecer el workDir como projectPath
        // para que los comandos tsuki-core tengan un cwd válido.
        useStore.setState(s => ({
          projectPath: s.projectPath || '/workspace',
        }))
        return
      }

      const proj = await res.json() as { name?: string; path?: string }

      // proj.path puede ser un subdirectorio de proyecto, el workDir completo,
      // o vacío (bug del servidor). En cualquier caso necesitamos un path válido.
      const resolvedPath = proj.path || '/workspace'

      if (resolvedPath) {
        await useStore.getState().loadFromDisk(resolvedPath)
      }
    } catch {
      // No fatal — establecer el workDir mínimo para que tsuki-core funcione
      useStore.setState(s => ({
        projectPath: s.projectPath || '/workspace',
      }))
    }
  }

  // ── Web: show auth check placeholder ──
  if (IS_WEB && !authChecked) {
    return (
      <main
        className="overflow-hidden flex items-center justify-center"
        style={{ height: '100dvh', background: '#0a0b0c', color: '#3e4246', fontSize: 12 }}
      >
        tsuki
      </main>
    )
  }

  // ── Web: show login screen ──
  if (IS_WEB && (!authed || showRelogin)) {
    return (
      <main className="overflow-hidden" style={{ height: '100dvh' }}>
        <LoginScreen onSuccess={handleLoginSuccess} />
      </main>
    )
  }

  return (
    <main className="overflow-hidden" style={{ height: IS_WEB ? '100dvh' : '100vh' }}>
      {/* Desktop splash */}
      {!IS_WEB && showSplash && (
        <SplashScreen ready={splashReady} onDone={handleSplashDone} />
      )}

      <ErrorBoundary name="WelcomeScreen">
        {screen === 'welcome' && !IS_WEB && <WelcomeScreen />}
      </ErrorBoundary>
      <ErrorBoundary name="IdeScreen">
        {/* IdeScreen permanece montado en 'settings' para que el collab socket
            no se cierre al navegar a ajustes. SettingsScreen se renderiza encima. */}
        {(screen === 'ide' || screen === 'settings') && <IdeScreen currentUser={currentUser} />}
      </ErrorBoundary>
      <ErrorBoundary name="SettingsScreen">
        {screen === 'settings' && <SettingsScreen />}
      </ErrorBoundary>
      <ErrorBoundary name="DocsScreen">
        {screen === 'docs' && <DocsScreen />}
      </ErrorBoundary>

      <ContextMenuProvider />

      {/* Desktop onboarding (not shown in web mode) */}
      {!IS_WEB && showOnboard && !showSplash && (
        <OnboardingModal
          onClose={handleOnboardingClose}
          mode={onboardMode}
          forcedVersion={onboardVersion}
        />
      )}

      {/* Desktop What's New (not shown in web mode) */}
      {!IS_WEB && showWhatsNew && !showSplash && !showOnboard && (
        <WhatsNewModal
          version={whatsNewVersion}
          entries={whatsNewEntries}
          onClose={handleWhatsNewClose}
        />
      )}

      {/* Web: first-time setup wizard */}
      {IS_WEB && showFirstSetup && (
        <FirstTimeSetupModal
          username={currentUser}
          onDone={handleFirstSetupDone}
        />
      )}
    </main>
  )
}