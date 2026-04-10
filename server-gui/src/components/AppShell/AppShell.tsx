import React, { useEffect, useState } from 'react'
import { useStore, NavSection } from '../../lib/store'
import { logout }               from '../../lib/api'
import {
  windowMinimize,
  windowToggleMaximize,
  windowClose,
  getServiceStatus,
  isTauri,
  type ServiceStatus,
} from '../../lib/tauri'

interface Props { children: React.ReactNode }

// ── Iconos ────────────────────────────────────────────────────────────────────
const Icon = {
  workspaces: () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <rect x="1.5" y="1.5" width="5.5" height="5.5" rx="1.5"/>
      <rect x="9"   y="1.5" width="5.5" height="5.5" rx="1.5"/>
      <rect x="1.5" y="9"   width="5.5" height="5.5" rx="1.5"/>
      <rect x="9"   y="9"   width="5.5" height="5.5" rx="1.5"/>
    </svg>
  ),
  users: () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="6" cy="5.5" r="2.8"/>
      <path d="M1 14c0-2.8 2.2-5 5-5s5 2.2 5 5"/>
      <path d="M12 4a2.5 2.5 0 0 1 0 5M15 14c0-2.2-1.5-4-3.5-4.5"/>
    </svg>
  ),
  license: () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="6" cy="10" r="3.5"/>
      <path d="M8.5 7.5L14 2"/>
      <path d="M12 2h2.5v2.5"/>
    </svg>
  ),
  audit: () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="1.5" width="10" height="13" rx="1.8"/>
      <path d="M5 5.5h6M5 8h6M5 10.5h3.5"/>
      <circle cx="12" cy="12" r="2.8"/>
      <path d="M14 14l1.2 1.2"/>
    </svg>
  ),
  settings: () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="2.2"/>
      <path d="M8 1v1.7M8 12.3V14M1 8h1.7M12.3 8H14M2.9 2.9l1.2 1.2M11.9 11.9l1.2 1.2M2.9 13.1l1.2-1.2M11.9 4.1l1.2-1.2"/>
    </svg>
  ),
  logout: () => (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5.5 2H3A1.5 1.5 0 0 0 1.5 3.5v7A1.5 1.5 0 0 0 3 12h2.5"/>
      <path d="M10 10l3-3-3-3M5.5 7h7.5"/>
    </svg>
  ),
  chevron: () => (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 4l2 2 2-2"/>
    </svg>
  ),
  logs: () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="1.5" width="12" height="13" rx="2"/>
      <path d="M5 5.5h6M5 8h6M5 10.5h3.5"/>
      <circle cx="13" cy="13" r="2.5" fill="var(--surface-1)" strokeWidth="1.4"/>
      <path d="M12 13h2M13 12v2" strokeWidth="1.2"/>
    </svg>
  ),
  stats: () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <rect x="1" y="10" width="3.5" height="4.5" rx="0.8"/>
      <rect x="6.25" y="6"  width="3.5" height="8.5" rx="0.8"/>
      <rect x="11.5" y="1.5" width="3.5" height="13" rx="0.8"/>
    </svg>
  ),
  images: () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <polygon points="8,1.5 14.5,5 14.5,11 8,14.5 1.5,11 1.5,5"/>
      <polyline points="1.5,5 8,8.5 14.5,5"/>
      <line x1="8" y1="8.5" x2="8" y2="14.5"/>
    </svg>
  ),
}

interface NavItem { id: NavSection; label: string; Icon: () => React.JSX.Element }

const NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: 'Principal',
    items: [
      { id: 'workspaces', label: 'Workspaces', Icon: Icon.workspaces },
      { id: 'users',      label: 'Usuarios',   Icon: Icon.users      },
    ],
  },
  {
    label: 'Sistema',
    items: [
      { id: 'stats',    label: 'Estadísticas', Icon: Icon.stats    },
      { id: 'license',  label: 'Licencia',     Icon: Icon.license  },
      { id: 'audit',    label: 'Auditoría',    Icon: Icon.audit    },
      { id: 'logs',     label: 'Logs VM',      Icon: Icon.logs     },
      { id: 'images',   label: 'Imágenes',     Icon: Icon.images   },
      { id: 'settings', label: 'Config',       Icon: Icon.settings },
    ],
  },
]

