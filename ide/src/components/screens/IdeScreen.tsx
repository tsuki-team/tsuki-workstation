'use client'
/**
 * IdeScreen — pantalla principal del IDE.
 *
 * Bugs corregidos en esta versión:
 *  1. WorkstationBar recibía `setWorkstation` (solo estado local) en lugar de
 *     `handleSetWorkstation` (que persiste en /internal/prefs en web mode).
 *  2. Stale closure en el handler de teclado: `handleSetWorkstation` no estaba
 *     en el array de dependencias del useEffect, causando que los atajos
 *     Ctrl+1/2/3 usaran la función desactualizada tras cambios de projectPath.
 *  3. CodeWorkstation tenía todos sus props tipados como `any`.
 *  4. TabBar estaba duplicado (modo legacy + modo workstation). Ahora es un
 *     componente compartido <TabBar>.
 *  5. StatusBar accedía a `(window as any).__gdi_cursor` sin guardia de tipo.
 */

import { useStore } from '@/lib/store'
import type { TabItem, FileNode, SettingsState, SidebarTab } from '@/lib/store'
import NewProjectModal from '@/components/other/NewProjectModal'
import { useState, useEffect, useRef, useCallback } from 'react'
import type React from 'react'
import FilesSidebar from '@/components/other/FilesSidebar'
import GitSidebar from '@/components/experiments/GitSidebar/GitSidebar'
import PackagesSidebar from '@/components/other/PackagesSidebar'
import ExamplesSidebar from '@/components/other/ExamplesSidebar'
import FileExplorer from '@/components/other/FileExplorer'
import CodeEditor from '@/components/other/CodeEditor'
import BottomPanel from '@/components/other/BottomPanel'
import SandboxPanel from '@/components/experiments/SandboxPanel/SandboxPanel'
import ExportWorkstation from '@/components/other/ExportWorkstation'
import CollabToolsPanel from '@/components/experiments/CollabTools/CollabToolsPanel'
import ErrorBoundary from '@/components/shared/ErrorBoundary'
import CollabPanel from '@/components/other/CollabPanel'
import {
  Files, GitBranch, Settings, X, ChevronRight, Package, Cpu,
  BookOpen, Code2, Share2, AlertTriangle, FolderOpen, Users2,
} from 'lucide-react'
import type { ElementType } from 'react'
import { clsx } from 'clsx'
import { showContextMenu } from '@/components/shared/ContextMenu'
import { useT } from '@/lib/i18n'
import { AppChrome } from '@/components/shared/AppChrome'
import { IS_WEB, getSessionToken, getWorkspaceId, getWorkspacePolicy } from '@/lib/web-adapter'
import { storage } from '@/lib/storage'
import { createCollabSocket, getCollabSocket } from '@/lib/collabSocket'
import type { CollabSocket } from '@/lib/collabSocket'
import { followingUserGlobal } from '@/components/other/CodeEditor'

// ── Constants ─────────────────────────────────────────────────────────────────

const BOARDS = [
  'uno','nano','nano_old','mega','leonardo','micro','pro_mini_5v','pro_mini_3v3',
  'esp32','esp32s2','esp32c3','esp8266','d1_mini','nodemcu','pico','xiao_rp2040',
]

const EXPERIMENTAL_BOARDS: Record<string, string> = {
  pico: 'El soporte para Raspberry Pi Pico (RP2040) es experimental. Requiere el core earlephilhower instalado en arduino-cli.',
}

type Workstation = 'code' | 'sandbox' | 'export' | 'collab-tools'

const WORKSTATIONS: { id: Workstation; label: string; Icon: ElementType; shortcut: string }[] = [
  { id: 'code',         label: 'Code',    Icon: Code2,  shortcut: '1' },
  { id: 'sandbox',      label: 'Sandbox', Icon: Cpu,    shortcut: '2' },
  { id: 'export',       label: 'Export',  Icon: Share2, shortcut: '3' },
  { id: 'collab-tools', label: 'Team',    Icon: Users2, shortcut: '4' },
]

// ── IdeScreen ─────────────────────────────────────────────────────────────────

