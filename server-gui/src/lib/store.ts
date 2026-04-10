import { create } from 'zustand'
import type { Workspace, User, License } from '../../../shared/types'

export type NavSection = 'workspaces' | 'users' | 'license' | 'settings' | 'audit' | 'logs' | 'stats' | 'images'
export type Theme = 'dark' | 'light' | 'amber' | 'blue' | 'green' | 'rose'

function readTheme(): Theme {
  try {
    const prefs = JSON.parse(localStorage.getItem('tsuki_ui_prefs') ?? '{}')
    return (prefs.theme as Theme) || 'dark'
  } catch { return 'dark' }
}

function applyTheme(t: Theme) {
  document.documentElement.className = 'theme-' + t
  try {
    const prefs = JSON.parse(localStorage.getItem('tsuki_ui_prefs') ?? '{}')
    prefs.theme = t
    localStorage.setItem('tsuki_ui_prefs', JSON.stringify(prefs))
  } catch {}
}

interface AppStore {
  // Setup
  setupComplete: boolean
  // Nav
  activeSection: NavSection
  // Datos
  workspaces: Workspace[]
  users:      User[]
  license:    License | null
  currentUser: User | null
  // Tema
  theme: Theme
  // Setters
  setSetupComplete: (v: boolean) => void
  setActiveSection: (s: NavSection) => void
  setWorkspaces:   (ws: Workspace[]) => void
  setUsers:        (users: User[]) => void
  setLicense:      (l: License | null) => void
  setCurrentUser:  (u: User | null) => void
  setTheme:        (t: Theme) => void
}

export const useStore = create<AppStore>((set) => ({
  setupComplete: false,
  activeSection: 'workspaces',
  workspaces:   [],
  users:        [],
  license:      null,
  currentUser:  null,
  theme:        readTheme(),
  setSetupComplete: (v) => set({ setupComplete: v }),
  setActiveSection: (s) => set({ activeSection: s }),
  setWorkspaces:    (ws) => set({ workspaces: ws }),
  setUsers:         (users) => set({ users }),
  setLicense:       (l) => set({ license: l }),
  setCurrentUser:   (u) => set({ currentUser: u }),
  setTheme: (t) => {
    applyTheme(t)
    set({ theme: t })
  },
}))