// ── NavItem ───────────────────────────────────────────────────────────────────
function SidebarNavItem({ item, active, onClick }: {
  item: NavItem; active: boolean; onClick: () => void
}) {
  const [hover, setHover] = useState(false)
  return (
    <button
      style={{
        position: 'relative',
        display: 'flex', alignItems: 'center', gap: 10,
        padding: '8px 12px 8px 14px',
        borderRadius: 6, border: 'none', cursor: 'pointer',
        fontSize: 13, width: '100%', textAlign: 'left',
        transition: 'background .12s, color .12s',
        background: active
          ? 'rgba(255,255,255,0.06)'
          : hover ? 'rgba(255,255,255,0.03)' : 'transparent',
        color: active ? 'var(--fg, #ededed)' : hover ? 'var(--fg-muted, #8c8c8c)' : 'var(--fg-faint, #484848)',
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
    >
      {/* Active accent bar */}
      <span style={{
        position: 'absolute', left: 0, top: '20%', bottom: '20%',
        width: 2.5, borderRadius: 2,
        background: active ? 'var(--fg, #ededed)' : 'transparent',
        transition: 'background .15s',
      }} />

      <span style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        width: 18, height: 18, flexShrink: 0,
        color: active ? 'var(--fg, #ededed)' : hover ? 'var(--fg-muted, #8c8c8c)' : 'var(--fg-faint, #484848)',
        transition: 'color .12s',
      }}>
        <item.Icon />
      </span>

      <span style={{ flex: 1, fontWeight: active ? 500 : 400, letterSpacing: '-0.01em' }}>
        {item.label}
      </span>
    </button>
  )
}

// ── TitleBar ──────────────────────────────────────────────────────────────────
function TitleBar({ daemonOk }: { daemonOk: boolean }) {
  const [maximized, setMaximized] = useState(false)
  const handleMaximize = () => { windowToggleMaximize(); setMaximized(v => !v) }

  return (
    <div style={s.titleBar}>
      <div style={s.titleLeft} data-tauri-drag-region="">
        <div style={s.titleLogo}>
          <span style={{ fontSize: 18, fontWeight: 900, color: 'var(--chrome-fg, #c8ccd0)', lineHeight: 1 }}>·</span>
          <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--chrome-fg, #c8ccd0)', letterSpacing: '-0.01em' }}>tsuki</span>
        </div>
        <div style={s.titleSep} />
        <span style={{ fontSize: 11.5, color: 'var(--chrome-fg-muted, #6b6f72)', fontWeight: 400 }}>
          Workstation Server
        </span>
        <span
          title={daemonOk ? 'Daemon activo' : 'Daemon no responde'}
          style={{
            ...s.daemonDot,
            background: daemonOk ? 'var(--ok, #22c55e)' : 'var(--err, #ef4444)',
            boxShadow: daemonOk
              ? '0 0 0 3px color-mix(in srgb, var(--ok, #22c55e) 20%, transparent)'
              : 'none',
          }}
        />
      </div>
      <div style={s.winControls}>
        <button style={s.winBtn} onClick={windowMinimize} title="Minimizar">
          <svg width="10" height="1" viewBox="0 0 10 1"><line x1="0" y1="0.5" x2="10" y2="0.5" stroke="currentColor" strokeWidth="1.2"/></svg>
        </button>
        <button style={s.winBtn} onClick={handleMaximize} title={maximized ? 'Restaurar' : 'Maximizar'}>
          {maximized ? (
            <svg width="9" height="9" viewBox="0 0 9 9" fill="none" stroke="currentColor" strokeWidth="1.1">
              <rect x="2" y="0" width="7" height="7" rx="1"/><path d="M0 2v5a1 1 0 0 0 1 1h5"/>
            </svg>
          ) : (
            <svg width="9" height="9" viewBox="0 0 9 9" fill="none" stroke="currentColor" strokeWidth="1.1">
              <rect x="0.5" y="0.5" width="8" height="8" rx="1"/>
            </svg>
          )}
        </button>
        <button style={s.winBtnClose} onClick={windowClose} title="Cerrar">
          <svg width="9" height="9" viewBox="0 0 9 9" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round">
            <line x1="0.5" y1="0.5" x2="8.5" y2="8.5"/><line x1="8.5" y1="0.5" x2="0.5" y2="8.5"/>
          </svg>
        </button>
      </div>
    </div>
  )
}

