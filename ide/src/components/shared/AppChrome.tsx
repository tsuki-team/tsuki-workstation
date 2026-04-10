'use client'
/**
 * AppChrome — barra unificada estilo DaVinci Resolve para tsuki IDE.
 *
 * FIX: El dropdown de usuario se extrae como <AvatarMenu> — componente React
 * propio — para que useState/useRef/useEffect se llamen en el nivel correcto
 * y no dentro de un IIFE en JSX (viola React Rules of Hooks → crash en StrictMode).
 */

import { useEffect, useRef, useState } from 'react'
import TsukiLogo from './TsukiLogo'
import { IS_WEB } from '@/lib/web-adapter'

// ── Tauri window (lazy, SSR-safe) ─────────────────────────────────────────────

async function tauriWin() {
  try { const { appWindow } = await import('@tauri-apps/api/window'); return appWindow }
  catch { return null }
}

function useMaximized() {
  const [max, setMax] = useState(false)
  useEffect(() => {
    let unsub: (() => void) | null = null
    tauriWin().then(async w => {
      if (!w) return
      setMax(await w.isMaximized())
      unsub = await w.onResized(async () => setMax(await w.isMaximized()))
    })
    return () => { unsub?.() }
  }, [])
  return max
}

async function winMinimize()                     { (await tauriWin())?.minimize() }
async function winToggleMaximize(isMax: boolean) {
  const w = await tauriWin(); if (!w) return
  isMax ? w.unmaximize() : w.maximize()
}
async function winClose() { (await tauriWin())?.close() }

// ── AvatarMenu — componente real para que los hooks sean top-level ─────────────