export default function IdeScreen({ currentUser = '' }: { currentUser?: string }) {
  const {
    projectName, projectPath, projectLanguage, board, backend, setBoard, setScreen,
    sidebarOpen, sidebarTab, toggleSidebar,
    openTabs, activeTabIdx, closeTab, openFile,
    tree, toggleTheme, theme,
    settings, updateSetting, setBottomTab, saveActiveFile,
    dispatchCommand, dispatchBuild,
    pendingCircuit, clearPendingCircuit,
    workspacePolicy, setWorkspacePolicy,
  } = useStore()

  const t = useT()
  const [showNewProjectModal, setShowNewProjectModal] = useState(false)

  // Sidebar / sandbox resize state
  const [sandboxOpen,      setSandboxOpen]      = useState(false)
  const [sandboxWidth,     setSandboxWidth]      = useState(480)
  const [resizingSandbox,  setResizingSandbox]   = useState(false)
  const [resizingSidebar,  setResizingSidebar]   = useState(false)

  // Workstation
  const [workstation, setWorkstation] = useState<Workstation>('code')

  // FIX 1: handleSetWorkstation persiste en web mode.
  // Antes, WorkstationBar recibía `setWorkstation` directamente, saltándose
  // el storage.set(). Ahora WorkstationBar recibe esta función.
  // FIX NUEVO: también emite user:workstation al canal de colaboración
  // para que otros usuarios vean el workstation activo.
  const handleSetWorkstation = useCallback((ws: Workstation) => {
    setWorkstation(ws)
    if (IS_WEB) {
      storage.set('workstation-state', { active: ws, projectId: projectPath ?? '' })
      getCollabSocket()?.sendOuter('user:workstation', { username: currentUser, workstation: ws })
    }
  }, [projectPath, currentUser])

  // Workstations are always enabled — no longer gated by an experiment flag.
  const workstationsEnabled = true
  const sandboxEnabled      = settings.experimentsEnabled && settings.expSandboxEnabled
  // collab-tools es un experimento activable desde Settings → Experiments
  const collabToolsEnabled  = settings.experimentsEnabled && settings.expCollabToolsEnabled

  // ── Load workspace policy (web only) ──────────────────────────────────────
  useEffect(() => {
    if (!IS_WEB) return
    getWorkspacePolicy().then(p => setWorkspacePolicy(p)).catch(() => {})
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Collab (web only) ─────────────────────────────────────────────────────
  const [collabSocket,    setCollabSocket]    = useState<CollabSocket | null>(null)
  const [showCollabPanel, setShowCollabPanel] = useState(false)
  const [usersCount,      setUsersCount]      = useState(0)

  useEffect(() => {
    if (!IS_WEB) return
    const tok = getSessionToken()
    if (!tok) return
    const project = projectPath?.split('/').pop() ?? 'default'
    const socket  = createCollabSocket(getWorkspaceId(), project, tok)
    socket.connectRelay(currentUser)
    const unsubJoin  = socket.onUserJoin(()  => setUsersCount(socket.users.size))
    const unsubLeave = socket.onUserLeave(() => setUsersCount(socket.users.size))
    setCollabSocket(socket)
    setUsersCount(socket.users.size)

    // Subscribe to board changes from peers
    const unsubBoard = socket.onE2E<{ board: string }>('board:change', (payload) => {
      if (payload?.board) useStore.setState({ board: payload.board })
    })

    // Subscribe to experiment state changes from peers.
    // Cuando el admin activa/desactiva un experimento todos los usuarios
    // del workspace ven el cambio en tiempo real sin recargar.
    //
    // IMPORTANTE: usar setState directo en lugar de updateSetting para evitar
    // que el receptor vuelva a llamar a sendE2E, lo que crearía un echo loop
    // infinito entre peers (A activa → envía a B → B llama updateSetting →
    // B reenvía a A → A llama updateSetting → A reenvía a B → ...).
    const unsubExperiments = socket.onE2E<{ key: string; value: boolean }>('experiments:change', (payload) => {
      if (payload?.key) {
        useStore.setState(s => ({ settings: { ...s.settings, [payload.key]: payload.value } }))
      }
    })

    // Subscribe to sandbox circuit sync from peers.
    // CanvasView also subscribes when mounted, but this top-level subscription
    // ensures user B receives the circuit even when their sandbox panel is closed.
    const unsubCircuit = socket.onE2E<{ circuit: Record<string, unknown> }>('sandbox:circuit', (payload) => {
      if (payload?.circuit) useStore.getState().setSandboxCircuit(payload.circuit)
    })

    return () => { unsubJoin(); unsubLeave(); unsubBoard(); unsubExperiments(); unsubCircuit(); socket.close() }
  }, [projectPath]) // eslint-disable-line react-hooks/exhaustive-deps

  // Broadcast board changes to peers
  useEffect(() => {
    if (!IS_WEB) return
    getCollabSocket()?.sendE2E('board:change', { board }).catch(() => {})
  }, [board]) // eslint-disable-line react-hooks/exhaustive-deps

  // Route pendingCircuit to the correct workstation
  useEffect(() => {
    if (!pendingCircuit) return
    clearPendingCircuit()
    if (workstationsEnabled) handleSetWorkstation('sandbox')
    else if (sandboxEnabled) setSandboxOpen(true)
  }, [pendingCircuit?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Derived values ────────────────────────────────────────────────────────
  const activeTab  = activeTabIdx >= 0 ? openTabs[activeTabIdx] : null
  const activeNode = activeTab ? tree.find(n => n.id === activeTab.fileId) : null
  const parentNode = activeNode
    ? tree.find(p => p.type === 'dir' && p.children?.includes(activeNode.id) && p.id !== 'root')
    : null

  const tsukiCore  = (settings.tsukiCorePath?.trim() || settings.tsukiPath?.trim() || 'tsuki-core').replace(/^"|"$/g, '')
  const tsukiFlash = (settings.tsukiFlashPath?.trim() || 'tsuki-flash').replace(/^"|"$/g, '')
  // legacy alias for pkg commands that still use tsukiPath
  const tsuki = (settings.tsukiPath?.trim() || tsukiCore).replace(/^"|"$/g, '')
  const cwd   = projectPath || undefined

  // ── Upload dialog (web mode) ──────────────────────────────────────────────
  const [showUploadDialog, setShowUploadDialog] = useState(false)
  const hasWebSerial = typeof window !== 'undefined' && 'serial' in navigator

  // ── Build helpers ─────────────────────────────────────────────────────────
  //
  // tsuki-core CLI: tsuki-core <input_file> [--check] [--board <b>] [--lang <l>]
  //   • "check" = transpile-only, no compile/flash
  //
  // tsuki-flash CLI (subcommands):
  //   compile --board <b> --sketch <src_dir> --build_dir <build_dir> --language <l>
  //   upload  --board <b> [--port <p>] --build_dir <build_dir>
  //   run     --board <b> --sketch <src_dir> --build_dir <build_dir> --language <l>
  //           (compile + upload in one step)
  //
  // The old code called `tsuki-core check --board uno` which made tsuki-core
  // try to open a FILE named "check" → "cannot read check: No such file".

  /** Canonical paths derived from projectPath */
  const srcDir   = cwd ? `${cwd}/src`   : 'src'
  const buildDir = cwd ? `${cwd}/build` : 'build'

  /** Main source file for the current language (used by tsuki-core check). */
  function mainFilePath(): string {
    // Prefer the path of the currently active tab if it's a source file
    const { openTabs, activeTabIdx } = useStore.getState()
    const activeTab = activeTabIdx >= 0 ? openTabs[activeTabIdx] : null
    const srcExts   = new Set(['go','py','cpp','ino'])
    if (activeTab?.path && srcExts.has(activeTab.ext ?? '')) return activeTab.path
    // Fallback to canonical name inside src/
    const ext = projectLanguage === 'python' ? 'py' : projectLanguage === 'cpp' ? 'cpp' : projectLanguage === 'ino' ? 'ino' : 'go'
    const name = projectLanguage === 'ino' ? `${projectName}.ino` : `main.${ext}`
    return `${srcDir}/${name}`
  }

  function verboseFlag() { return settings.verbose ? ['--verbose'] : [] }

  function handleCheck() {
    // tsuki-core <file> --check --board <board>
    const file = mainFilePath()
    dispatchBuild(tsukiCore, [file, '--check', '--board', board, '--lang', projectLanguage, ...verboseFlag()], cwd)
  }

  function handleBuild() {
    // tsuki-flash compile --board <board> --sketch <src> --build_dir <build> --language <lang>
    dispatchBuild(tsukiFlash, [
      'compile',
      '--board',     board,
      '--sketch',    srcDir,
      '--build_dir', buildDir,
      '--language',  projectLanguage,
      ...verboseFlag(),
    ], cwd)
  }

  function handleFlash() {
    if (IS_WEB) { setShowUploadDialog(true); return }
    // tsuki-flash upload --board <board> --build_dir <build>
    dispatchBuild(tsukiFlash, ['upload', '--board', board, '--build_dir', buildDir, ...verboseFlag()], cwd)
  }

  function handleFlashServer() {
    setShowUploadDialog(false)
    dispatchBuild(tsukiFlash, ['upload', '--board', board, '--build_dir', buildDir, ...verboseFlag()], cwd)
  }

  function handleFlashWebSerial() {
    setShowUploadDialog(false)
    // Compile first (chainArgs will be the webserial trigger)
    dispatchBuild(tsukiFlash, [
      'compile', '--board', board, '--sketch', srcDir, '--build_dir', buildDir, '--language', projectLanguage,
    ], cwd, ['__webserial__'])
  }

  function handleRun() {
    // tsuki-flash run --board <board> --sketch <src> --build_dir <build> --language <lang>
    // (compiles + uploads in one step)
    setBottomTab('terminal')
    dispatchCommand(tsukiFlash, [
      'run',
      '--board',     board,
      '--sketch',    srcDir,
      '--build_dir', buildDir,
      '--language',  projectLanguage,
      ...verboseFlag(),
    ], cwd)
  }

  function handleMonitor() { setBottomTab('monitor') }

  // FIX 2: `handleSetWorkstation` incluido en las dependencias del handler de teclado.
  // Antes faltaba, causando stale closure cuando projectPath cambiaba.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const mod = e.metaKey || e.ctrlKey
      if (!mod) return
      if (e.key === 'b' && !e.shiftKey) { e.preventDefault(); handleRun();     return }
      if (e.key === 'B' &&  e.shiftKey) { e.preventDefault(); handleBuild();   return }
      if (e.key === 'T' &&  e.shiftKey) { e.preventDefault(); handleCheck();   return }
      if (e.key === 'U' &&  e.shiftKey) { e.preventDefault(); handleFlash();   return }
      if (e.key === 'm' && !e.shiftKey) { e.preventDefault(); handleMonitor(); return }
      if (workstationsEnabled) {
        if (e.key === '1') { handleSetWorkstation('code');         return }
        if (e.key === '2') { handleSetWorkstation('sandbox');      return }
        if (e.key === '3') { handleSetWorkstation('export');       return }
        if (e.key === '4') { handleSetWorkstation('collab-tools'); return }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tsuki, board, cwd, settings.verbose, workstationsEnabled, handleSetWorkstation])

  // ── Startup log ───────────────────────────────────────────────────────────
  useEffect(() => {
    const { addLog } = useStore.getState()
    const s = useStore.getState().settings
    addLog('info', `IDE ready · project: ${projectName || '(none)'} · board: ${board} · lang: ${projectLanguage}`)
    addLog('info', `Experiments: sandbox=${s.expSandboxEnabled} git=${s.expGitEnabled} lsp=${s.expLspEnabled} workstations=${s.expWorkstationsEnabled} enabled=${s.experimentsEnabled}`)
    addLog('info', `Build: backend=${backend} cpp_std=${s.cppStd} baud=${s.defaultBaud} verbose=${s.verbose}`)
    addLog('info', `Toolchain: core=${tsukiCore} flash=${tsukiFlash}`)

    // Auto-detect tsuki-core and tsuki-flash in web mode if not configured
    if (IS_WEB) {
      import('@/lib/tauri').then(({ detectTool }) => {
        detectTool('tsuki-core')
          .then(r => { useStore.getState().updateSetting('tsukiCorePath', r as string); addLog('ok', `tsuki-core: ${r}`) })
          .catch(() => addLog('info', 'tsuki-core using PATH default'))
        detectTool('tsuki-flash')
          .then(r => { useStore.getState().updateSetting('tsukiFlashPath', r as string); addLog('ok', `tsuki-flash: ${r}`) })
          .catch(() => addLog('info', 'tsuki-flash using PATH default'))
      })
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Sandbox resize (legacy mode) ──────────────────────────────────────────
  useEffect(() => {
    if (!resizingSandbox) return
    const onMove = (e: MouseEvent) => setSandboxWidth(w => Math.max(320, Math.min(900, w + (document.body.clientWidth - e.clientX - w))))
    const onUp   = () => setResizingSandbox(false)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup',   onUp)
    return () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }
  }, [resizingSandbox])

  // ── Sidebar resize ────────────────────────────────────────────────────────
  useEffect(() => {
    if (!resizingSidebar) return
    const onMove = (e: MouseEvent) => { updateSetting('sidebarWidth', Math.max(140, Math.min(480, e.clientX - 40))); updateSetting('ideLayout', 'custom') }
    const onUp   = () => setResizingSidebar(false)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup',   onUp)
    return () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }
  }, [resizingSidebar]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Adaptive sidebar ──────────────────────────────────────────────────────
  useEffect(() => {
    if (!settings.adaptiveSidebar) return
    const threshold = settings.minWindowWidth ?? 1024
    const check = () => { if (window.innerWidth < threshold) useStore.setState({ sidebarOpen: false }) }
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [settings.adaptiveSidebar, settings.minWindowWidth])

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div className="flex flex-col bg-[var(--surface)] text-[var(--fg)]" style={{ height: IS_WEB ? '100dvh' : '100vh' }}>

      {/* Upload method dialog */}
      {showUploadDialog && (
        <div
          className="fixed inset-0 flex items-center justify-center"
          style={{ zIndex: 900, background: 'rgba(0,0,0,0.6)' }}
          onClick={() => setShowUploadDialog(false)}
        >
          <div
            onClick={e => e.stopPropagation()}
            className="flex flex-col gap-3 rounded-xl"
            style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', width: 360, padding: 20, boxShadow: '0 24px 64px rgba(0,0,0,0.5)' }}
          >
            <div className="text-[13px] font-semibold text-[var(--fg)] mb-1">Método de subida</div>

            <UploadOption
              onClick={handleFlashServer}
              title="Puerto del servidor"
              desc="La placa está conectada al servidor. Usa tsuki-flash en el contenedor."
            />
            <UploadOption
              onClick={hasWebSerial ? handleFlashWebSerial : undefined}
              disabled={!hasWebSerial}
              title="Web Serial (Chromium)"
              badge={!hasWebSerial ? 'REQUIERE CHROME' : undefined}
              desc="La placa está en tu ordenador. Compila en el servidor y flashea desde el navegador."
            />

            <button
              onClick={() => setShowUploadDialog(false)}
              className="self-end text-[11px] font-medium cursor-pointer border border-[var(--border)] rounded-md px-3.5 py-1 bg-transparent text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--hover)] transition-colors"
            >
              Cancelar
            </button>
          </div>
        </div>
      )}

      {/* AppChrome */}
      <AppChrome
        projectName={projectName}
        projectPath={projectPath}
        projectLanguage={projectLanguage}
        board={board}
        boards={BOARDS}
        onBoardChange={setBoard}
        onCheck={projectLanguage === 'go' ? handleCheck : undefined}
        onBuild={handleBuild}
        onFlash={handleFlash}
        onRun={handleRun}
        onMonitor={handleMonitor}
        theme={theme}
        onTheme={toggleTheme}
        onSettings={() => setScreen('settings')}
        onHome={() => setScreen('welcome')}
        onNew={() => setShowNewProjectModal(true)}
        sandboxEnabled={sandboxEnabled}
        workstationsEnabled={workstationsEnabled}
        sandboxOpen={sandboxOpen}
        onSandboxToggle={() => setSandboxOpen(o => !o)}
        isWeb={IS_WEB}
        usersCount={usersCount}
        onUsersPanel={() => setShowCollabPanel(p => !p)}
        currentUser={currentUser}
        cursorColor={(settings as any).cursorColor || undefined}
        onLogout={() => {
          fetch('/api/auth/logout', { method: 'POST' }).catch(() => {})
          document.cookie = 'session_token=; Max-Age=0; path=/'
          window.location.reload()
        }}
      />

      {/* Body */}
      <div className="flex flex-1 overflow-hidden min-h-0">

        {/* Activity bar */}
        <ActivityBar
          sidebarOpen={sidebarOpen}
          sidebarTab={sidebarTab}
          settings={settings}
          onToggle={toggleSidebar}
          onSettings={() => setScreen('settings')}
          t={t}
        />

        {/* Left sidebar */}
        <div
          className={clsx('bg-[var(--surface-1)] border-r border-[var(--border)] flex-shrink-0 overflow-hidden transition-[width] duration-150', !sidebarOpen && 'w-0')}
          style={sidebarOpen ? { width: settings.sidebarWidth } : {}}
        >
          {sidebarOpen && sidebarTab === 'files'    && <FilesSidebar />}
          {sidebarOpen && sidebarTab === 'git'      && <GitSidebar />}
          {sidebarOpen && sidebarTab === 'packages' && <PackagesSidebar />}
          {sidebarOpen && sidebarTab === 'examples' && <ExamplesSidebar />}
          {sidebarOpen && sidebarTab === 'explorer' && <FileExplorer />}
        </div>

        {/* Sidebar resize handle */}
        {sidebarOpen && (
          <div
            className="w-[3px] bg-transparent hover:bg-[var(--fg-faint)] cursor-col-resize flex-shrink-0 transition-colors group"
            onMouseDown={() => setResizingSidebar(true)}
            title="Drag to resize sidebar"
          >
            <div className={clsx('w-full h-full transition-colors', resizingSidebar && 'bg-[var(--fg-faint)]')} />
          </div>
        )}

        {/* Main content area */}
        <div className="flex-1 flex flex-col overflow-hidden min-w-0">

          {/* Experimental board warning */}
          {board && EXPERIMENTAL_BOARDS[board] && (
            <div className="flex items-start gap-2 px-3 py-2 bg-amber-500/10 border-b border-amber-500/30 flex-shrink-0">
              <AlertTriangle size={13} className="text-amber-400 mt-0.5 flex-shrink-0" />
              <p className="text-[11px] text-amber-300/90 leading-snug flex-1">
                <span className="font-semibold text-amber-300">Soporte experimental: </span>
                {EXPERIMENTAL_BOARDS[board]}
              </p>
            </div>
          )}

          {workstationsEnabled ? (
            /* ── Workstation mode ── */
            <>
              <div className={clsx('flex-1 flex flex-col overflow-hidden min-h-0', workstation !== 'code'    && 'hidden')}>
                <CodeWorkstation
                  openTabs={openTabs}
                  activeTabIdx={activeTabIdx}
                  activeNode={activeNode ?? undefined}
                  parentNode={parentNode ?? undefined}
                  projectName={projectName}
                  openFile={openFile}
                  closeTab={closeTab}
                  saveActiveFile={saveActiveFile}
                  t={t}
                />
              </div>
              <div className={clsx('flex-1 flex flex-col overflow-hidden min-h-0', workstation !== 'sandbox' && 'hidden')}>
                <SandboxWorkstation />
              </div>
              <div className={clsx('flex-1 flex flex-col overflow-hidden min-h-0', workstation !== 'export'  && 'hidden')}>
                <ErrorBoundary>
                  <ExportWorkstation />
                </ErrorBoundary>
              </div>
              <div className={clsx('flex-1 flex flex-col overflow-hidden min-h-0', workstation !== 'collab-tools' && 'hidden')}>
                <ErrorBoundary>
                  <CollabToolsPanel />
                </ErrorBoundary>
              </div>
              <div className={workstation !== 'code' ? 'hidden' : undefined}>
                <BottomPanel />
              </div>
            </>
          ) : (
            /* ── Legacy layout ── */
            <>
              <div className="flex flex-1 overflow-hidden min-h-0">
                <div className="flex-1 flex flex-col overflow-hidden min-w-0">
                  {/* Shared tab bar */}
                  <TabBar
                    openTabs={openTabs}
                    activeTabIdx={activeTabIdx}
                    openFile={openFile}
                    closeTab={closeTab}
                    saveActiveFile={saveActiveFile}
                    t={t}
                  />
                  {/* Breadcrumb */}
                  {activeNode && (
                    <Breadcrumb projectName={projectName} parentNode={parentNode ?? undefined} activeNode={activeNode ?? undefined} />
                  )}
                  <div className="flex-1 flex overflow-hidden"><CodeEditor /></div>
                </div>

                {/* Legacy sandbox side panel */}
                {sandboxEnabled && sandboxOpen && (
                  <>
                    <div
                      className="w-[3px] bg-[var(--border)] hover:bg-[var(--fg-faint)] cursor-col-resize flex-shrink-0 transition-colors"
                      onMouseDown={() => setResizingSandbox(true)}
                    />
                    <div
                      className="flex flex-col border-l border-[var(--border)] bg-[var(--surface)] flex-shrink-0 overflow-hidden"
                      style={{ width: sandboxWidth }}
                    >
                      <SandboxPanel onClose={() => setSandboxOpen(false)} />
                    </div>
                  </>
                )}
                {sandboxEnabled && !sandboxOpen && (
                  <div className="w-6 border-l border-[var(--border)] bg-[var(--surface-1)] flex flex-col items-center py-2 flex-shrink-0">
                    <button
                      onClick={() => setSandboxOpen(true)}
                      title="Open Tsuki Sandbox"
                      className="w-5 flex flex-col items-center gap-0 text-[var(--fg-faint)] hover:text-[var(--fg)] cursor-pointer border-0 bg-transparent transition-colors py-1"
                    >
                      <Cpu size={12} />
                      <span
                        className="text-[8px] font-semibold uppercase tracking-widest mt-2"
                        style={{ writingMode: 'vertical-rl', textOrientation: 'mixed' }}
                      >Sandbox</span>
                    </button>
                  </div>
                )}
              </div>
              <BottomPanel />
            </>
          )}
        </div>

        {/* Collab panel (web only) */}
        {IS_WEB && showCollabPanel && collabSocket && (
          <CollabPanel
            socket={collabSocket}
            currentUser={currentUser}
            onClose={() => setShowCollabPanel(false)}
            onFollowUser={(username: string) => {
                const s = collabSocket
                if (!s) return
                // Toggle: click again on the same user to unfollow
                if (followingUserGlobal.current === username) {
                  followingUserGlobal.current = null
                  s.sendE2E('follow:stop', {}).catch(() => {})
                } else {
                  followingUserGlobal.current = username
                  s.sendE2E('follow:start', { target_username: username }).catch(() => {})
                }
              }}
          />
        )}
      </div>

      {/* Workstation bar (bottom) — FIX: usa handleSetWorkstation, no setWorkstation */}
      {workstationsEnabled && (
        <WorkstationBar active={workstation} onSelect={handleSetWorkstation} policy={workspacePolicy} collabToolsEnabled={collabToolsEnabled} />
      )}

      <StatusBar tsuki={tsuki} />

      {showNewProjectModal && (
        <NewProjectModal onClose={() => setShowNewProjectModal(false)} />
      )}
    </div>
  )
}

// ── ActivityBar ───────────────────────────────────────────────────────────────

interface ActivityBarProps {
  sidebarOpen: boolean
  sidebarTab:  SidebarTab
  settings:    SettingsState
  onToggle:    (tab: SidebarTab) => void
  onSettings:  () => void
  t:           (k: string) => string
}

function ActivityBar({ sidebarOpen, sidebarTab, settings, onToggle, onSettings, t }: ActivityBarProps) {
  const { workspacePolicy } = useStore()
  const allItems: { id: SidebarTab; icon: React.ReactNode; tip: string; show: boolean; blocked?: boolean }[] = [
    { id: 'files',    icon: <Files     size={17} />, tip: t('sidebar.explorer'), show: true },
    { id: 'git',      icon: <GitBranch size={17} />, tip: t('sidebar.git'),      show: settings.experimentsEnabled && settings.expGitEnabled,
      blocked: IS_WEB && !workspacePolicy.allow_git },
    { id: 'packages', icon: <Package   size={17} />, tip: t('sidebar.packages'), show: true,
      blocked: IS_WEB && !workspacePolicy.allow_packages },
    { id: 'examples', icon: <BookOpen  size={17} />, tip: 'Examples',            show: true },
    { id: 'explorer', icon: <FolderOpen size={17}/>, tip: 'File Explorer',       show: settings.explorerLocation === 'sidebar' },
  ]
  const items = allItems.filter(i => i.show)

  return (
    <div className="w-10 flex flex-col items-center py-1.5 gap-0.5 border-r border-[var(--border)] bg-[var(--surface-1)] flex-shrink-0">
      {items.map(({ id, icon, tip, blocked }) => (
        <div key={id} className="relative group">
          <button
            title={blocked ? `${tip} — disabled by administrator` : tip}
            onClick={() => { if (!blocked) onToggle(id) }}
            disabled={blocked}
            className={clsx(
              'w-8 h-8 flex items-center justify-center rounded border-0 transition-colors relative',
              blocked
                ? 'text-[var(--fg-faint)] opacity-30 cursor-not-allowed'
                : sidebarOpen && sidebarTab === id
                  ? 'text-[var(--fg)] cursor-pointer'
                  : 'text-[var(--fg-faint)] hover:text-[var(--fg)] hover:bg-[var(--hover)] cursor-pointer',
            )}
          >
            {sidebarOpen && sidebarTab === id && !blocked && (
              <span className="absolute left-0 top-1/2 -translate-y-1/2 w-[2px] h-5 bg-[var(--fg)] rounded-r" />
            )}
            {icon}
          </button>
          {blocked && (
            <div className="absolute left-full top-1/2 -translate-y-1/2 ml-2 pointer-events-none z-50 opacity-0 group-hover:opacity-100 transition-opacity duration-150 min-w-[180px]">
              <div className="bg-[var(--surface-3)] border border-[var(--border)] rounded-md px-2.5 py-1.5 shadow-lg">
                <p className="text-[10px] font-medium text-[var(--fg-muted)]">🔒 Administrator has disabled this feature</p>
              </div>
            </div>
          )}
        </div>
      ))}
      <div className="flex-1" />
      <button
        title={IS_WEB && !workspacePolicy.allow_settings ? 'Settings — disabled by administrator' : 'Settings'}
        onClick={() => { if (!IS_WEB || workspacePolicy.allow_settings) onSettings() }}
        className={clsx(
          'w-8 h-8 flex items-center justify-center rounded border-0 bg-transparent transition-colors',
          IS_WEB && !workspacePolicy.allow_settings
            ? 'text-[var(--fg-faint)] opacity-30 cursor-not-allowed'
            : 'text-[var(--fg-faint)] hover:text-[var(--fg)] hover:bg-[var(--hover)] cursor-pointer',
        )}
      >
        <Settings size={17} />
      </button>
    </div>
  )
}

// ── TabBar — shared, was duplicated between legacy and workstation mode ────────

interface TabBarProps {
  openTabs:      TabItem[]
  activeTabIdx:  number
  openFile:      (id: string) => void
  closeTab:      (idx: number) => void
  saveActiveFile:() => Promise<void>
  t:             (k: string) => string
}

function TabBar({ openTabs, activeTabIdx, openFile, closeTab, saveActiveFile, t }: TabBarProps) {
  if (openTabs.length === 0) return null
  return (
    <div
      className="flex items-end h-8 bg-[var(--surface-1)] border-b border-[var(--border)] overflow-x-auto flex-shrink-0 gap-0.5 px-1 pt-1"
      style={{ scrollbarWidth: 'none' }}
    >
      {openTabs.map((tab, i) => (
        <div
          key={tab.fileId}
          onClick={() => openFile(tab.fileId)}
          onContextMenu={e => showContextMenu(e, [
            { label: t('editor.closeTab'), action: () => closeTab(i) },
            { label: 'Copy filename', action: () => navigator.clipboard.writeText(tab.name).catch(() => {}), sep: true },
            { label: t('editor.save'), shortcut: 'Ctrl+S', action: () => saveActiveFile() },
          ])}
          className={clsx(
            'flex items-center gap-1.5 px-3 h-full rounded-t border-t cursor-pointer text-xs font-medium transition-colors flex-shrink-0 group',
            i === activeTabIdx
              ? 'bg-[var(--surface)] border-[var(--border)] border-x text-[var(--fg)]'
              : 'bg-transparent border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--hover)]',
          )}
        >
          {tab.modified && <span className="w-1.5 h-1.5 rounded-full bg-[var(--fg-muted)]" />}
          <span>{tab.name}</span>
          <button
            onClick={e => { e.stopPropagation(); closeTab(i) }}
            className="w-4 h-4 flex items-center justify-center rounded transition-colors border-0 bg-transparent text-[var(--fg-faint)] hover:text-[var(--fg)] hover:bg-[var(--active)] opacity-0 group-hover:opacity-100"
          >
            <X size={10} />
          </button>
        </div>
      ))}
    </div>
  )
}

// ── Breadcrumb ────────────────────────────────────────────────────────────────

function Breadcrumb({ projectName, parentNode, activeNode }: {
  projectName: string
  parentNode:  FileNode | undefined
  activeNode:  FileNode
}) {
  return (
    <div className="h-6 flex items-center px-3 gap-1 border-b border-[var(--border-subtle)] bg-[var(--surface)] text-xs text-[var(--fg-muted)] flex-shrink-0">
      <span>{projectName}</span>
      {parentNode && (
        <>
          <ChevronRight size={10} className="text-[var(--fg-faint)]" />
          <span>{parentNode.name}</span>
        </>
      )}
      <ChevronRight size={10} className="text-[var(--fg-faint)]" />
      <span className="text-[var(--fg)]">{activeNode.name}</span>
    </div>
  )
}

// ── CodeWorkstation — FIX: props tipados correctamente (no `any`) ──────────────

interface CodeWorkstationProps {
  openTabs:      TabItem[]
  activeTabIdx:  number
  activeNode:    FileNode | null | undefined
  parentNode:    FileNode | null | undefined
  projectName:   string
  openFile:      (id: string) => void
  closeTab:      (idx: number) => void
  saveActiveFile:() => Promise<void>
  t:             (k: string) => string
}

function CodeWorkstation({
  openTabs, activeTabIdx, activeNode, parentNode, projectName,
  openFile, closeTab, saveActiveFile, t,
}: CodeWorkstationProps) {
  return (
    <>
      <TabBar
        openTabs={openTabs}
        activeTabIdx={activeTabIdx}
        openFile={openFile}
        closeTab={closeTab}
        saveActiveFile={saveActiveFile}
        t={t}
      />
      {activeNode && (
        <Breadcrumb projectName={projectName} parentNode={parentNode ?? undefined} activeNode={activeNode} />
      )}
      <div className="flex-1 flex overflow-hidden">
        <CodeEditor />
      </div>
    </>
  )
}

// ── SandboxWorkstation ────────────────────────────────────────────────────────

function SandboxWorkstation() {
  const { settings, openTabs, activeTabIdx } = useStore()
  const sandboxEnabled = settings.experimentsEnabled && settings.expSandboxEnabled
  const [codeOpen,   setCodeOpen]   = useState(false)
  const [codeHeight, setCodeHeight] = useState(220)
  const draggingRef = useRef(false)
  const startYRef   = useRef(0)
  const startHRef   = useRef(0)
  const activeTab   = activeTabIdx >= 0 ? openTabs[activeTabIdx] : null

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!draggingRef.current) return
      setCodeHeight(Math.max(80, Math.min(520, startHRef.current + (startYRef.current - e.clientY))))
    }
    const onUp = () => {
      draggingRef.current = false
      document.body.style.cursor     = ''
      document.body.style.userSelect = ''
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup',   onUp)
    return () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }
  }, [])

  if (!sandboxEnabled) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-4 text-[var(--fg-faint)]">
        <Cpu size={32} className="opacity-30" />
        <div className="text-center">
          <p className="text-sm font-medium text-[var(--fg-muted)]">Sandbox not enabled</p>
          <p className="text-xs mt-1">
            Enable the <strong className="text-[var(--fg-muted)]">Sandbox</strong> experiment in{' '}
            <strong className="text-[var(--fg-muted)]">Settings → Experiments</strong>.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="flex-1 flex flex-col overflow-hidden min-h-0">
      <div className="flex-1 overflow-hidden min-h-0">
        <SandboxPanel fullscreen />
      </div>

      {/* Collapsible code preview panel */}
      <div className="flex-shrink-0 border-t border-[var(--border)] bg-[var(--surface-1)] relative">
        {codeOpen && (
          <div
            className="absolute top-0 left-0 right-0 h-1 cursor-row-resize z-10 hover:bg-[var(--fg-faint)] transition-colors"
            onMouseDown={e => {
              e.stopPropagation()
              draggingRef.current = true
              startYRef.current   = e.clientY
              startHRef.current   = codeHeight
              document.body.style.cursor     = 'row-resize'
              document.body.style.userSelect = 'none'
            }}
          />
        )}
        <div
          className="h-7 flex items-center gap-2 px-3 select-none cursor-pointer hover:bg-[var(--hover)] transition-colors"
          onClick={() => setCodeOpen(o => !o)}
        >
          <ChevronRight
            size={11}
            className="text-[var(--fg-faint)] transition-transform flex-shrink-0"
            style={{ transform: codeOpen ? 'rotate(90deg)' : 'rotate(0deg)' }}
          />
          <Code2 size={11} className="text-[var(--fg-faint)] flex-shrink-0" />
          <span className="text-[10px] font-semibold uppercase tracking-widest text-[var(--fg-faint)] flex-1">Code</span>
          {activeTab ? (
            <span className="text-[10px] font-mono text-[var(--fg-muted)] truncate max-w-[200px]">
              {activeTab.name}
              {activeTab.modified && <span className="ml-1 text-[var(--fg-faint)]">●</span>}
            </span>
          ) : (
            <span className="text-[10px] text-[var(--fg-faint)] italic">no file open</span>
          )}
        </div>
        {codeOpen && (
          <div
            className="overflow-auto border-t border-[var(--border)]"
            style={{ height: codeHeight }}
          >
            {activeTab ? (
              <pre
                className="p-3 text-xs font-mono leading-5 text-[var(--fg-muted)] whitespace-pre min-h-full m-0"
                style={{ fontFamily: 'var(--font-mono,"JetBrains Mono",Consolas,monospace)' }}
              >
                {activeTab.content || <span className="text-[var(--fg-faint)] italic">empty file</span>}
              </pre>
            ) : (
              <div className="flex items-center justify-center h-full text-xs text-[var(--fg-faint)] italic">
                Open a file in the editor to preview it here
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

// ── WorkstationBar ────────────────────────────────────────────────────────────

// Map workstation id → policy key that controls access.
const WS_POLICY_KEY: Partial<Record<Workstation, keyof import('@/lib/web-adapter').WorkspacePolicy>> = {
  sandbox:      'allow_sandbox',
  export:       'allow_export',
  'collab-tools': 'allow_collab_tools',
}

function WorkstationBar({ active, onSelect, policy, collabToolsEnabled }: {
  active:               Workstation
  onSelect:             (w: Workstation) => void
  policy?:              import('@/lib/web-adapter').WorkspacePolicy
  collabToolsEnabled?:  boolean
}) {
  // Filtrar el workstation collab-tools si el experimento no está activo
  const visibleWorkstations = WORKSTATIONS.filter(ws =>
    ws.id !== 'collab-tools' || collabToolsEnabled
  )
  return (
    <div className="h-9 flex items-center justify-center border-t border-[var(--border)] bg-[var(--surface-2)] flex-shrink-0 px-2 select-none">
      <div className="flex items-center gap-px rounded-lg overflow-hidden border border-[var(--border)] bg-[var(--surface-3)]">
        {visibleWorkstations.map((ws, i) => {
          const policyKey = WS_POLICY_KEY[ws.id]
          const blocked = IS_WEB && policy && policyKey ? !policy[policyKey] : false
          const disabledTitle = blocked
            ? `${ws.label} — disabled by administrator`
            : `${ws.label} (Ctrl+${ws.shortcut})`
          return (
            <div key={ws.id} className="relative group">
              <button
                onClick={() => { if (!blocked) onSelect(ws.id) }}
                title={disabledTitle}
                disabled={blocked}
                aria-disabled={blocked}
                className={clsx(
                  'flex items-center gap-1.5 px-4 h-7 text-xs font-semibold transition-all border-0 relative',
                  blocked
                    ? 'text-[var(--fg-faint)] opacity-40 cursor-not-allowed select-none'
                    : active === ws.id
                      ? 'bg-[var(--surface-1)] text-[var(--fg)] shadow-sm cursor-pointer'
                      : 'bg-transparent text-[var(--fg-faint)] hover:text-[var(--fg)] hover:bg-[var(--hover)] cursor-pointer',
                  i > 0 && !blocked && active !== ws.id && active !== visibleWorkstations[i - 1].id && 'border-l border-[var(--border)]',
                )}
              >
                <ws.Icon size={13} />
                <span className="tracking-wide uppercase text-[10px]">{ws.label}</span>
                {active === ws.id && !blocked && (
                  <span className="absolute bottom-0.5 left-1/2 -translate-x-1/2 w-1 h-1 rounded-full bg-[var(--fg)]" />
                )}
              </button>
              {/* Admin-disabled tooltip */}
              {blocked && (
                <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 pointer-events-none z-50 opacity-0 group-hover:opacity-100 transition-opacity duration-150">
                  <div className="bg-[var(--surface-3)] border border-[var(--border)] rounded-md px-2.5 py-1.5 whitespace-nowrap shadow-lg">
                    <p className="text-[10px] font-medium text-[var(--fg-muted)]">
                      🔒 Administrator has disabled this feature
                    </p>
                  </div>
                  <div className="absolute top-full left-1/2 -translate-x-1/2 w-0 h-0" style={{ borderLeft: '4px solid transparent', borderRight: '4px solid transparent', borderTop: '4px solid var(--border)' }} />
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ── Upload option button ──────────────────────────────────────────────────────

function UploadOption({ onClick, disabled, title, badge, desc }: {
  onClick?:  () => void
  disabled?: boolean
  title:     string
  badge?:    string
  desc:      string
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="flex flex-col gap-1 text-left px-3.5 py-3 rounded-lg cursor-pointer border transition-colors disabled:opacity-50 disabled:cursor-not-allowed w-full"
      style={{
        background:  'var(--surface-3)',
        borderColor: 'var(--border)',
        color:       'var(--fg)',
      }}
      onMouseEnter={e => { if (!disabled) (e.currentTarget as HTMLButtonElement).style.borderColor = 'var(--fg-muted)' }}
      onMouseLeave={e => { if (!disabled) (e.currentTarget as HTMLButtonElement).style.borderColor = 'var(--border)' }}
    >
      <div className="flex items-center gap-2">
        <span className="text-[12px] font-semibold">{title}</span>
        {badge && (
          <span
            className="text-[9px] font-bold px-1.5 py-0.5 rounded"
            style={{ background: 'var(--surface-4)', color: 'var(--fg-faint)', letterSpacing: '0.06em' }}
          >
            {badge}
          </span>
        )}
      </div>
      <span className="text-[11px] text-[var(--fg-muted)]">{desc}</span>
    </button>
  )
}

// ── StatusBar ─────────────────────────────────────────────────────────────────
// FIX 5: `(window as any).__gdi_cursor` reemplazado por acceso seguro con guardia de tipo.

function StatusBar({ tsuki }: { tsuki: string }) {
  const { board, backend, gitBranch, openTabs, activeTabIdx, problems } = useStore()
  const [cursor, setCursor] = useState('Ln 1, Col 1')

  useEffect(() => {
    const id = setInterval(() => {
      // Guardia de tipo explícita en lugar de `(window as any).__gdi_cursor`
      const g = window as Window & { __gdi_cursor?: string }
      if (g.__gdi_cursor) setCursor(g.__gdi_cursor)
    }, 300)
    return () => clearInterval(id)
  }, [])

  const errCount  = problems.filter(p => p.severity === 'error').length
  const warnCount = problems.filter(p => p.severity === 'warning').length
  const activeTab = activeTabIdx >= 0 ? openTabs[activeTabIdx] : null

  return (
    <div className="h-5 flex items-center px-3 gap-3 border-t border-[var(--border)] bg-[var(--surface-2)] flex-shrink-0 select-none">
      <div className="flex items-center gap-3 text-[10px] text-[var(--fg-faint)] font-mono">
        <span className="flex items-center gap-1">
          <GitBranch size={9} /> {gitBranch}
        </span>
        {(errCount + warnCount) > 0 ? (
          <span className="flex items-center gap-1.5">
            {errCount  > 0 && <span className="text-[var(--err)]">✗ {errCount}</span>}
            {warnCount > 0 && <span className="text-[var(--warn)]">⚠ {warnCount}</span>}
          </span>
        ) : (
          <span className="flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-[var(--ok)]" />
            <span style={{ color: 'var(--ok)' }}>月</span> ready
          </span>
        )}
      </div>
      <div className="flex-1" />
      <div className="flex items-center gap-3 text-[10px] text-[var(--fg-faint)] font-mono">
        <span>{tsuki}</span>
        <span>{backend}</span>
        <span>board: {board}</span>
        {activeTab && <span>{activeTab.ext || 'go'}</span>}
        <span>{cursor}</span>
      </div>
    </div>
  )
}