// ── AppShell ──────────────────────────────────────────────────────────────────
export function AppShell({ children }: Props) {
  const { activeSection, setActiveSection, currentUser, setSetupComplete, setCurrentUser } = useStore()
  const [daemonOk, setDaemonOk] = useState(false)
  const [userMenuOpen, setUserMenuOpen] = useState(false)

  useEffect(() => {
    if (!isTauri) return
    const check = () => {
      getServiceStatus(7780)
        .then(s => setDaemonOk(s.reachable))
        .catch(() => setDaemonOk(false))
    }
    check()
    const id = setInterval(check, 10_000)
    return () => clearInterval(id)
  }, [])

  const handleLogout = async () => {
    await logout()
    setCurrentUser(null)
    setSetupComplete(false)
  }

  const initials = currentUser?.username?.[0]?.toUpperCase() ?? 'A'

  return (
    <div style={s.root}>
      {isTauri && <TitleBar daemonOk={daemonOk} />}
      <div style={s.body}>
        {/* ── Sidebar ──────────────────────────────────────────────────── */}
        <aside style={s.sidebar}>
          {/* Logo — solo sin titlebar */}
          {!isTauri && (
            <div style={s.logoArea}>
              <div style={s.logoMark}>·</div>
              <div>
                <div style={s.logoName}>tsuki</div>
                <div style={s.logoSub}>WORKSTATION</div>
              </div>
            </div>
          )}

          {/* Nav */}
          <nav style={s.nav}>
            {NAV_GROUPS.map((group, gi) => (
              <div key={gi} style={s.navGroup}>
                <div style={s.navGroupLabel}>{group.label}</div>
                {group.items.map(item => (
                  <SidebarNavItem
                    key={item.id}
                    item={item}
                    active={activeSection === item.id}
                    onClick={() => setActiveSection(item.id)}
                  />
                ))}
              </div>
            ))}
          </nav>

          {/* Footer */}
          <div style={s.sidebarFooter}>
            {/* Daemon status */}
            <div style={s.daemonRow}>
              <span style={{
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                width: 6, height: 6, borderRadius: '50%', flexShrink: 0,
                background: daemonOk ? 'var(--ok, #22c55e)' : 'var(--err, #ef4444)',
                transition: 'background .3s',
                boxShadow: daemonOk ? '0 0 5px color-mix(in srgb, var(--ok, #22c55e) 60%, transparent)' : 'none',
              }} />
              <span style={{ fontSize: 11, color: 'var(--fg-faint, #484848)', letterSpacing: '0.02em' }}>
                daemon {daemonOk ? 'online' : 'offline'}
              </span>
            </div>

            <div style={s.footerDivider} />

            {/* User row */}
            <div
              style={{ ...s.userRow, background: userMenuOpen ? 'rgba(255,255,255,0.04)' : 'transparent' }}
              onClick={() => setUserMenuOpen(v => !v)}
            >
              <div style={s.avatar}>{initials}</div>
              <div style={s.userInfo}>
                <div style={s.userName}>{currentUser?.username ?? 'admin'}</div>
                <div style={s.userRole}>{currentUser?.role ?? 'admin'}</div>
              </div>
              <span style={{
                ...s.chevronIcon,
                transform: userMenuOpen ? 'rotate(180deg)' : 'rotate(0deg)',
                transition: 'transform .18s',
              }}>
                <Icon.chevron />
              </span>
            </div>

            {/* Mini dropdown */}
            {userMenuOpen && (
              <div style={s.userDropdown}>
                <button style={s.dropdownItem} onClick={handleLogout}>
                  <span style={{ display: 'flex', alignItems: 'center' }}><Icon.logout /></span>
                  Cerrar sesión
                </button>
              </div>
            )}
          </div>
        </aside>

        {/* ── Contenido ────────────────────────────────────────────────── */}
        <main style={s.content}>{children}</main>
      </div>
    </div>
  )
}