function AvatarMenu({ currentUser, cursorColor = '#00b87a', onSettings, onLogout }: {
  currentUser:  string
  cursorColor?: string
  onSettings:   () => void
  onLogout?:    () => void
}) {
  const [open, setOpen] = useState(false)
  const ref             = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onOut = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onOut)
    document.addEventListener('keydown',   onEsc)
    return () => { document.removeEventListener('mousedown', onOut); document.removeEventListener('keydown', onEsc) }
  }, [open])

  // Derivar las iniciales del username (hasta 2 chars)
  const initials = currentUser.split(/[\s._-]/).map(w => w[0]).filter(Boolean).slice(0, 2).join('').toUpperCase() || currentUser[0]?.toUpperCase() || '?'

  // Variantes del color de cursor del usuario
  const c     = cursorColor           // sólido
  const cHalf = cursorColor + '80'    // 50% alpha — anillo inactivo
  const cGlow = cursorColor + '40'    // 25% alpha — sombra / glow

  return (
    <div ref={ref} className="relative" style={{ zIndex: 200 }}>
      {/* Avatar button — gradient ring on hover */}
      <button
        onClick={() => setOpen(v => !v)}
        title={`${currentUser} — haz clic para el menú`}
        aria-haspopup="menu"
        aria-expanded={open}
        className="relative flex items-center justify-center cursor-pointer border-0 transition-all"
        style={{
          width: 30, height: 30,
          borderRadius: '50%',
          padding: 2,
          background: open
            ? `linear-gradient(135deg,${c},${c}cc,${c})`
            : `linear-gradient(135deg,${cHalf},${cHalf})`,
          boxShadow: open ? `0 0 0 1px ${cGlow}, 0 4px 12px ${cGlow}` : 'none',
        }}
      >
        {/* Inner circle */}
        <div
          className="w-full h-full rounded-full flex items-center justify-center text-[11px] font-bold select-none"
          style={{
            background: `linear-gradient(135deg,${c} 0%,${c}cc 100%)`,
            color: 'var(--chrome-bg,#0e0f10)',
            letterSpacing: '-0.02em',
          }}
        >
          {initials}
        </div>

        {/* Online status dot */}
        <span
          className="absolute bottom-0 right-0 w-2 h-2 rounded-full border border-[var(--chrome-bg,#0e0f10)]"
          style={{ background: c, bottom: 1, right: 1 }}
        />
      </button>

      {/* Dropdown */}
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full animate-fade-in"
          style={{ paddingTop: 6, zIndex: 201 }}
        >
          <div
            className="w-52 rounded-xl overflow-hidden"
            style={{
              background:  'var(--surface-2,#161618)',
              border:      '1px solid var(--border,#27272a)',
              boxShadow:   '0 16px 48px rgba(0,0,0,0.6)',
            }}
          >
            {/* Header — user card */}
            <div
              className="px-4 py-3 flex items-center gap-3"
              style={{ borderBottom: '1px solid var(--border,#27272a)' }}
            >
              {/* Large avatar */}
              <div
                className="w-9 h-9 rounded-full flex items-center justify-center text-[13px] font-bold flex-shrink-0"
                style={{
                  background: `linear-gradient(135deg,${c} 0%,${c}cc 100%)`,
                  color: 'var(--chrome-bg,#0e0f10)',
                  letterSpacing: '-0.02em',
                }}
              >
                {initials}
              </div>
              <div className="min-w-0 flex-1">
                <div
                  className="text-[12px] font-semibold truncate"
                  style={{ color: 'var(--fg,#e4e4e7)' }}
                >
                  {currentUser}
                </div>
                <div className="flex items-center gap-1 mt-0.5">
                  <span
                    className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                    style={{ background: c }}
                  />
                  <span className="text-[9px] font-medium uppercase tracking-wider" style={{ color: c }}>
                    Online
                  </span>
                </div>
              </div>
            </div>

            {/* Actions */}
            <div className="py-1">
              <button
                role="menuitem"
                onClick={() => { setOpen(false); onSettings() }}
                className="w-full text-left px-4 py-2 text-[11px] cursor-pointer border-0 bg-transparent transition-colors hover:bg-white/[0.05] flex items-center gap-2.5"
                style={{ color: 'var(--fg-muted,#a1a1aa)' }}
              >
                <GearSvg size={11} />
                <span>Ajustes</span>
              </button>

              {onLogout && (
                <>
                  <div className="mx-3 my-1" style={{ height: 1, background: 'var(--border,#27272a)' }} />
                  <button
                    role="menuitem"
                    onClick={() => { setOpen(false); onLogout() }}
                    className="w-full text-left px-4 py-2 text-[11px] cursor-pointer border-0 bg-transparent transition-all hover:bg-red-500/[0.08] flex items-center gap-2.5 group"
                    style={{ color: '#71717a' }}
                  >
                    <LogoutSvg size={11} />
                    <span className="group-hover:text-red-400 transition-colors">Cerrar sesión</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ── AppChrome ────────────────────────────────────────────────────────────────

export interface AppChromeProps {
  projectName:      string
  projectPath?:     string
  projectLanguage:  string
  board:            string
  boards:           string[]
  onBoardChange:    (b: string) => void
  onCheck?:         () => void
  onBuild:          () => void
  onFlash:          () => void
  onRun:            () => void
  onMonitor:        () => void
  theme:            string
  onTheme:          () => void
  onSettings:       () => void
  onHome:           () => void
  onNew:            () => void
  sandboxEnabled?:      boolean
  workstationsEnabled?: boolean
  sandboxOpen?:         boolean
  onSandboxToggle?:     () => void
  isWeb?:           boolean
  usersCount?:      number
  onUsersPanel?:    () => void
  currentUser?:     string
  cursorColor?:     string
  onLogout?:        () => void
}

export function AppChrome({
  projectName, projectPath, projectLanguage, board, boards,
  onBoardChange, onCheck, onBuild, onFlash, onRun, onMonitor,
  theme, onTheme, onSettings, onHome, onNew,
  isWeb, usersCount, onUsersPanel, currentUser, cursorColor, onLogout,
}: AppChromeProps) {
  const maximized = useMaximized()
  const webMode   = isWeb ?? IS_WEB

  return (
    <div
      className="h-11 flex items-stretch flex-shrink-0 select-none"
      style={{ background: 'var(--chrome-bg,#0e0f10)', borderBottom: '1px solid var(--chrome-border,#1e2022)', ...(webMode ? {} : { WebkitAppRegion: 'drag' }) } as React.CSSProperties}
    >
      {/* Logo + project */}
      <div className="flex items-center gap-2.5 pl-3.5 pr-3 flex-shrink-0" {...(!webMode ? { 'data-tauri-drag-region': true } : {})}>
        <TsukiLogo size="xs" />
        <div className="min-w-0 leading-none" {...(!webMode ? { 'data-tauri-drag-region': true } : {})}>
          <div className="text-[11px] font-semibold truncate" style={{ color: 'var(--chrome-fg,#c8ccd0)', letterSpacing: '-0.01em' }}>
            {projectName || 'Tsuki IDE'}
          </div>
          {projectPath && (
            <div className="text-[9px] font-mono mt-[3px] truncate" style={{ color: 'var(--chrome-fg-muted,#3e4246)', maxWidth: 180 }}>
              {projectPath}
            </div>
          )}
        </div>
      </div>

      <Sep />

      {/* Board selector */}
      <div className="flex items-center px-2.5" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        <select
          value={board} onChange={e => onBoardChange(e.target.value)}
          className="text-[10px] font-mono px-2 h-[26px] rounded-md cursor-pointer outline-none appearance-none transition-colors"
          style={{ background: 'var(--chrome-input,#151719)', border: '1px solid var(--chrome-sep,#242628)', color: 'var(--chrome-fg-muted,#7a7f84)' }}
        >
          {boards.map(b => <option key={b} value={b}>{b}</option>)}
        </select>
      </div>

      <Sep />

      {/* Actions */}
      <div className="flex items-center gap-1.5 px-2.5" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        <div className="flex items-center h-[26px] rounded-md overflow-hidden" style={{ background: 'var(--chrome-group,#141618)', border: '1px solid var(--chrome-sep,#242628)' }}>
          {projectLanguage === 'go' && onCheck && (
            <ABtn onClick={onCheck} label="Check" shortcut="Ctrl+Shift+T" color="#5a9a5a"><CheckSvg /></ABtn>
          )}
          <ABtn onClick={onBuild}   label="Build"   shortcut="Ctrl+Shift+B" color="#868c92"><ZapSvg /></ABtn>
          <ABtn onClick={onFlash}   label="Flash"   shortcut="Ctrl+Shift+U" color="#4e80a0"><UploadSvg /></ABtn>
          <ABtn onClick={onMonitor} label="Monitor" shortcut="Ctrl+M"       color="#868c92"><TermSvg /></ABtn>
        </div>
        <button
          onClick={onRun} title="Run (Ctrl+B)" type="button"
          className="h-[26px] px-3.5 rounded-md flex items-center gap-1.5 text-[10px] font-bold cursor-pointer border-0 transition-opacity hover:opacity-80"
          style={{ background: '#00b87a', color: '#001a10', letterSpacing: '0.05em' }}
        >
          <PlaySvg />
        </button>
      </div>

      {/* Spacer */}
      <div className="flex-1" {...(!webMode ? { 'data-tauri-drag-region': true } : {})} />

      {/* Right utilities */}
      <div className="flex items-center px-1.5" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        {!webMode && <IBtn onClick={onTheme} title={theme === 'dark' ? 'Light mode' : 'Dark mode'}>{theme === 'dark' ? <SunSvg /> : <MoonSvg />}</IBtn>}
        {/* Bug fix: botón nuevo proyecto solo en desktop */}
        {!webMode && <IBtn onClick={onNew} title="New project"><PlusSvg /></IBtn>}
        <IBtn onClick={onSettings} title="Settings"  ><GearSvg /></IBtn>
        {!webMode && <IBtn onClick={onHome} title="Welcome screen"><HomeSvg /></IBtn>}
      </div>

      {/* Web: collab + avatar */}
      {webMode && (
        <>
          <Sep />
          <div className="flex items-center gap-1.5 px-2" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
            <button
              onClick={onUsersPanel} title="Colaboración"
              className="flex items-center gap-1.5 h-7 px-2.5 rounded-md text-[10px] font-medium cursor-pointer border-0 transition-all"
              style={{
                color:      usersCount && usersCount > 0 ? '#00b87a' : 'var(--chrome-fg-muted,#6b6f72)',
                background: usersCount && usersCount > 0 ? 'rgba(0,184,122,0.1)' : 'transparent',
                border:     usersCount && usersCount > 0 ? '1px solid rgba(0,184,122,0.2)' : '1px solid transparent',
              }}
            >
              <UsersSvg />
              {usersCount != null && usersCount > 0 && <span className="font-semibold">{usersCount + 1}</span>}
            </button>

            {/* AvatarMenu es un componente real — los hooks están en el nivel correcto */}
            {currentUser && (
              <AvatarMenu currentUser={currentUser} cursorColor={cursorColor} onSettings={onSettings} onLogout={onLogout} />
            )}
          </div>
        </>
      )}

      {/* Desktop window controls */}
      {!webMode && (
        <>
          <Sep />
          <div className="flex items-stretch" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
            <WCtrl onClick={winMinimize} title="Minimize"><MinSvg /></WCtrl>
            <WCtrl onClick={() => winToggleMaximize(maximized)} title={maximized ? 'Restore' : 'Maximize'}>
              {maximized ? <ResSvg /> : <MaxSvg />}
            </WCtrl>
            <WCtrl onClick={winClose} title="Close" isClose><CloseSvg /></WCtrl>
          </div>
        </>
      )}
    </div>
  )
}

// ── MinimalChrome ─────────────────────────────────────────────────────────────

export function MinimalChrome({ title, children, isWeb: isWebProp }: {
  title?:    string
  children?: React.ReactNode
  isWeb?:    boolean
}) {
  const maximized = useMaximized()
  const webMode   = isWebProp ?? IS_WEB
  return (
    <div
      className="h-10 flex items-stretch flex-shrink-0 select-none"
      style={{ background: 'var(--chrome-bg,#111213)', borderBottom: '1px solid var(--chrome-border,#252729)', ...(webMode ? {} : { WebkitAppRegion: 'drag' }) } as React.CSSProperties}
    >
      <div className="flex items-center gap-2 pl-3 flex-1 min-w-0" {...(!webMode ? { 'data-tauri-drag-region': true } : {})}>
        <TsukiLogo size="xs" />
        {title && <span className="text-[11px] font-semibold truncate" style={{ color: 'var(--chrome-fg-muted,#6b6f72)' }}>{title}</span>}
      </div>
      {children && (
        <div className="flex items-center gap-0.5 px-2" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
          {children}
        </div>
      )}
      {!webMode && (
        <>
          <Sep />
          <div className="flex items-stretch" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
            <WCtrl onClick={winMinimize} title="Minimize"><MinSvg /></WCtrl>
            <WCtrl onClick={() => winToggleMaximize(maximized)} title={maximized ? 'Restore' : 'Maximize'}>
              {maximized ? <ResSvg /> : <MaxSvg />}
            </WCtrl>
            <WCtrl onClick={winClose} title="Close" isClose><CloseSvg /></WCtrl>
          </div>
        </>
      )}
    </div>
  )
}

// ── Internal sub-components ───────────────────────────────────────────────────

function Sep() {
  return <div className="w-px self-stretch mx-0.5 flex-shrink-0" style={{ background: 'var(--chrome-sep,#252729)' }} />
}

function ABtn({ onClick, label, shortcut, color, children }: {
  onClick: () => void; label: string; shortcut?: string; color?: string; children: React.ReactNode
}) {
  const [h, setH] = useState(false)
  return (
    <button
      onClick={onClick} title={shortcut ? `${label} (${shortcut})` : label} type="button"
      onMouseEnter={() => setH(true)} onMouseLeave={() => setH(false)}
      className="flex flex-col items-center justify-center w-12 h-full cursor-pointer border-0 transition-colors"
      style={{ background: h ? 'rgba(255,255,255,0.06)' : 'transparent', color: color || '#868c92' }}
    >
      <span style={{ fontSize: 11, lineHeight: 1 }}>{children}</span>
      <span style={{ fontSize: 7.5, marginTop: 2, color: '#3e4348', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 600 }}>{label}</span>
    </button>
  )
}

function IBtn({ onClick, title, children }: { onClick: () => void; title: string; children: React.ReactNode }) {
  return (
    <button onClick={onClick} title={title} type="button"
      className="w-7 h-7 flex items-center justify-center rounded-md cursor-pointer border-0 transition-colors hover:bg-white/[0.06]"
      style={{ color: '#585d62', background: 'transparent' }}
    >{children}</button>
  )
}

function WCtrl({ onClick, title, isClose, children }: { onClick: () => void; title: string; isClose?: boolean; children: React.ReactNode }) {
  const [h, setH] = useState(false)
  return (
    <button onClick={onClick} title={title} type="button"
      onMouseEnter={() => setH(true)} onMouseLeave={() => setH(false)}
      className="w-11 flex items-center justify-center cursor-pointer border-0 transition-colors"
      style={{
        background: isClose && h ? '#c0392b' : h ? 'rgba(255,255,255,0.08)' : 'transparent',
        color: isClose ? (h ? '#fff' : '#6b3b3b') : (h ? '#c8ccd0' : '#5a5e62'),
      }}
    >{children}</button>
  )
}

// ── SVG icons ─────────────────────────────────────────────────────────────────

const sv = { width: 12, height: 12 } as const
function CheckSvg()  { return <svg {...sv} viewBox="0 0 12 12" fill="none"><polyline points="1,6 4.5,10 11,2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg> }
function ZapSvg()    { return <svg {...sv} viewBox="0 0 12 12" fill="none"><polygon points="7,1 2,7 6,7 5,11 10,5 6,5" stroke="currentColor" strokeWidth="1.2" fill="none" strokeLinejoin="round"/></svg> }
function UploadSvg() { return <svg {...sv} viewBox="0 0 12 12" fill="none"><path d="M6 8V2M3 5l3-3 3 3M2 10h8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/></svg> }
function TermSvg()   { return <svg {...sv} viewBox="0 0 12 12" fill="none"><polyline points="2,4 5,6 2,8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/><line x1="6" y1="8" x2="10" y2="8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/></svg> }
function PlaySvg()   { return <svg width="9" height="10" viewBox="0 0 9 10" fill="none"><polygon points="1,1 8,5 1,9" fill="currentColor"/></svg> }
function SunSvg()    { return <svg {...sv} viewBox="0 0 12 12" fill="none"><circle cx="6" cy="6" r="2.2" stroke="currentColor" strokeWidth="1.2"/><line x1="6" y1="0.5" x2="6" y2="2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/><line x1="6" y1="10" x2="6" y2="11.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/><line x1="0.5" y1="6" x2="2" y2="6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/><line x1="10" y1="6" x2="11.5" y2="6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/></svg> }
function MoonSvg()   { return <svg {...sv} viewBox="0 0 12 12" fill="none"><path d="M9.5 7A4 4 0 015 2.5a4.5 4.5 0 100 9A4 4 0 019.5 7z" stroke="currentColor" strokeWidth="1.2"/></svg> }
export function GearSvg({ size = 12 }: { size?: number }) { return <svg width={size} height={size} viewBox="0 0 12 12" fill="none"><circle cx="6" cy="6" r="1.8" stroke="currentColor" strokeWidth="1.2"/><path d="M6 1v1.5M6 9.5V11M1 6h1.5M9.5 6H11M2.6 2.6l1 1M8.4 8.4l1 1M9.4 2.6l-1 1M3.6 8.4l-1 1" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/></svg> }
function HomeSvg()   { return <svg {...sv} viewBox="0 0 12 12" fill="none"><path d="M1 6L6 1l5 5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/><path d="M2.5 4.5V10.5h2.5V7.5h2v3h2.5V4.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/></svg> }
function PlusSvg()   { return <svg {...sv} viewBox="0 0 12 12" fill="none"><line x1="6" y1="1" x2="6" y2="11" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/><line x1="1" y1="6" x2="11" y2="6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/></svg> }
function MinSvg()    { return <svg {...sv} viewBox="0 0 12 12" fill="none"><line x1="2" y1="6" x2="10" y2="6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/></svg> }
function MaxSvg()    { return <svg {...sv} viewBox="0 0 12 12" fill="none"><rect x="1.5" y="1.5" width="9" height="9" rx="1" stroke="currentColor" strokeWidth="1.2" fill="none"/></svg> }
function ResSvg()    { return <svg {...sv} viewBox="0 0 12 12" fill="none"><rect x="3" y="1" width="8" height="8" rx="1" stroke="currentColor" strokeWidth="1.2" fill="none"/><path d="M1 4v6a1 1 0 001 1h6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/></svg> }
function CloseSvg()  { return <svg {...sv} viewBox="0 0 12 12" fill="none"><line x1="1" y1="1" x2="11" y2="11" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/><line x1="11" y1="1" x2="1" y2="11" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/></svg> }
function UsersSvg()  { return <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><circle cx="4.5" cy="3.5" r="2" stroke="currentColor" strokeWidth="1.2"/><path d="M1 10c0-2 1.6-3 3.5-3s3.5 1 3.5 3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/><circle cx="9" cy="4" r="1.5" stroke="currentColor" strokeWidth="1.1"/><path d="M9 7.5c1.5 0 2.5.8 2.5 2.5" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round"/></svg> }
function LogoutSvg({ size = 12 }: { size?: number }) { return <svg width={size} height={size} viewBox="0 0 12 12" fill="none"><path d="M5 2H2a1 1 0 00-1 1v6a1 1 0 001 1h3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/><path d="M8 4l3 2-3 2M5 6h6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/></svg> }