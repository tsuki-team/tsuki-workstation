import { create } from 'zustand'
import { persist } from 'zustand/middleware'

// ── Types ─────────────────────────────────────────────────────────────────────

export type WorkspaceStatus = 'connected' | 'offline' | 'error' | 'connecting'

export interface SavedWorkspace {
  id:               string
  name:             string
  serverUrl:        string
  workspaceName:    string
  username:         string
  token?:           string
  certFingerprint?: string
  status:           WorkspaceStatus
  lastSeen?:        string
  cursorColor?:     string
}

export interface ClientSettings {
  theme:           string   // 'dark' | 'light' | 'midnight' | 'catppuccin-mocha' | 'tokyo-night' | 'dracula' | 'one-dark'
  compact:         boolean
  saveCredentials: boolean
  autoConnect:     boolean
  certPinning:     boolean
}

export const DEFAULT_CLIENT_SETTINGS: ClientSettings = {
  theme:           'dark',
  compact:         false,
  saveCredentials: true,
  autoConnect:     true,
  certPinning:     true,
}

export type ModalView = 'add' | 'scan' | 'settings' | 'docker' | 'edit' | null

// ── Store interface ───────────────────────────────────────────────────────────

interface ClientStore {
  workspaces:           SavedWorkspace[]
  activeId:             string | null
  modal:                ModalView
  editTargetId:         string | null          // id of workspace being edited
  clientSettings:       ClientSettings

  setWorkspaces:        (ws: SavedWorkspace[]) => void
  addWorkspace:         (ws: SavedWorkspace) => void
  updateWorkspace:      (id: string, patch: Partial<SavedWorkspace>) => void
  removeWorkspace:      (id: string) => void
  setActive:            (id: string | null) => void
  setModal:             (view: ModalView) => void
  openEdit:             (id: string) => void   // open edit modal for a workspace
  updateClientSettings: (patch: Partial<ClientSettings>) => void
}

// ── Store ─────────────────────────────────────────────────────────────────────

export const useStore = create<ClientStore>()(
  persist(
    (set) => ({
      workspaces:           [],
      activeId:             null,
      modal:                null,
      editTargetId:         null,
      clientSettings:       DEFAULT_CLIENT_SETTINGS,

      setWorkspaces:   (ws) => set({ workspaces: ws }),
      addWorkspace:    (ws) => set((s) => ({ workspaces: [...s.workspaces, ws] })),
      updateWorkspace: (id, patch) => set((s) => ({
        workspaces: s.workspaces.map((w) => w.id === id ? { ...w, ...patch } : w),
      })),
      removeWorkspace: (id) => set((s) => ({
        workspaces: s.workspaces.filter((w) => w.id !== id),
        activeId:   s.activeId === id ? null : s.activeId,
      })),
      setActive:       (id) => set({ activeId: id }),
      setModal:        (view) => set({ modal: view, editTargetId: view === null ? null : undefined }),
      openEdit:        (id) => set({ modal: 'edit', editTargetId: id }),
      updateClientSettings: (patch) => set((s) => ({
        clientSettings: { ...s.clientSettings, ...patch },
      })),
    }),
    {
      name:    'tsuki:client:v2',
      // On rehydrate, reset all workspace statuses to 'offline'
      // (they will be re-checked by the health poller)
      onRehydrateStorage: () => (state) => {
        if (state) {
          state.workspaces = state.workspaces.map((w) => ({ ...w, status: 'offline' as const }))
          state.modal        = null
          state.editTargetId = null
        }
      },
    }
  )
)