// ── Estilos ───────────────────────────────────────────────────────────────────
const s: Record<string, React.CSSProperties> = {
  root: {
    display: 'flex', flexDirection: 'column', height: '100vh',
    background: 'var(--surface, #0a0a0a)', color: 'var(--fg, #ededed)',
    fontFamily: 'IBM Plex Sans, system-ui, sans-serif', overflow: 'hidden',
  },
  body: { display: 'flex', flex: 1, overflow: 'hidden' },

  // Title bar
  titleBar: {
    height: 40, display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    background: 'var(--chrome-bg, #0e0f10)',
    borderBottom: '1px solid var(--chrome-border, #1e2022)',
    flexShrink: 0, userSelect: 'none',
    // @ts-ignore
    WebkitAppRegion: 'drag',
  },
  titleLeft:   { display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 14, flex: 1 },
  titleLogo:   { display: 'flex', alignItems: 'center', gap: 6 },
  titleSep:    { width: 1, height: 14, background: 'var(--chrome-sep, #242628)', flexShrink: 0 },
  daemonDot:   { width: 6, height: 6, borderRadius: '50%', flexShrink: 0, transition: 'background .3s, box-shadow .5s', marginLeft: 6 },
  winControls: {
    display: 'flex', alignItems: 'stretch', height: '100%',
    // @ts-ignore
    WebkitAppRegion: 'no-drag',
  },
  winBtn: {
    width: 44, height: '100%', background: 'transparent', border: 'none',
    color: 'var(--chrome-fg-muted, #6b6f72)', cursor: 'pointer',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    transition: 'background .1s, color .1s',
  },
  winBtnClose: {
    width: 44, height: '100%', background: 'transparent', border: 'none',
    color: '#6b3b3b', cursor: 'pointer',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    transition: 'background .1s, color .1s',
  },

  // Sidebar
  sidebar: {
    width: 210, flexShrink: 0,
    background: 'var(--surface-1, #111111)',
    borderRight: '1px solid var(--border, #242424)',
    display: 'flex', flexDirection: 'column',
  },
  logoArea: {
    display: 'flex', alignItems: 'center', gap: 10,
    padding: '18px 16px 14px',
  },
  logoMark: { fontSize: 26, fontWeight: 900, color: 'var(--fg, #ededed)', lineHeight: 1 },
  logoName: { fontSize: 14, fontWeight: 700, letterSpacing: '-0.02em' },
  logoSub:  { fontSize: 9, fontWeight: 600, letterSpacing: '0.12em', color: 'var(--fg-faint, #484848)', textTransform: 'uppercase' as const },

  nav:           { flex: 1, overflowY: 'auto' as const, padding: '10px 8px 0' },
  navGroup:      { marginBottom: 20, display: 'flex', flexDirection: 'column' as const, gap: 1 },
  navGroupLabel: {
    fontSize: 9.5, fontWeight: 700, textTransform: 'uppercase' as const,
    letterSpacing: '0.1em', color: 'var(--fg-faint, #484848)',
    padding: '0 14px 6px',
  },

  // Footer
  sidebarFooter: { flexShrink: 0, padding: '0 0 4px' },
  daemonRow:     {
    display: 'flex', alignItems: 'center', gap: 7,
    padding: '8px 14px 6px',
  },
  footerDivider: { height: 1, background: 'var(--border, #242424)', margin: '0 8px 4px' },
  userRow:       {
    display: 'flex', alignItems: 'center', gap: 9,
    padding: '8px 10px', cursor: 'pointer', borderRadius: 6,
    margin: '0 4px', transition: 'background .12s',
  },
  avatar: {
    width: 28, height: 28, borderRadius: 7,
    background: 'var(--surface-3, #1f1f1f)',
    border: '1px solid var(--border, #242424)',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    fontSize: 11.5, fontWeight: 700, flexShrink: 0,
    color: 'var(--fg-muted, #8c8c8c)',
    fontFamily: 'IBM Plex Mono, monospace',
  },
  userInfo:   { flex: 1, minWidth: 0 },
  userName:   { fontSize: 12.5, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const },
  userRole:   { fontSize: 10, color: 'var(--fg-faint, #484848)', textTransform: 'capitalize' as const, marginTop: 1 },
  chevronIcon:{ display: 'flex', alignItems: 'center', color: 'var(--fg-faint, #484848)', flexShrink: 0 },
  userDropdown: {
    margin: '2px 4px 4px',
    background: 'var(--surface-2, #171717)',
    border: '1px solid var(--border, #242424)',
    borderRadius: 6, padding: '3px 0',
    boxShadow: '0 6px 20px rgba(0,0,0,.4)',
  },
  dropdownItem: {
    display: 'flex', alignItems: 'center', gap: 8,
    width: '100%', background: 'transparent', border: 'none',
    color: 'var(--fg-muted, #8c8c8c)', padding: '7px 12px',
    cursor: 'pointer', fontSize: 12.5, textAlign: 'left' as const,
    transition: 'background .1s, color .1s',
  },

  // Content
  content: { flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' as const },
}